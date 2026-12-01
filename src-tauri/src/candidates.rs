use crate::{
    process::{Control, Result, Running, curl_command},
    xray,
};
use ipnet::IpNet;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    hash::{BuildHasher, RandomState},
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    process::Stdio,
    time::Duration,
};
use url::Url;

#[derive(Debug)]
pub struct Candidate {
    pub ip: IpAddr,
    pub port: Option<u16>,
    pub note: String,
}
const MAX_SUBSCRIPTIONS: usize = 8;
const MAX_ENTRIES: usize = 1024;
const MAX_BODY: u64 = 128 * 1024;
const MAX_EXPANDED_CIDR_NOTE_BYTES: usize = 1024 * 1024;

fn entries(text: &str) -> impl Iterator<Item = (usize, &str, &str)> {
    text.trim_start_matches('\u{feff}')
        .lines()
        .enumerate()
        .filter_map(|(index, line)| {
            let (entry, note) = line.split_once('#').unwrap_or((line, ""));
            let entry = entry.trim();
            (!entry.is_empty()).then_some((index + 1, entry, note.trim()))
        })
}

fn endpoint(entry: &str) -> Option<(IpAddr, Option<u16>)> {
    if let Ok(ip) = entry.parse::<IpAddr>() {
        Some((ip, None))
    } else if let Ok(addr) = entry.parse::<SocketAddr>()
        && addr.port() != 0
        && !entry.contains('%')
    {
        Some((addr.ip(), Some(addr.port())))
    } else {
        let ip = entry.strip_prefix('[')?.strip_suffix(']')?.parse().ok()?;
        Some((IpAddr::V6(ip), None))
    }
}

fn subscription_url(entry: &str) -> Option<Url> {
    let (scheme, _) = entry.split_once("://")?;
    if !scheme.eq_ignore_ascii_case("https")
        || entry.len() > 4096
        || entry
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
    {
        return None;
    }
    let url = Url::parse(entry).ok()?;
    (url.has_host()
        && url.username().is_empty()
        && url.password().is_none()
        && url.port() != Some(0))
    .then_some(url)
}

fn public_candidate(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => !matches!(
            ip.octets(),
            [0 | 10 | 127 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 0, 0 | 2, _]
                | [192, 88, 99, _]
                | [192, 168, ..]
                | [198, 18 | 19, ..]
                | [198, 51, 100, _]
                | [203, 0, 113, _]
        ),
        // Accept global unicast, excluding special-use, transition and documentation ranges.
        IpAddr::V6(ip) => {
            let parts = ip.segments();
            (0x2000..=0x3fff).contains(&parts[0])
                && !matches!(
                    parts,
                    [0x2001, 0..=0x01ff | 0x0db8, ..]
                        | [0x2002 | 0x3ffe, ..]
                        | [0x3fff, 0..=0x0fff, ..]
                )
        }
    }
}

fn parse_subscription(body: &str) -> Result<Vec<Candidate>> {
    if body.len() as u64 > MAX_BODY {
        return Err("订阅响应超过大小限制".into());
    }
    let mut ips = Vec::new();
    for (line, entry, note) in entries(body) {
        let Some((ip, port)) = endpoint(entry).filter(|&(ip, _)| public_candidate(ip)) else {
            continue;
        };
        if ips.len() == MAX_ENTRIES {
            return Err(format!("订阅超过 {MAX_ENTRIES} 个候选 IP").into());
        }
        if port == Some(u16::MAX) {
            return Err(format!("订阅内容第 {line} 行：CFST 不支持测速端口 65535").into());
        }
        ips.push(Candidate {
            ip,
            port,
            note: note.into(),
        });
    }
    Ok(ips)
}

#[tauri::command]
pub fn import_ip_subscription(body: &str) -> std::result::Result<Vec<String>, String> {
    let candidates = parse_subscription(body).map_err(|err| err.to_string())?;
    Ok(candidates
        .into_iter()
        .map(|Candidate { ip, port, note }| {
            let mut line = match port {
                Some(port) => SocketAddr::new(ip, port).to_string(),
                None => ip.to_string(),
            };
            if !note.is_empty() {
                line.push('#');
                line.push_str(&note);
            }
            line
        })
        .collect())
}

pub type CfstEndpoints = BTreeMap<SocketAddr, BTreeSet<String>>;

#[derive(Clone, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum PortProtocol {
    Http,
    #[default]
    Https,
}

