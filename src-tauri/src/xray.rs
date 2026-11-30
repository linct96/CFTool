use crate::{
    probe::{Row, finite},
    process::{Control, Result, Running, command},
};
use percent_encoding::percent_decode_str;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    cmp::Ordering as CmpOrdering,
    collections::HashMap,
    fmt,
    fs::OpenOptions,
    io,
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    os::unix::fs::OpenOptionsExt,
    path::Path,
    process::Stdio,
    str::FromStr,
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};
use url::{Host, Url};
use uuid::Uuid;

pub const DEFAULT_URL: &str = "https://www.gstatic.com/generate_204";
pub const DEFAULT_ROUNDS: u32 = 3;
pub const DEFAULT_TIMEOUT: u32 = 8;
pub const DEFAULT_PARALLEL: usize = 4;
pub const MAX_BATCH_CONFIG_BYTES: usize = 8 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Options {
    pub url: String,
    pub rounds: u32,
    pub timeout: u32,
    pub parallel: usize,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            url: DEFAULT_URL.into(),
            rounds: DEFAULT_ROUNDS,
            timeout: DEFAULT_TIMEOUT,
            parallel: DEFAULT_PARALLEL,
        }
    }
}

fn parse_number<T: FromStr + PartialOrd + fmt::Display>(
    label: &str,
    raw: Option<&str>,
    default: T,
    min: T,
    max: T,
) -> Result<T> {
    let value = match raw {
        Some(s) => s.parse().map_err(|_| format!("Xray 参数 {label} 无效"))?,
        None => default,
    };
    if !(min <= value && value <= max) {
        return Err(format!("Xray 参数 {label} 必须在 {min}–{max} 之间").into());
    }
    Ok(value)
}

impl Options {
    pub fn parse(settings: &HashMap<String, String>) -> Result<Self> {
        let get = |key: &str| {
            settings
                .get(key)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
        };
        let raw_url = get("url").unwrap_or(DEFAULT_URL);
        let invalid = "Xray 测速地址必须为有效的 HTTP / HTTPS URL";
        let url = Url::parse(raw_url).map_err(|_| invalid)?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.has_host()
            || !url.username().is_empty()
            || url.password().is_some()
            || raw_url.chars().any(char::is_whitespace)
        {
            return Err(invalid.into());
        }
        let rounds = parse_number("rounds", get("rounds"), DEFAULT_ROUNDS, 1, 10)?;
        let timeout = parse_number("timeout", get("timeout"), DEFAULT_TIMEOUT, 1, 60)?;
        let parallel = parse_number("parallel", get("parallel"), DEFAULT_PARALLEL, 1, 16)?;
        Ok(Self {
            url: url.into(),
            rounds,
            timeout,
            parallel,
        })
    }

    pub fn snapshot(&self) -> HashMap<String, String> {
        HashMap::from([
            ("url".into(), self.url.clone()),
            ("rounds".into(), self.rounds.to_string()),
            ("timeout".into(), self.timeout.to_string()),
            ("parallel".into(), self.parallel.to_string()),
        ])
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Deserialize, Serialize)]
#[serde(try_from = "String", into = "String")]
pub enum Endpoint {
    Ip(SocketAddr),
    Domain { host: String, port: u16 },
}

impl Endpoint {
    pub fn is_ip(&self) -> bool {
        matches!(self, Self::Ip(_))
    }

    pub fn ip(&self) -> Option<IpAddr> {
        match self {
            Self::Ip(addr) => Some(addr.ip()),
            Self::Domain { .. } => None,
        }
    }
}

pub fn domain_name(raw: &str) -> Option<String> {
    if raw.contains('%') {
        return None;
    }
    let Host::Domain(host) = Host::parse(raw).ok()? else {
        return None;
    };
    let name = host.strip_suffix('.').unwrap_or(&host);
    (name.len() <= 253
        && name.split('.').all(|label| {
            (1..=63).contains(&label.len())
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        }))
    .then_some(host)
}

impl From<SocketAddr> for Endpoint {
    fn from(endpoint: SocketAddr) -> Self {
        Self::Ip(endpoint)
    }
}

impl TryFrom<String> for Endpoint {
    type Error = &'static str;