#[derive(Clone, Default, Deserialize)]
pub struct CfstPorts {
    fixed: Option<u16>,
    #[serde(default)]
    protocol: PortProtocol,
    #[serde(skip)]
    round: RandomState,
}

impl CfstPorts {
    pub fn same_strategy(&self, other: &Self) -> bool {
        self.fixed == other.fixed && (self.fixed.is_some() || self.protocol == other.protocol)
    }

    fn pool(&self) -> &'static [u16] {
        // https://developers.cloudflare.com/fundamentals/reference/network-ports/
        match self.protocol {
            PortProtocol::Http => &[80, 2052, 2082, 2086, 2095, 8080, 8880],
            PortProtocol::Https => &[443, 2053, 2083, 2087, 2096, 8443],
        }
    }

    pub fn validate(&self) -> Result<()> {
        if self
            .fixed
            .is_some_and(|port| !(1..u16::MAX).contains(&port))
        {
            return Err("自定义端口必须在 1–65534 之间".into());
        }
        Ok(())
    }

    pub fn group_port(&self) -> u16 {
        // This is the history group key; each scan has its actual dial port.
        self.fixed.unwrap_or(self.pool()[0])
    }

    fn pick(&self, ip: IpAddr) -> u16 {
        self.fixed.unwrap_or_else(|| {
            let pool = self.pool();
            // Every source assigns the same port to a repeated IP within this round.
            pool[(self.round.hash_one(ip) % pool.len() as u64) as usize]
        })
    }

    #[cfg(test)]
    pub fn fixed(port: u16) -> Self {
        Self {
            fixed: Some(port),
            ..Self::default()
        }
    }
}

pub struct Input {
    ips: Vec<Candidate>,
    networks: BTreeMap<IpNet, BTreeSet<String>>,
    subscriptions: Vec<(usize, Url)>,
}

pub struct PreparedCfst {
    direct: CfstEndpoints,
    derived: CfstEndpoints,
    sampled_cidrs: BTreeSet<SocketAddr>,
    networks: BTreeMap<IpNet, BTreeSet<String>>,
    subscriptions: Vec<(usize, Url)>,
    ports: CfstPorts,
    limit: usize,
}

pub fn parse(input: &str) -> Result<Input> {
    let input = parse_lines(input, |line, message| {
        Err(format!("IP 列表第 {line} 行：{message}").into())
    })?;
    if input.is_empty() {
        return Err("请先输入至少一个 IP、CIDR 网段或订阅链接".into());
    }
    Ok(input)
}