    fn try_from(value: String) -> std::result::Result<Self, Self::Error> {
        if let Ok(endpoint) = value.parse::<SocketAddr>()
            && endpoint.port() != 0
        {
            return Ok(Self::Ip(endpoint));
        }
        value
            .rsplit_once(':')
            .and_then(|(host, port)| {
                let port = port.parse().ok().filter(|port| *port != 0)?;
                Some(Self::Domain {
                    host: domain_name(host)?,
                    port,
                })
            })
            .ok_or("Xray 入口无效")
    }
}

impl fmt::Display for Endpoint {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Ip(endpoint) => write!(f, "{endpoint}"),
            Self::Domain { host, port } => write!(f, "{host}:{port}"),
        }
    }
}

impl From<Endpoint> for String {
    fn from(endpoint: Endpoint) -> Self {
        endpoint.to_string()
    }
}

pub struct Node {
    pub name: Option<String>,
    pub port: u16,
    id: Uuid,
    stream: Value,
}

impl Node {
    pub fn parse(link: &str) -> Option<Self> {
        if link.chars().any(char::is_whitespace) {
            return None;
        }
        let url = Url::parse(link).ok()?;
        if url.scheme() != "vless" || url.password().is_some() || !url.path().is_empty() {
            return None;
        }
        let id = Uuid::parse_str(url.username()).ok()?;
        let host = url.host_str()?.trim_matches(['[', ']']);
        let port = url.port().unwrap_or(443);
        if port == 0 || host.is_empty() || url.query()?.split('&').any(|part| !part.contains('=')) {
            return None;
        }
        let mut qs = HashMap::new();
        for (key, value) in url.query_pairs() {
            if !matches!(
                key.as_ref(),
                "type"
                    | "security"
                    | "encryption"
                    | "flow"
                    | "sni"
                    | "host"
                    | "path"
                    | "alpn"
                    | "fp"
                    | "ech"
            ) || qs.insert(key, value).is_some()
            {
                return None;
            }
        }
        let get = |key: &str| qs.get(key).map(|v| v.as_ref());
        if get("type") != Some("ws")
            || get("security") != Some("tls")
            || get("encryption").unwrap_or("none") != "none"
            || get("flow").is_some_and(|flow| !flow.is_empty())
        {
            return None;
        }
        let nonempty = |key: &str| get(key).filter(|v| !v.is_empty());
        let sni = nonempty("sni").unwrap_or(host);
        let mut tls = json!({"serverName": sni});
        if let Some(alpn) = nonempty("alpn") {
            tls["alpn"] = json!(alpn.split(',').collect::<Vec<_>>());
        }
        if let Some(fp) = nonempty("fp") {
            tls["fingerprint"] = json!(fp);
        }
        if let Some(ech) = get("ech") {
            if ech.is_empty() || ech.chars().any(|c| c.is_whitespace() || c.is_control()) {
                return None;
            }
            tls["echConfigList"] = json!(ech);
        }
        let stream = json!({
            "network": "ws", "security": "tls", "tlsSettings": tls,
            "wsSettings": {"host": nonempty("host").unwrap_or(sni), "path": nonempty("path").unwrap_or("/")},
        });
        let name = url
            .fragment()
            .and_then(|fragment| percent_decode_str(fragment).decode_utf8().ok())
            .map(|name| name.trim().to_owned())
            .filter(|name| !name.is_empty() && !name.chars().any(char::is_control));
        Some(Self {
            name,
            port,
            id,
            stream,
        })
    }

    pub fn fingerprint(&self) -> String {
        let mut hash = Sha256::new();
        hash.update(self.id.as_bytes());
        hash.update(self.port.to_be_bytes());
        hash.update(self.stream.to_string());
        format!("{:x}", hash.finalize())
    }

    pub fn reserve_batch_config(&self, count: usize, remaining: &mut usize) -> Result<()> {
        // Each outbound repeats the serialized stream. Allow 1 KiB per target for the
        // endpoint, SOCKS account, routing rule, and its share of the batch envelope.
        *remaining = self
            .stream
            .to_string()
            .len()
            .checked_add(1024)
            .and_then(|per_target| per_target.checked_mul(count))
            .and_then(|bytes| remaining.checked_sub(bytes))
            .ok_or("展开后的 Xray 配置过大，请缩短节点配置或减少测速组合")?;
        Ok(())
    }

    fn outbound(&self, endpoint: Endpoint, tag: &str) -> Value {
        let (address, port) = match endpoint {
            Endpoint::Ip(endpoint) => (endpoint.ip().to_string(), endpoint.port()),
            Endpoint::Domain { host, port } => (host, port),
        };
        json!({
            "tag": tag, "protocol": "vless", "settings": {"vnext": [{
                "address": address, "port": port,
                "users": [{"id": self.id.to_string(), "encryption": "none"}],
            }]}, "streamSettings": self.stream,
        })
    }
}

struct Target<E> {
    node: usize,
    endpoint: E,
}

fn group_targets<E: Clone>(nodes: &[(&Node, &[E])], max_parallel: usize) -> Vec<Vec<Target<E>>> {
    let count: usize = nodes.iter().map(|(_, endpoints)| endpoints.len()).sum();
    if count == 0 {
        return Vec::new();
    }
    let parallel = count.min(max_parallel.max(1));
    let mut lanes: Vec<_> = (0..parallel).map(|_| Vec::new()).collect();
    let targets = nodes.iter().enumerate().flat_map(|(node, (_, endpoints))| {
        endpoints
            .iter()
            .cloned()
            .map(move |endpoint| Target { node, endpoint })
    });
    for (index, target) in targets.enumerate() {
        lanes[index % parallel].push(target);
    }
    lanes
}

fn route_user(lane: usize, index: usize) -> String {
    format!("target-{lane}-{index}")
}

fn batch_config<E: Clone + Into<Endpoint>>(
    nodes: &[(&Node, &[E])],
    lanes: &[Vec<Target<E>>],
    locals: &[SocketAddr],
    password: &str,
) -> Value {
    let mut inbounds = Vec::new();
    let mut outbounds = vec![json!({"protocol": "blackhole", "tag": "reject"})];
    let mut rules = Vec::new();
    for (lane, (targets, local)) in lanes.iter().zip(locals).enumerate() {
        let inbound = format!("lane-{lane}");
        let mut accounts = Vec::new();
        for (index, target) in targets.iter().enumerate() {
            let user = route_user(lane, index);
            // SOCKS authentication selects an outbound without changing the HTTPS destination.
            accounts.push(json!({"user": user, "pass": password}));
            rules.push(json!({"inboundTag": [inbound], "user": [user], "outboundTag": user}));
            outbounds.push(
                nodes[target.node]
                    .0
                    .outbound(target.endpoint.clone().into(), &user),
            );
        }
        inbounds.push(json!({
            "tag": inbound, "listen": local.ip(), "port": local.port(), "protocol": "socks",
            "settings": {"auth": "password", "accounts": accounts},
        }));
    }
    json!({
        "log": {"loglevel": "none"}, "inbounds": inbounds, "outbounds": outbounds,
        "routing": {"rules": rules},
    })
}

fn measurement(output: &str) -> Option<f64> {
    let (status, seconds) = output.trim().split_once(' ')?;
    if status != "204" {
        return None;
    }
    let ms = finite(seconds).ok()? * 1000.0;
    ms.is_finite().then_some(ms)
}