fn parse_lines(input: &str, mut issue: impl FnMut(usize, String) -> Result<()>) -> Result<Input> {
    let mut ips = Vec::new();
    let mut networks = BTreeMap::<IpNet, BTreeSet<String>>::new();
    let mut subscriptions = Vec::new();
    for (line, entry, note) in entries(input) {
        if let Some((ip, port)) = endpoint(entry) {
            if port == Some(u16::MAX) {
                issue(line, "CFST 不支持测速端口 65535".into())?;
                continue;
            }
            ips.push(Candidate {
                ip,
                port,
                note: note.into(),
            });
        } else if let Ok(network) = entry.parse::<IpNet>()
            && network.prefix_len() != 0
        {
            let notes = networks.entry(network.trunc()).or_default();
            if !note.is_empty() {
                notes.insert(note.into());
            }
        } else if let Some(url) = subscription_url(entry) {
            if subscriptions.iter().any(|(_, previous)| previous == &url) {
                continue;
            }
            if subscriptions.len() == MAX_SUBSCRIPTIONS {
                issue(
                    line,
                    format!("IP 列表最多可填写 {MAX_SUBSCRIPTIONS} 个不同的订阅链接"),
                )?;
                continue;
            }
            subscriptions.push((line, url));
        } else {
            issue(line, "无效的 IP、CIDR 网段或 HTTPS 订阅链接".into())?;
        }
    }

    Ok(Input {
        ips,
        networks,
        subscriptions,
    })
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateCheck {
    direct: usize,
    ipv4_cidr: String,
    ipv6_cidr: String,
    subscriptions: Vec<SubscriptionCount>,
    issues: Vec<CandidateIssue>,
    issue_count: usize,
}

#[derive(Serialize)]
struct SubscriptionCount {
    line: usize,
    valid: usize,
}

#[derive(Serialize)]
struct CandidateIssue {
    line: usize,
    message: String,
}

impl CandidateCheck {
    fn issue(&mut self, line: usize, message: String) {
        self.issue_count += 1;
        if self.issues.len() < 100 {
            self.issues.push(CandidateIssue { line, message });
        }
    }

    pub fn inspect(
        text: &str,
        ports: CfstPorts,
        limit: usize,
        download: impl FnMut(usize, &Url) -> Result<String>,
    ) -> Result<(Self, Option<CfstEndpoints>)> {
        let mut check = Self::default();
        let input = parse_lines(text, |line, message| {
            check.issue(line, message);
            Ok(())
        })?;
        if input.is_empty() && check.issue_count == 0 {
            return Err("请先输入至少一个 IP、CIDR 网段或订阅链接".into());
        }
        let (ipv4, ipv6) = network_sizes(&input.networks);
        check.ipv4_cidr = ipv4;
        check.ipv6_cidr = ipv6;
        let mut input = input.prepare_with_counts(ports, limit, Some(&mut check));
        input.resolve_subscriptions(download, Some(&mut check))?;
        check.issues.sort_by_key(|issue| issue.line);
        let endpoints = if check.issue_count == 0 {
            Some(input.finish()?)
        } else {
            None
        };
        Ok((check, endpoints))
    }
}

fn network_sizes(networks: &BTreeMap<IpNet, BTreeSet<String>>) -> (String, String) {
    let mut ipv4 = 0u64;
    let mut ipv6 = 0u128;
    let mut full_ipv6 = false;
    for network in IpNet::aggregate(&networks.keys().copied().collect()) {
        match network {
            IpNet::V4(net) => ipv4 += 1 << (32 - net.prefix_len()),
            IpNet::V6(net) if net.prefix_len() == 0 => full_ipv6 = true,
            IpNet::V6(net) => ipv6 += 1 << (128 - net.prefix_len()),
        }
    }
    let ipv6 = if full_ipv6 {
        // 2^128 is one beyond the largest u128 value.
        "340282366920938463463374607431768211456".into()
    } else {
        ipv6.to_string()
    };
    (ipv4.to_string(), ipv6)
}

fn sample<T>(items: impl ExactSizeIterator<Item = T>, limit: usize) -> impl Iterator<Item = T> {
    let len = items.len();
    let limit = limit.min(len);
    items.enumerate().filter_map(move |(i, item)| {
        ((i * limit).div_ceil(len) != ((i + 1) * limit).div_ceil(len)).then_some(item)
    })
}

fn add_candidate(pool: &mut CfstEndpoints, candidate: Candidate, ports: &CfstPorts) {
    let notes = pool.entry(candidate.socket_addr(ports)).or_default();
    if !candidate.note.is_empty() {
        notes.insert(candidate.note);
    }
}

impl Candidate {
    fn socket_addr(&self, ports: &CfstPorts) -> SocketAddr {
        SocketAddr::new(self.ip, self.port.unwrap_or_else(|| ports.pick(self.ip)))
    }
}

fn sample_networks(
    networks: &BTreeMap<IpNet, BTreeSet<String>>,
    ports: &CfstPorts,
    limit: usize,
) -> BTreeSet<SocketAddr> {
    let union = IpNet::aggregate(&networks.keys().copied().collect());
    let mut ranges: Vec<_> = sample(union.into_iter(), limit)
        .map(|network| {
            let (start, end) = match network {
                IpNet::V4(net) => (
                    u32::from(net.network()).into(),
                    u32::from(net.broadcast()).into(),
                ),
                IpNet::V6(net) => (u128::from(net.network()), u128::from(net.broadcast())),
            };
            (end - start, start, matches!(network, IpNet::V6(_)))
        })
        .collect();
    // Allocate small ranges first so unused slots go to larger ranges.
    ranges.sort_by_key(|&(span, _, _)| span);
    let mut remaining = limit;
    let mut sampled = BTreeSet::new();
    for (i, &(span, start, ipv6)) in ranges.iter().enumerate() {
        let share = remaining.div_ceil(ranges.len() - i);
        let count = (share as u128).min(span.saturating_add(1));
        remaining -= count as usize;
        for n in 0..count {
            let divisor = count + 1;
            let offset = if count > span {
                n
            } else {
                // Spread samples across even the largest IPv6 ranges without overflowing.
                span / divisor * (n + 1) + span % divisor * (n + 1) / divisor
            };
            let value = start + offset;
            let ip = if ipv6 {
                IpAddr::V6(Ipv6Addr::from(value))
            } else {
                IpAddr::V4(Ipv4Addr::from(value as u32))
            };
            sampled.insert(SocketAddr::new(ip, ports.pick(ip)));
        }
    }
    sampled
}

impl Input {
    fn is_empty(&self) -> bool {
        self.ips.is_empty() && self.networks.is_empty() && self.subscriptions.is_empty()
    }

    pub fn prepare(self, ports: CfstPorts, limit: usize) -> PreparedCfst {
        self.prepare_with_counts(ports, limit, None)
    }

    fn prepare_with_counts(
        self,
        ports: CfstPorts,
        limit: usize,
        check: Option<&mut CandidateCheck>,
    ) -> PreparedCfst {
        let mut direct = CfstEndpoints::new();
        for candidate in self.ips {
            add_candidate(&mut direct, candidate, &ports);
        }
        if let Some(check) = check {
            check.direct = direct.len();
        }
        let direct: CfstEndpoints = sample(direct.into_iter(), limit).collect();
        let sampled_cidrs = if direct.len() < limit {
            sample_networks(&self.networks, &ports, limit)
        } else {
            BTreeSet::new()
        };
        let mut derived = sampled_cidrs
            .iter()
            .filter(|endpoint| !direct.contains_key(endpoint))
            .map(|endpoint| (*endpoint, BTreeSet::new()))
            .collect::<CfstEndpoints>();
        if self.subscriptions.is_empty() {
            derived = sample(derived.into_iter(), limit - direct.len()).collect();
        }
        PreparedCfst {
            direct,
            derived,
            sampled_cidrs,
            networks: self.networks,
            subscriptions: self.subscriptions,
            ports,
            limit,
        }
    }
}

fn merge_direct_duplicates(direct: &mut CfstEndpoints, derived: &mut CfstEndpoints) {
    derived.retain(|endpoint, notes| {
        if let Some(existing) = direct.get_mut(endpoint) {
            existing.append(notes);
            false
        } else {
            true
        }
    });
}

impl PreparedCfst {
    pub fn ips(&self) -> BTreeSet<IpAddr> {
        self.direct
            .keys()
            .chain(self.derived.keys())
            .map(SocketAddr::ip)
            .collect()
    }

    pub fn has_subscriptions(&self) -> bool {
        !self.subscriptions.is_empty()
    }

    pub fn resolve(
        mut self,
        download: impl FnMut(usize, &Url) -> Result<String>,
    ) -> Result<CfstEndpoints> {
        self.resolve_subscriptions(download, None)?;
        self.finish()
    }

    fn resolve_subscriptions(
        &mut self,
        mut download: impl FnMut(usize, &Url) -> Result<String>,
        mut check: Option<&mut CandidateCheck>,
    ) -> Result<()> {
        for (line, url) in self.subscriptions.drain(..) {
            let candidates = match download(line, &url).and_then(|body| parse_subscription(&body)) {
                Ok(candidates) => candidates,
                Err(err) => {
                    let Some(check) = check.as_deref_mut() else {
                        return Err(format!("IP 列表第 {line} 行：{err}").into());
                    };
                    check
                        .subscriptions
                        .push(SubscriptionCount { line, valid: 0 });
                    check.issue_count += 1;
                    check.issues.push(CandidateIssue {
                        line,
                        message: err.to_string(),
                    });
                    continue;
                }
            };
            if let Some(check) = check.as_deref_mut() {
                let valid = candidates
                    .iter()
                    .map(|candidate| candidate.socket_addr(&self.ports))
                    .collect::<BTreeSet<_>>()
                    .len();
                check.subscriptions.push(SubscriptionCount { line, valid });
            }
            for candidate in candidates {
                add_candidate(&mut self.derived, candidate, &self.ports);
            }
        }
        Ok(())
    }

    fn finish(mut self) -> Result<CfstEndpoints> {
        merge_direct_duplicates(&mut self.direct, &mut self.derived);
        self.direct.extend(sample(
            self.derived.into_iter(),
            self.limit - self.direct.len(),
        ));
        if self.direct.is_empty() {
            return Err("没有可测速的候选 IP".into());
        }
        // Charge only selected CIDR endpoints, after direct and subscription deduplication.
        let mut remaining_note_bytes = MAX_EXPANDED_CIDR_NOTE_BYTES;
        for (network, notes) in self.networks.iter().filter(|(_, notes)| !notes.is_empty()) {
            let start = SocketAddr::new(network.network(), 0);
            let end = SocketAddr::new(network.broadcast(), u16::MAX);
            for (endpoint, existing) in self.direct.range_mut(start..=end) {
                if !self.sampled_cidrs.contains(endpoint) {
                    continue;
                }
                for note in notes {
                    if existing.contains(note) {
                        continue;
                    }
                    remaining_note_bytes = remaining_note_bytes
                        .checked_sub(note.len())
                        .ok_or("CIDR 展开后的备注过长，请缩短备注或减少候选 IP")?;
                    existing.insert(note.clone());
                }
            }
        }
        Ok(self.direct)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum TargetHost {
    Ip(IpAddr),
    Domain(String),
}

pub type XrayTargetMap = BTreeMap<(TargetHost, Option<u16>), BTreeSet<String>>;

fn domain_endpoint(entry: &str) -> Option<(String, Option<u16>)> {
    let (host, port) = match entry.rsplit_once(':') {
        Some((host, raw)) => {
            let port = raw.parse::<u16>().ok()?;
            if port == 0 || !raw.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (host, Some(port))
        }
        None => (entry, None),
    };
    Some((xray::domain_name(host)?, port))
}

fn add_target(hosts: &mut XrayTargetMap, target: (TargetHost, Option<u16>), note: &str) {
    let notes = hosts.entry(target).or_default();
    if !note.is_empty() {
        notes.insert(note.to_owned());
    }
}

pub struct XrayTargetInput {
    hosts: XrayTargetMap,
    subscriptions: Vec<(usize, Url)>,
    has_domains: bool,
}

pub fn parse_xray_targets(input: &str) -> Result<XrayTargetInput> {
    let mut hosts = BTreeMap::new();
    let mut subscriptions = Vec::new();
    let mut has_domains = false;
    for (line, entry, note) in entries(input) {
        if let Some((ip, port)) = endpoint(entry) {
            add_target(&mut hosts, (TargetHost::Ip(ip), port), note);
        } else if let Some((host, port)) = domain_endpoint(entry) {
            has_domains = true;
            add_target(&mut hosts, (TargetHost::Domain(host), port), note);
        } else if let Some(url) = subscription_url(entry) {
            if subscriptions.iter().any(|(_, previous)| previous == &url) {
                continue;
            }
            if subscriptions.len() == MAX_SUBSCRIPTIONS {
                return Err(
                    format!("待测目标最多可填写 {MAX_SUBSCRIPTIONS} 个不同的订阅链接").into(),
                );
            }
            subscriptions.push((line, url));
        } else {
            return Err(format!("待测目标第 {line} 行不是有效的 IP、域名或 HTTPS 订阅链接").into());
        }
    }
    if hosts.is_empty() && subscriptions.is_empty() {
        return Err("请填写待测 IP、域名或 HTTPS 订阅链接".into());
    }
    Ok(XrayTargetInput {
        hosts,
        subscriptions,
        has_domains,
    })
}

impl XrayTargetInput {
    pub fn ips(&self) -> BTreeSet<IpAddr> {
        self.hosts
            .keys()
            .filter_map(|(host, _)| match host {
                TargetHost::Ip(ip) => Some(*ip),
                TargetHost::Domain(_) => None,
            })
            .collect()
    }

    pub fn has_unresolved(&self) -> bool {
        self.has_domains || !self.subscriptions.is_empty()
    }

    pub fn resolve(
        mut self,
        mut download: impl FnMut(usize, &Url) -> Result<String>,
    ) -> Result<XrayTargetMap> {
        for (line, url) in self.subscriptions {
            download(line, &url)
                .and_then(|body| merge_xray_subscription(&mut self.hosts, &body))
                .map_err(|err| format!("待测目标第 {line} 行：{err}"))?;
        }
        Ok(self.hosts)
    }
}

fn merge_xray_subscription(hosts: &mut XrayTargetMap, body: &str) -> Result<()> {
    if body.len() as u64 > MAX_BODY {
        return Err("订阅响应超过大小限制".into());
    }
    let mut has_entry = false;
    for (count, (line, entry, note)) in entries(body).enumerate() {
        if count == MAX_ENTRIES {
            return Err(format!("订阅超过 {MAX_ENTRIES} 条").into());
        }
        if let Some((ip, port)) = endpoint(entry) {
            if !public_candidate(ip) {
                return Err(format!("订阅内容第 {line} 行不是有效的公网 IP").into());
            }
            add_target(hosts, (TargetHost::Ip(ip), port), note);
            has_entry = true;
        } else if let Some((host, port)) = domain_endpoint(entry) {
            add_target(hosts, (TargetHost::Domain(host), port), note);
            has_entry = true;
        } else {
            return Err(format!("订阅内容第 {line} 行不是有效的公网 IP 或域名").into());
        }
    }
    if !has_entry {
        return Err("订阅不包含可测速的 IP 或域名".into());
    }
    Ok(())
}

pub fn fetch(url: &Url, control: &Control) -> Result<String> {
    let max_body = MAX_BODY.to_string();
    let child = Running::start(
        curl_command()?
            .args([
                "-q",
                "--silent",
                "--fail",
                "--globoff",
                "--proto",
                "=https",
                "--connect-timeout",
                "5",
                "--max-time",
                "10",
                "--max-filesize",
                &max_body,
                "--write-out",
                "%{http_code}",
                "--config",
                "-",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped()),
        control,
    )?;
    // The query can contain a secret; pass the URL on stdin, not the process command line.
    let url = url.as_str().replace('\\', "\\\\").replace('"', "\\\"");
    let config = format!("url = \"{url}\"\n");
    let (status, mut bytes) = child.exchange(
        config.as_bytes(),
        MAX_BODY + 3,
        control,
        Duration::from_secs(11),
    )?;
    let code = bytes.split_off(bytes.len().checked_sub(3).ok_or("未获取到订阅响应")?);
    if code.first() == Some(&b'3') {
        return Err("订阅发生重定向，请填写最终的 HTTPS 链接".into());
    }
    if status.code() == Some(63) {
        return Err("订阅响应超过大小限制".into());
    }
    if !status.success() || code.first() != Some(&b'2') {
        return Err("下载失败，请检查链接和网络后重试".into());
    }
    String::from_utf8(bytes).map_err(|_| "订阅必须是 UTF-8 纯文本".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cfst_input_check_reports_source_counts_and_error_lines() {
        let text = "# sources\r\n1.1.1.1 # direct\r\n1.1.1.1:443\r\n8.8.8.0/24\r\n8.8.8.0/25\r\n2606:4700::/64\r\nnot an IP\r\nhttps://example.invalid/download\r\nhttps://example.invalid/body\r\nhttps://example.invalid/valid";
        let (report, endpoints) =
            CandidateCheck::inspect(text, CfstPorts::fixed(443), 3, |line, _| match line {
                8 => Err("下载失败".into()),
                9 => Ok("# bad entry follows\n127.0.0.1".into()),
                10 => Ok("1.1.1.1\nnot an IP\n1.1.1.1:443 # duplicate\n8.8.4.4\nfd00::1".into()),
                _ => unreachable!(),
            })
            .unwrap();
        assert_eq!(report.direct, 1);
        assert_eq!(report.ipv4_cidr, "256");
        assert_eq!(report.ipv6_cidr, "18446744073709551616");
        assert_eq!(
            report
                .subscriptions
                .iter()
                .map(|source| (source.line, source.valid))
                .collect::<Vec<_>>(),
            [(8, 0), (9, 0), (10, 2)]
        );
        assert_eq!(report.issue_count, 2);
        assert_eq!(
            report
                .issues
                .iter()
                .map(|issue| issue.line)
                .collect::<Vec<_>>(),
            [7, 8]
        );
        assert_eq!(report.issues[1].message, "下载失败");
        assert!(endpoints.is_none());

        let subscription = "https://example.invalid/body";
        let only_invalid = |_: usize, _: &Url| Ok("127.0.0.1\nnot an IP".into());
        let resolved = parse(&format!("1.1.1.1\n{subscription}"))
            .unwrap()
            .prepare(CfstPorts::fixed(443), 3)
            .resolve(only_invalid)
            .unwrap();
        assert_eq!(resolved.len(), 1);
        let error = parse(subscription)
            .unwrap()
            .prepare(CfstPorts::fixed(443), 3)
            .resolve(only_invalid)
            .unwrap_err();
        assert_eq!(error.to_string(), "没有可测速的候选 IP");
    }

    #[test]
    fn cfst_candidate_limit_prioritizes_direct_endpoints_and_deduplicates_sources() {
        let input = "104.16.0.1 # direct\n104.16.0.1:443 # same\n104.16.0.1:8443\n\
                     104.16.0.1/32 # range\n104.16.0.0/31\n\
                     2606:4700::1/128\nhttps://example.invalid/ips";
        let resolve = |limit| {
            parse(input)
                .unwrap()
                .prepare(CfstPorts::fixed(443), limit)
                .resolve(|line, _| {
                    assert_eq!(line, 7);
                    Ok("104.16.0.1:443 # sub\n104.16.0.2:443\n104.16.0.2 # duplicate".into())
                })
                .unwrap()
        };
        let sampled = resolve(4);
        assert_eq!(sampled.len(), 4);
        let direct = "104.16.0.1:443".parse().unwrap();
        let other_port = "104.16.0.1:8443".parse().unwrap();
        assert_eq!(
            sampled[&direct],
            BTreeSet::from_iter(["direct", "range", "same", "sub"].map(String::from))
        );
        assert!(sampled.contains_key(&other_port));
        assert_eq!(resolve(10).len(), 5);
        assert_eq!(
            resolve(2).into_keys().collect::<Vec<_>>(),
            [direct, other_port]
        );
        assert_eq!(resolve(1).into_keys().collect::<Vec<_>>(), [direct]);

        let cidrs = "2606:4700::/32\n2606:4700:1::/48\n104.16.0.1/32\n104.16.0.1:8443";
        let prepared = parse(cidrs).unwrap().prepare(CfstPorts::fixed(443), 256);
        let route_ips = prepared.ips();
        let ips = prepared.resolve(|_, _| unreachable!()).unwrap();
        assert_eq!(route_ips, ips.keys().map(SocketAddr::ip).collect());
        assert_eq!(ips.len(), 256);
        assert!(ips.contains_key(&direct));
        assert!(ips.contains_key(&other_port));
        let v6: IpNet = "2606:4700::/32".parse().unwrap();
        assert_eq!(
            ips.keys()
                .filter(|endpoint| v6.contains(&endpoint.ip()))
                .count(),
            254
        );
    }

    #[test]
    fn cfst_assigns_missing_ports_per_ip_across_all_sources() {
        let https = CfstPorts::default();
        assert_eq!(https.pool(), [443, 2053, 2083, 2087, 2096, 8443]);
        let http: CfstPorts = serde_json::from_str(r#"{"fixed":null,"protocol":"http"}"#).unwrap();
        assert_eq!(http.pool(), [80, 2052, 2082, 2086, 2095, 8080, 8880]);
        assert!(CfstPorts::fixed(65535).validate().is_err());

        let input = "104.16.0.1 # direct\n104.16.0.1/32 # range\n104.16.0.1:8443\n\
                     104.16.1.0/26\nhttps://example.invalid/ips";
        for ports in [https, http, CfstPorts::fixed(12345)] {
            let pool = ports.pool();
            let fixed = ports.fixed;
            let ip = "104.16.0.1".parse().unwrap();
            let expected = SocketAddr::new(ip, ports.pick(ip));
            let endpoints = parse(input)
                .unwrap()
                .prepare(ports, 256)
                .resolve(|_, _| Ok("104.16.0.1 # subscription\n[2606:4700::1]:2053".into()))
                .unwrap();
            assert_eq!(
                endpoints[&expected],
                BTreeSet::from(["direct", "range", "subscription"].map(String::from))
            );
            assert!(endpoints.contains_key(&"104.16.0.1:8443".parse().unwrap()));
            assert!(endpoints.contains_key(&"[2606:4700::1]:2053".parse().unwrap()));
            let range_ports: BTreeSet<_> = endpoints
                .keys()
                .filter(|endpoint| endpoint.ip().to_string().starts_with("104.16.1."))
                .map(SocketAddr::port)
                .collect();
            if let Some(port) = fixed {
                assert_eq!(range_ports, BTreeSet::from([port]));
            } else {
                assert!(range_ports.len() > 1);
                assert!(range_ports.iter().all(|port| pool.contains(port)));
            }
        }
    }

    #[test]
    fn cfst_cidr_expansion_budgets_unique_notes_per_endpoint() {
        let note = "a".repeat(MAX_EXPANDED_CIDR_NOTE_BYTES / 1024);
        let input = format!("104.16.0.0/22#{note}\n104.16.0.0/23#{note}");
        let resolve = |input| {
            parse(input)?
                .prepare(CfstPorts::fixed(443), 1024)
                .resolve(|_, _| unreachable!())
        };
        let endpoints = resolve(&input).unwrap();
        assert_eq!(endpoints.len(), 1024);
        assert!(
            endpoints
                .values()
                .all(|notes| notes.len() == 1 && notes.contains(&note))
        );

        let additional = format!("{input}\n104.16.0.0/32#b");
        assert!(
            resolve(&additional)
                .unwrap_err()
                .to_string()
                .contains("CIDR 展开后的备注过长")
        );
        let with_direct_duplicate = format!("{additional}\n104.16.0.0:443#{note}");
        assert_eq!(
            resolve(&with_direct_duplicate).unwrap()[&"104.16.0.0:443".parse().unwrap()].len(),
            2
        );

        let long_note = "n".repeat(1025);
        let mut input = format!("104.16.0.0/22#{long_note}\n");
        use std::fmt::Write as _;
        for port in 1..1024 {
            writeln!(input, "192.0.2.1:{port}").unwrap();
        }
        let endpoints = resolve(&input).unwrap();
        assert_eq!(endpoints.len(), 1024);
        assert_eq!(
            endpoints
                .values()
                .filter(|notes| notes.contains(&long_note))
                .count(),
            1
        );
    }

    #[test]
    fn cfst_rejects_port_65535_on_the_input_line_but_xray_keeps_it() {
        let body = "# comment\n[2606:4700::1]:65535 # unsupported by CFST";
        assert!(
            matches!(parse(body), Err(err) if err.to_string().contains("IP 列表第 2 行：CFST 不支持测速端口 65535"))
        );
        let subscription = "https://example.invalid/list";
        let error = parse(subscription)
            .unwrap()
            .prepare(CfstPorts::fixed(443), 1)
            .resolve(|_, _| Ok(body.into()))
            .unwrap_err();
        assert_eq!(
            error.to_string(),
            "IP 列表第 1 行：订阅内容第 2 行：CFST 不支持测速端口 65535"
        );
        let targets = parse_xray_targets(&format!("104.16.0.1:65535\n{subscription}"))
            .unwrap()
            .resolve(|_, _| Ok(body.into()))
            .unwrap();
        assert_eq!(targets.len(), 2);
        assert!(targets.keys().all(|(_, port)| *port == Some(u16::MAX)));
    }

    #[test]
    fn xray_targets_resolve_mixed_ips_domains_and_subscriptions() {
        let url = "https://bestcf.pages.dev/domain/mini.txt";
        let input = format!(
            "104.16.0.1:443#CF手填\n[2606:4700::1]\nwww.shopify.com:443#手填\n{url}\n{url}"
        );
        let parsed = parse_xray_targets(&input).unwrap();
        assert_eq!(
            parsed.ips(),
            BTreeSet::from([
                "104.16.0.1".parse().unwrap(),
                "2606:4700::1".parse().unwrap(),
            ])
        );
        assert!(parsed.has_unresolved());
        let mut downloads = 0;
        let hosts = parsed
            .resolve(|line, source| {
                downloads += 1;
                assert_eq!(line, 4);
                assert_eq!(source.as_str(), url);
                Ok(concat!(
                    "\u{feff}162.159.198.1:8443#▼ 精选 IP\r\n",
                    "www.shopify.com:443#企业域名 | Shopify\r\n",
                    "[2606:4700::1111]:443#IPv6\r\n",
                    "skk.moe\r\n",
                )
                .into())
            })
            .unwrap();
        assert_eq!(downloads, 1);
        assert_eq!(hosts.len(), 6);
        assert_eq!(
            hosts[&(TargetHost::Domain("www.shopify.com".into()), Some(443))],
            BTreeSet::from(["手填".into(), "企业域名 | Shopify".into()])
        );
        assert_eq!(
            hosts[&(TargetHost::Ip("162.159.198.1".parse().unwrap()), Some(8443))],
            BTreeSet::from(["▼ 精选 IP".into()])
        );
        assert!(hosts[&(TargetHost::Domain("skk.moe".into()), None)].is_empty());

        for (body, expected) in [
            ("192.168.1.1:443", "订阅内容第 1 行不是有效的公网 IP"),
            ("# only comment", "订阅不包含可测速的 IP 或域名"),
            (
                "ok.example\nhttps://nested.example/list.txt",
                "订阅内容第 2 行",
            ),
        ] {
            let error = parse_xray_targets(url)
                .unwrap()
                .resolve(|_, _| Ok(body.into()))
                .unwrap_err();
            assert!(
                error
                    .to_string()
                    .starts_with(&format!("待测目标第 1 行：{expected}")),
                "{error}"
            );
        }
    }
}