fn probe_204(
    work: &Path,
    proxy: &str,
    auth: &str,
    url: &str,
    timeout: u32,
    control: &Control,
) -> Result<Option<f64>> {
    let max_time = timeout.to_string();
    let output = Running::start(
        command("/usr/bin/curl")
            .current_dir(work)
            .args([
                "-q",
                "-s",
                "--globoff",
                "--config",
                "-",
                "--noproxy",
                "",
                "--proxy",
                proxy,
                "--socks5-basic",
                "--max-time",
                &max_time,
                "-o",
                "/dev/null",
                "-w",
                "%{http_code} %{time_total}",
                url,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped()),
        control,
    )?
    .exchange(
        auth.as_bytes(),
        128,
        control,
        Duration::from_secs(u64::from(timeout) + 1),
    );
    match output {
        Ok((status, stdout)) if status.success() => Ok(measurement(std::str::from_utf8(&stdout)?)),
        Ok(_) => Ok(None),
        Err(e)
            if e.downcast_ref::<io::Error>()
                .is_some_and(|e| e.kind() == io::ErrorKind::TimedOut) =>
        {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

fn test_lane<E: Clone>(
    targets: &[Target<E>],
    rounds: u32,
    control: &Control,
    failed: &AtomicBool,
    mut probe: impl FnMut(usize) -> Result<Option<f64>>,
    mut on_update: impl FnMut(&Target<E>, Row<E>) -> Result<()>,
) -> Result<Vec<Row<E>>> {
    let mut samples = vec![Vec::new(); targets.len()];
    for round in 0..rounds {
        if round > 0 && targets.len() == 1 {
            control.sleep(Duration::from_secs(1))?;
        }
        for (index, samples) in samples.iter_mut().enumerate() {
            control.check()?;
            if failed.load(Ordering::Relaxed) {
                return Ok(Vec::new());
            }
            samples.extend(probe(index)?);
            on_update(
                &targets[index],
                summarize_samples(targets[index].endpoint.clone(), round + 1, samples),
            )?;
        }
    }
    Ok(targets
        .iter()
        .zip(samples)
        .map(|(target, samples)| summarize_samples(target.endpoint.clone(), rounds, &samples))
        .collect())
}

fn summarize_samples<E>(endpoint: E, sent: u32, samples: &[f64]) -> Row<E> {
    let mut sorted = samples.to_vec();
    sorted.sort_by(f64::total_cmp);
    let received = sorted.len() as u32;
    let mid = sorted.len() / 2;
    let latency = if sorted.is_empty() {
        None
    } else if sorted.len().is_multiple_of(2) {
        Some(f64::midpoint(sorted[mid - 1], sorted[mid]))
    } else {
        Some(sorted[mid])
    };
    Row {
        endpoint,
        sent,
        received,
        loss: 1.0 - f64::from(received) / f64::from(sent),
        latency,
        latency_min: sorted.first().copied(),
        latency_max: sorted.last().copied(),
        speed: None,
        colo: None,
        notes: Vec::new(),
    }
}

fn start_batch<E: Clone + Into<Endpoint>>(
    xray: &Path,
    work: &Path,
    nodes: &[(&Node, &[E])],
    lanes: &[Vec<Target<E>>],
    password: &str,
    control: &Control,
) -> Result<(Running, Vec<SocketAddr>)> {
    control.check()?;
    let listeners = (0..lanes.len())
        .map(|_| TcpListener::bind((Ipv4Addr::LOCALHOST, 0)))
        .collect::<io::Result<Vec<_>>>()?;
    let locals = listeners
        .iter()
        .map(TcpListener::local_addr)
        .collect::<io::Result<Vec<_>>>()?;
    let config_path = work.join("xray.json");
    let config = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&config_path)?;
    serde_json::to_writer(config, &batch_config(nodes, lanes, &locals, password))?;
    // shortcut: Xray binds its own sockets; retry with fresh ports if local bind races become common.
    drop(listeners);
    let mut engine = Running::start(
        command(xray)
            .current_dir(work)
            .args(["run", "-c"])
            .arg(config_path),
        control,
    )
    .map_err(|e| format!("无法启动 Xray：{e}"))?;
    let started = Instant::now();
    for local in &locals {
        while TcpStream::connect_timeout(local, Duration::from_millis(100)).is_err() {
            if engine.exited()? || started.elapsed() >= Duration::from_secs(5) {
                return Err("Xray 启动失败，请检查端口、版本和节点参数".into());
            }
            control.sleep(Duration::from_millis(10))?;
        }
    }
    if engine.exited()? {
        return Err("Xray 启动失败，请检查端口、版本和节点参数".into());
    }
    Ok((engine, locals))
}

pub fn retest<E: Clone + Into<Endpoint> + fmt::Display + Send + Sync>(
    xray: &Path,
    work: &Path,
    nodes: &[(&Node, &[E])],
    options: &Options,
    control: &Control,
    progress: impl Fn(String) + Sync,
    on_update: impl Fn(usize, Row<E>) -> Result<()> + Sync,
) -> Result<Vec<Vec<Row<E>>>> {
    let mut results = vec![Vec::new(); nodes.len()];
    let lanes = group_targets(nodes, options.parallel);
    if lanes.is_empty() {
        return Ok(results);
    }
    let password = Uuid::new_v4().simple().to_string();
    let total = lanes.iter().map(Vec::len).sum::<usize>() * options.rounds as usize;
    let parallel = lanes.len();
    let report = |done| progress(format!("Xray 测速中…（{parallel} 路，{done}/{total} 次）"));
    report(0);
    let (engine, locals) = start_batch(xray, work, nodes, &lanes, &password, control)?;
    let state = Mutex::new((engine, 0));
    let failed = AtomicBool::new(false);
    thread::scope(|scope| -> Result<()> {
        let workers: Vec<_> = lanes
            .iter()
            .zip(locals)
            .enumerate()
            .map(|(lane, (targets, local))| {
                let (state, failed, password, report, on_update) =
                    (&state, &failed, &password, &report, &on_update);
                scope.spawn(move || {
                    let proxy = format!("socks5h://{local}");
                    let rows = test_lane(
                        targets,
                        options.rounds,
                        control,
                        failed,
                        |index| {
                            let auth = format!(
                                "proxy-user = \"{}:{password}\"\n",
                                route_user(lane, index)
                            );
                            let sample = probe_204(
                                work,
                                &proxy,
                                &auth,
                                &options.url,
                                options.timeout,
                                control,
                            )?;
                            let (engine, done) = &mut *state.lock().unwrap();
                            if engine.exited()? {
                                return Err("测试中 Xray 意外退出".into());
                            }
                            *done += 1;
                            report(*done);
                            Ok(sample)
                        },
                        |target, row| on_update(target.node, row),
                    );
                    if rows.is_err() {
                        failed.store(true, Ordering::Relaxed);
                    }
                    rows
                })
            })
            .collect();
        for (targets, worker) in lanes.iter().zip(workers) {
            for (target, row) in targets.iter().zip(worker.join().unwrap()?) {
                results[target.node].push(row);
            }
        }
        Ok(())
    })?;
    drop(state);
    for rows in &mut results {
        sort_results(rows);
    }
    Ok(results)
}

fn cmp_opt_latency(a: Option<f64>, b: Option<f64>) -> CmpOrdering {
    match (a, b) {
        (Some(x), Some(y)) => x.total_cmp(&y),
        (Some(_), None) => CmpOrdering::Less,
        (None, Some(_)) => CmpOrdering::Greater,
        (None, None) => CmpOrdering::Equal,
    }
}

pub fn sort_results(rows: &mut [Row<impl fmt::Display>]) {
    rows.sort_by(|a, b| {
        b.received
            .cmp(&a.received)
            .then_with(|| cmp_opt_latency(a.latency, b.latency))
            .then_with(|| a.endpoint.to_string().cmp(&b.endpoint.to_string()))
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(any(target_os = "linux", target_arch = "aarch64"))]
    use {
        crate::{engines::test_binaries, process::PrivateDir},
        std::{fs, io::Write},
    };

    #[test]
    fn parses_and_validates_xray_options() {
        let defaults = Options::parse(&HashMap::new()).unwrap();
        assert_eq!(defaults, Options::default());

        let custom = Options::parse(&HashMap::from([
            (
                "url".into(),
                "https://cp.cloudflare.com/generate_204".into(),
            ),
            ("rounds".into(), "5".into()),
            ("timeout".into(), "12".into()),
            ("parallel".into(), "8".into()),
        ]))
        .unwrap();
        assert_eq!(custom.rounds, 5);
        assert_eq!(custom.timeout, 12);
        assert_eq!(custom.parallel, 8);
        assert_eq!(Options::parse(&custom.snapshot()).unwrap(), custom);

        for invalid in [
            ("url", "ftp://example.com"),
            ("url", "https://user:pass@example.com/204"),
            ("rounds", "0"),
            ("rounds", "11"),
            ("timeout", "0"),
            ("timeout", "61"),
            ("parallel", "0"),
            ("parallel", "17"),
        ] {
            assert!(
                Options::parse(&HashMap::from([(invalid.0.into(), invalid.1.into())])).is_err(),
                "{invalid:?}"
            );
        }
    }

    #[test]
    fn balances_unique_targets_and_rotates_rounds_per_lane() {
        let node = Node::parse(
            "vless://00000000-0000-4000-8000-000000000001@edge.example?type=ws&security=tls",
        )
        .unwrap();
        let rows: Vec<_> = (1..=14)
            .map(|port| SocketAddr::from(([127, 0, 0, 1], port)))
            .collect();
        for (count, max_parallel, expected) in [
            (0, 4, 0),
            (1, 4, 1),
            (3, 4, 3),
            (4, 4, 4),
            (12, 4, 4),
            (20, 6, 6),
        ] {
            let nodes = [
                (&node, &rows[..count.min(10)]),
                (&node, &rows[..count.saturating_sub(10)]),
            ];
            assert_eq!(group_targets(&nodes, max_parallel).len(), expected);
        }
        let lanes = group_targets(&[(&node, &rows), (&node, &rows[..3])], 4);
        assert_eq!(lanes.iter().map(Vec::len).collect::<Vec<_>>(), [5, 4, 4, 4]);
        let mut assigned = std::collections::BTreeSet::new();
        for targets in lanes {
            for target in &targets {
                assert!(assigned.insert((target.node, target.endpoint)));
            }
            let mut order = Vec::new();
            let mut updates = Vec::new();
            let result = test_lane(
                &targets,
                3,
                &Control::default(),
                &AtomicBool::new(false),
                |index| {
                    order.push(index);
                    let round = (order.len() - 1) / targets.len();
                    Ok([Some(100.0), None, Some(20.0)][round])
                },
                |target, row| {
                    updates.push((target.endpoint, row.sent, row.received));
                    Ok(())
                },
            )
            .unwrap();
            let one_round: Vec<_> = (0..targets.len()).collect();
            assert_eq!(order, one_round.repeat(3));
            assert_eq!(updates.len(), targets.len() * 3);
            assert_eq!(updates[0].1, 1);
            assert_eq!(updates[targets.len()].1, 2);
            assert_eq!(updates[targets.len() * 2].1, 3);
            assert!(result.iter().all(|row| row.sent == 3
                && row.received == 2
                && [row.latency_min, row.latency, row.latency_max]
                    == [Some(20.0), Some(60.0), Some(100.0)]));
        }
        assert_eq!(assigned.len(), 17);
    }

    #[cfg(any(target_os = "linux", target_arch = "aarch64"))]
    #[test]
    fn bundled_xray_switches_outbounds_on_one_port() {
        let work = PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let upstream = server.local_addr().unwrap();
        let port = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let local = port.local_addr().unwrap();
        let node = Node::parse(
            "vless://00000000-0000-4000-8000-000000000001@edge.example?type=ws&security=tls",
        )
        .unwrap();
        let rows = [upstream, local];
        let nodes = [(&node, rows.as_slice())];
        let mut config = batch_config(&nodes, &group_targets(&nodes, 1), &[local], "test-password");
        config["outbounds"][1] = json!({
            "tag": route_user(0, 0), "protocol": "freedom", "settings": {"redirect": upstream.to_string()},
        });
        config["outbounds"][2] = json!({"tag": route_user(0, 1), "protocol": "blackhole"});
        let config_path = work.path().join("test.json");
        fs::write(&config_path, config.to_string()).unwrap();
        let binary = test_binaries().join("xray");
        let control = Control::default();
        drop(port);
        let mut engine = Running::start(
            command(binary).args(["run", "-c"]).arg(config_path),
            &control,
        )
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        while TcpStream::connect(local).is_err() {
            assert!(!engine.exited().unwrap() && Instant::now() < deadline);
            thread::sleep(Duration::from_millis(20));
        }
        let server = thread::spawn(move || {
            use std::io::{BufRead, BufReader};
            server.set_nonblocking(true).unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut client = loop {
                match server.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e)
                        if e.kind() == io::ErrorKind::WouldBlock && Instant::now() < deadline =>
                    {
                        thread::sleep(Duration::from_millis(20))
                    }
                    Err(e) => panic!("HTTP probe did not arrive: {e}"),
                }
            };
            client.set_nonblocking(false).unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut request = BufReader::new(&client).lines();
            assert_eq!(
                request.next().unwrap().unwrap(),
                "GET /generate_204?choices={a,b}&range=[1-2] HTTP/1.1"
            );
            for line in request {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            client
                .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                .unwrap();
        });
        let probe = |index| {
            probe_204(
                work.path(),
                &format!("socks5h://{local}"),
                &format!("proxy-user = \"{}:test-password\"\n", route_user(0, index)),
                "http://probe.invalid/generate_204?choices={a,b}&range=[1-2]",
                DEFAULT_TIMEOUT,
                &control,
            )
            .unwrap()
        };
        assert_eq!(probe(1), None);
        assert!(probe(0).is_some());
        server.join().unwrap();
    }

    #[test]
    fn parses_node_and_builds_config_for_candidate() {
        let link = "vless://00000000-0000-4000-8000-000000000001@edge.example:8443?type=ws&security=tls&sni=tls.example&host=ws.example&path=%2Fa%3Fb%3Dc#demo";
        let node = Node::parse(link).unwrap();
        assert_eq!(node.name.as_deref(), Some("demo"));
        let renamed = Node::parse(&link.replace("#demo", "#ORA-CDN+%E9%A6%99%E6%B8%AF")).unwrap();
        assert_eq!(renamed.name.as_deref(), Some("ORA-CDN+香港"));
        assert_eq!(renamed.fingerprint(), node.fingerprint());
        for fragment in ["", "#", "#%20", "#%FF", "#demo%00"] {
            assert!(
                Node::parse(&link.replace("#demo", fragment))
                    .unwrap()
                    .name
                    .is_none()
            );
        }
        assert!(node.stream["tlsSettings"].get("echConfigList").is_none());
        assert!(Node::parse(&link.replace("type=ws", "type=grpc")).is_none());
        assert!(Node::parse(&link.replace("#", "&allowInsecure=1#")).is_none());
        for query in ["&ech=", "&ech=%00", "&ech=a&ech=b"] {
            assert!(Node::parse(&link.replace('#', &format!("{query}#"))).is_none());
        }
        let ech_link = link.replace(
            "#demo",
            "&fp=chrome&ech=cloudflare-ech.com%2Bhttps%3A%2F%2Fdns.alidns.com%2Fdns-query#demo",
        );
        let node = Node::parse(&ech_link).unwrap();
        assert_eq!(node.port, 8443);
        let rows = [
            Endpoint::try_from("[2001:db8::1]:2053".to_owned()).unwrap(),
            Endpoint::Domain {
                host: domain_name("Preferred.Example").unwrap(),
                port: node.port,
            },
        ];
        let nodes = [(&node, rows.as_slice())];
        let config = batch_config(
            &nodes,
            &group_targets(&nodes, 1),
            &["127.0.0.1:12345".parse().unwrap()],
            "test-password",
        );
        let outbound = &config["outbounds"][1];
        assert_eq!(outbound["settings"]["vnext"][0]["address"], "2001:db8::1");
        let tls = &outbound["streamSettings"]["tlsSettings"];
        assert_eq!(tls["serverName"], "tls.example");
        assert_eq!(
            tls["echConfigList"],
            "cloudflare-ech.com+https://dns.alidns.com/dns-query"
        );
        assert_eq!(outbound["streamSettings"]["wsSettings"]["path"], "/a?b=c");
        let domain = &config["outbounds"][2];
        assert_eq!(
            domain["settings"]["vnext"][0]["address"],
            "preferred.example"
        );
        assert_eq!(domain["settings"]["vnext"][0]["port"], 8443);
        assert_eq!(domain["streamSettings"], outbound["streamSettings"]);
        assert_eq!(domain["streamSettings"]["wsSettings"]["host"], "ws.example");
        for invalid in [
            "https://example.com",
            "example.com:443",
            "1.2.3.4",
            "a..example",
            "%61.example",
        ] {
            assert!(domain_name(invalid).is_none());
        }
        assert_eq!(measurement("204 0.100"), Some(100.0));
        assert_eq!(measurement("302 0.100"), None);

        #[cfg(any(target_os = "linux", target_arch = "aarch64"))]
        {
            let work =
                PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
            let binary = test_binaries().join("xray");
            let config_path = work.path().join("test.json");
            fs::write(&config_path, config.to_string()).unwrap();
            assert!(
                command(binary)
                    .args(["run", "-test", "-c"])
                    .arg(config_path)
                    .status()
                    .unwrap()
                    .success()
            );
        }
    }
}
