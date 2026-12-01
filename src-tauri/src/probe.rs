use crate::{
    candidates::{self, TargetHost},
    favorites::{FavoriteEntry, FavoriteXray},
    history::{self, Batch, Kind, NodeRef, Record, Retest, Scan, Status},
    process::{Control, PrivateDir, Result, Running, command},
    xray::{self, Endpoint},
};
use serde::{Deserialize, Serialize};
#[cfg(unix)]
use std::process::Stdio;
#[cfg(any(unix, test))]
use std::time::Duration;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fmt::Display,
    fs,
    net::{IpAddr, SocketAddr},
    path::{Path, PathBuf},
    str::FromStr,
    sync::Mutex,
};
use url::Url;
use uuid::Uuid;

pub const MAX_XRAY_TESTS: usize = 2048;
const MAX_XRAY_NOTE_BYTES: usize = 1024 * 1024;

fn xray_combination_limit() -> String {
    format!("目标和节点的测速组合不能超过 {MAX_XRAY_TESTS} 个")
}

fn reserve_xray_notes<'a>(
    budget: &mut usize,
    notes: impl IntoIterator<Item = &'a String>,
    copies: usize,
) -> Result<()> {
    for note in notes {
        *budget = note
            .len()
            .checked_mul(copies)
            .and_then(|bytes| budget.checked_sub(bytes))
            .ok_or("目标与节点组合的备注过长，请缩短备注、节点名称或减少节点")?;
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct Request {
    #[serde(flatten)]
    input: CfstInput,
    settings: HashMap<String, String>,
    #[serde(skip)]
    preview: Option<candidates::CfstEndpoints>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CfstInput {
    ips: String,
    candidate_limit: usize,
    ports: candidates::CfstPorts,
}

impl CfstInput {
    fn validate(&self) -> Result<()> {
        crate::check_cfst_input_size(&self.ips)?;
        if !(1..=1024).contains(&self.candidate_limit) {
            return Err("每轮候选 IP 上限必须在 1–1024 之间".into());
        }
        self.ports.validate()
    }

    fn matches(&self, other: &Self) -> bool {
        self.ips == other.ips
            && self.candidate_limit == other.candidate_limit
            && self.ports.same_strategy(&other.ports)
    }
}

struct SavedPreview {
    id: String,
    input: CfstInput,
    endpoints: candidates::CfstEndpoints,
}

#[derive(Default)]
pub struct CfstPreviewStore(Mutex<Option<SavedPreview>>);

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CfstPreview {
    #[serde(flatten)]
    check: candidates::CandidateCheck,
    total: Option<usize>,
    preview_id: Option<String>,
}

impl CfstPreviewStore {
    pub fn check(
        &self,
        input: CfstInput,
        download: impl FnMut(usize, &Url) -> Result<String>,
    ) -> Result<CfstPreview> {
        input.validate()?;
        let (check, endpoints) = candidates::CandidateCheck::inspect(
            &input.ips,
            input.ports.clone(),
            input.candidate_limit,
            download,
        )?;
        let total = endpoints.as_ref().map(BTreeMap::len);
        let saved = endpoints.map(|endpoints| SavedPreview {
            id: Uuid::new_v4().to_string(),
            input,
            endpoints,
        });
        let preview_id = saved.as_ref().map(|saved| saved.id.clone());
        *self.0.lock().unwrap() = saved;
        Ok(CfstPreview {
            check,
            total,
            preview_id,
        })
    }
}

impl Request {
    pub fn use_preview(&mut self, store: &CfstPreviewStore, id: &str) -> Result<()> {
        let mut saved = store.0.lock().unwrap();
        if !saved
            .as_ref()
            .is_some_and(|saved| saved.id == id && saved.input.matches(&self.input))
        {
            return Err("候选预览已失效，请重新检查候选".into());
        }
        self.preview = saved.take().map(|saved| saved.endpoints);
        Ok(())
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct Row<E = SocketAddr> {
    pub endpoint: E,
    pub sent: u32,
    pub received: u32,
    pub loss: f64,
    pub latency: Option<f64>,
    pub latency_min: Option<f64>,
    pub latency_max: Option<f64>,
    pub speed: Option<f64>,
    pub colo: Option<String>,
    pub notes: Vec<String>,
}

impl From<Row> for Row<Endpoint> {
    fn from(row: Row) -> Self {
        Self {
            endpoint: row.endpoint.into(),
            sent: row.sent,
            received: row.received,
            loss: row.loss,
            latency: row.latency,
            latency_min: row.latency_min,
            latency_max: row.latency_max,
            speed: row.speed,
            colo: row.colo,
            notes: row.notes,
        }
    }
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Group {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_fingerprint: Option<String>,
    pub node: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archive_port: Option<u16>,
    pub cfst: Vec<Row>,
    pub xray: Vec<Row<Endpoint>>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct CandidateItem<E = SocketAddr> {
    pub endpoint: E,
    pub notes: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct CandidateGroup {
    pub node: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    pub default_port: u16,
    pub items: Vec<CandidateItem<String>>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct XrayNodeTargets {
    pub node: usize,
    pub endpoints: Vec<Endpoint>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    CheckingNetwork,
    PreparingTask,
    Cfst,
    PreparingXray,
    Xray,
    SavingResults,
    Completed,
    Paused,
    Failed,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Event {
    Accepted,
    Stage {
        stage: Stage,
        progress: Option<[usize; 2]>,
    },
    Subscription {
        line: usize,
    },
    RouteWarning {
        message: String,
    },
    Candidates {
        history_id: String,
        groups: Vec<CandidateGroup>,
    },
    CfstBatchStart {
        default_port: u16,
        endpoints: Vec<SocketAddr>,
    },
    CfstBatchDone {
        default_port: u16,
        endpoints: Vec<SocketAddr>,
        rows: Vec<Row>,
    },
    XrayTargets {
        targets: Vec<XrayNodeTargets>,
        rounds: u32,
    },
    XrayUpdate {
        node: usize,
        row: Row<Endpoint>,
    },
}

fn stage(stage: Stage) -> Event {
    Event::Stage {
        stage,
        progress: None,
    }
}

struct Options {
    threads: usize,
    args: Vec<String>,
    download: bool,
}

impl Options {
    fn parse(settings: &HashMap<String, String>) -> Result<Self> {
        let get = |key: &str| {
            settings
                .get(key)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
        };
        let low = number("tll", get("tll"), 0, 0, 300000)?;
        let httping = get("mode") == Some("http");
        let download = get("download") == Some("yes");
        let mut args = vec!["-p".into(), "0".into()];
        let threads = number("n", get("n"), 200, 1, 1000)?;
        add(&mut args, "t", number("t", get("t"), 4, 1, 100)?);
        add(&mut args, "tll", low);
        add(&mut args, "tl", number("tl", get("tl"), 9999, low, 300000)?);
        add(
            &mut args,
            "tlr",
            number("tlr", get("tlr"), 0.0f64, 0.0, 1.0)?,
        );
        if httping {
            args.push("-httping".into());
            if let Some(code) = get("httping-code") {
                add(
                    &mut args,
                    "httping-code",
                    number("httping-code", Some(code), 200, 100, 599)?,
                );
            }
            if let Some(colo) = get("cfcolo") {
                if !colo.split(',').all(|s| {
                    (2..=3).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphabetic())
                }) {
                    return Err("地区过滤应填写逗号分隔的地区代码，如 HKG,NRT".into());
                }
                add(&mut args, "cfcolo", colo.to_ascii_uppercase());
            }
        }
        if download {
            add(&mut args, "dn", number("dn", get("dn"), 10, 1, 1000)?);
            add(&mut args, "dt", number("dt", get("dt"), 10, 1, 600)?);
            add(
                &mut args,
                "sl",
                number("sl", get("sl"), 0.0f64, 0.0, 100000.0)?,
            );
        } else {
            args.push("-dd".into());
        }
        if httping || download {
            let raw = get("url").unwrap_or("https://cf.xiu2.xyz/url");
            let invalid = "CFST 测速地址必须为有效的 HTTP / HTTPS URL";
            let url = Url::parse(raw).map_err(|_| invalid)?;
            if !matches!(url.scheme(), "http" | "https")
                || !url.has_host()
                || !url.username().is_empty()
                || url.password().is_some()
                || raw.chars().any(char::is_whitespace)
            {
                return Err(invalid.into());
            }
            add(&mut args, "url", url);
        }
        Ok(Self {
            threads,
            args,
            download,
        })
    }

    fn snapshot(&self) -> HashMap<String, String> {
        let mut settings = HashMap::from([
            ("mode".into(), "tcp".into()),
            ("n".into(), self.threads.to_string()),
            (
                "download".into(),
                if self.download { "yes" } else { "no" }.into(),
            ),
        ]);
        let mut args = self.args[2..].iter(); // -p 0 only changes console output.
        while let Some(flag) = args.next() {
            match flag.as_str() {
                "-httping" => {
                    settings.insert("mode".into(), "http".into());
                }
                "-dd" => (),
                _ => {
                    settings.insert(flag[1..].to_string(), args.next().unwrap().clone());
                }
            }
        }
        settings
    }
}

fn add(args: &mut Vec<String>, key: &str, value: impl Display) {
    args.extend([format!("-{key}"), value.to_string()]);
}

fn number<T: FromStr + PartialOrd + Display>(
    key: &str,
    raw: Option<&str>,
    default: T,
    min: T,
    max: T,
) -> Result<T> {
    let value = match raw {
        Some(s) => s.parse().map_err(|_| format!("CFST 参数 -{key} 无效"))?,
        None => default,
    };
    if !(min <= value && value <= max) {
        return Err(format!("CFST 参数 -{key} 必须在 {min}–{max} 之间").into());
    }
    Ok(value)
}

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux::{route_warning, unresolved_route_warning};
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows::{route_warning, unresolved_route_warning};

#[cfg(unix)]
fn tunnel_interface(interface: &str) -> bool {
    ["utun", "tun", "tap", "ppp", "ipsec"]
        .iter()
        .any(|prefix| interface.starts_with(prefix))
}

#[cfg(unix)]
fn network_output(program: &str, args: &[&str], control: &Control) -> Result<Option<String>> {
    let output = Running::start(command(program).args(args).stdout(Stdio::piped()), control)
        .ok()
        .and_then(|child| {
            child
                .capture(1024 * 1024, control, Duration::from_secs(2))
                .ok()
        })
        .filter(|(status, _)| status.success())
        .and_then(|(_, bytes)| String::from_utf8(bytes).ok());
    control.check()?;
    Ok(output)
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn system_proxy_enabled(output: &str) -> bool {
    output
        .lines()
        .filter_map(|line| line.split_once(':'))
        .any(|(key, value)| {
            matches!(
                key.trim(),
                "HTTPEnable"
                    | "HTTPSEnable"
                    | "SOCKSEnable"
                    | "ProxyAutoConfigEnable"
                    | "ProxyAutoDiscoveryEnable"
            ) && value.trim() == "1"
        })
}

fn proxy_warning(control: &Control) -> Result<Option<String>> {
    control.check()?;
    if [
        "http_proxy",
        "https_proxy",
        "all_proxy",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
    ]
    .iter()
    .any(|key| std::env::var_os(key).is_some_and(|value| !value.is_empty()))
    {
        return Ok(Some(
            "检测到代理环境变量，订阅或测速流量可能经过代理。".into(),
        ));
    }
    #[cfg(target_os = "macos")]
    let warning = match network_output("/usr/sbin/scutil", &["--proxy"], control)? {
        Some(output) if system_proxy_enabled(&output) => {
            Some("macOS 已启用系统代理，订阅或测速流量可能经过代理。".into())
        }
        Some(_) => None,
        None => Some("无法确认 macOS 系统代理状态。".into()),
    };
    #[cfg(target_os = "linux")]
    let warning = None;
    #[cfg(windows)]
    let warning = windows::system_proxy_warning();
    Ok(warning)
}

#[cfg(any(target_os = "macos", all(test, unix)))]
fn subscription_tunnel(routes: &str) -> Option<&str> {
    routes.lines().find_map(|line| {
        let mut columns = line.split_ascii_whitespace();
        let destination = columns.next()?;
        let _gateway = columns.next()?;
        let flags = columns.next()?;
        let interface = columns.next()?;
        // macOS creates scoped IPv6 defaults and link-local/multicast routes on idle utun devices.
        let local = destination == "default" && flags.contains('I')
            || destination.starts_with("fe80:")
            || destination.starts_with("ff")
            || destination.starts_with("169.254")
            || destination
                .split('.')
                .next()
                .and_then(|first| first.parse::<u8>().ok())
                .is_some_and(|first| first >= 224);
        (!local && flags.contains('U') && tunnel_interface(interface)).then_some(interface)
    })
}

#[cfg(target_os = "macos")]
fn unresolved_route_warning(control: &Control) -> Result<Option<String>> {
    Ok(
        match network_output("/usr/sbin/netstat", &["-rn"], control)? {
            Some(routes) => subscription_tunnel(&routes).map(|interface| {
                format!("系统存在经过 {interface} 的 TUN/VPN 路由，待解析的入口可能经过隧道。")
            }),
            None => Some("无法确认待解析的入口是否会经过 TUN/VPN。".into()),
        },
    )
}

#[cfg(target_os = "macos")]
fn route_warning(ips: &BTreeSet<IpAddr>, control: &Control) -> Result<Option<String>> {
    let mut incomplete = false;
    for ip in ips {
        control.check()?;
        let family = if ip.is_ipv4() { "-inet" } else { "-inet6" };
        let lookup = Running::start(
            command("/sbin/route")
                .args(["-n", "get", family, &ip.to_string()])
                .stdout(Stdio::piped()),
            control,
        );
        match lookup {
            Ok(mut child) => match child.output(control, Duration::from_secs(1)) {
                Ok((status, output)) if status.success() => {
                    if let Some(interface) = output
                        .lines()
                        .find_map(|line| line.trim_start().strip_prefix("interface:"))
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        if tunnel_interface(interface) {
                            return Ok(Some(format!(
                                "测速前提示：{ip} 的系统路由经过隧道接口 {interface}（TUN/VPN）。结果不一定代表直连；若要测直连，请关闭 TUN/VPN 或排除候选 IP 后重试。"
                            )));
                        }
                    } else {
                        incomplete = true;
                    }
                }
                Ok(_) => incomplete = true,
                Err(_) => {
                    incomplete = true;
                    break;
                }
            },
            Err(_) => {
                incomplete = true;
                break;
            }
        }
    }
    control.check()?;
    Ok(incomplete
        .then(|| "测速前提示：部分候选 IP 的系统路由无法确认，测速结果不一定代表直连。".into()))
}

const CFST_HEADER: &str = "IP 地址,已发送,已接收,丢包率,平均延迟,下载速度(MB/s),地区码";

pub fn parse_cfst(input: &str, port: u16, download: bool) -> Result<Vec<Row>> {
    let mut lines = input.trim_start_matches('\u{feff}').lines();
    if lines.next() != Some(CFST_HEADER) {
        return Err("无法识别 CFST 的 CSV 表头".into());
    }
    // shortcut: CFST 2.3.5 emits only addresses, numbers and region codes; use a CSV parser if quoted fields are introduced.
    lines
        .filter(|line| !line.is_empty())
        .map(|line| parse_cfst_row(&line.split(',').collect::<Vec<_>>(), port, download))
        .collect()
}

fn parse_cfst_row(fields: &[&str], port: u16, download: bool) -> Result<Row> {
    let [ip, sent, received, loss, delay, speed, colo] = fields else {
        return Err("CFST CSV 行格式不正确".into());
    };
    let sent = sent.parse()?;
    let received = received.parse()?;
    if sent == 0 || received > sent {
        return Err("CFST CSV 测速次数不正确".into());
    }
    Ok(Row {
        endpoint: SocketAddr::new(ip.parse()?, port),
        notes: Vec::new(),
        sent,
        received,
        loss: number("丢包率", Some(loss), 0.0f64, 0.0, 1.0)?,
        latency: Some(finite(delay)?),
        latency_min: None,
        latency_max: None,
        speed: if download { Some(finite(speed)?) } else { None },
        colo: (!colo.is_empty() && *colo != "N/A").then(|| colo.to_string()),
    })
}

pub fn finite(raw: &str) -> Result<f64> {
    let value: f64 = raw.parse()?;
    if !value.is_finite() || value < 0.0 {
        return Err("测速结果含无效数值".into());
    }
    Ok(value)
}

pub fn sort_cfst(rows: &mut [Row], download: bool) {
    rows.sort_by(|a, b| {
        let by_speed = if download {
            b.speed.partial_cmp(&a.speed).unwrap()
        } else {
            std::cmp::Ordering::Equal
        };
        by_speed
            .then_with(|| a.latency.partial_cmp(&b.latency).unwrap())
            .then_with(|| {
                a.endpoint
                    .ip()
                    .to_string()
                    .cmp(&b.endpoint.ip().to_string())
            })
            .then_with(|| a.endpoint.port().cmp(&b.endpoint.port()))
    });
}

fn scan(
    cfst: &Path,
    work: &Path,
    path: &Path,
    options: &Options,
    port: u16,
    ips: impl ExactSizeIterator<Item = IpAddr>,
    control: &Control,
) -> Result<()> {
    // The engine silently falls back to 443 for out-of-range ports.
    if !(1..u16::MAX).contains(&port) {
        return Err(format!("CFST 不支持测速端口 {port}").into());
    }
    let threads = options.threads.min(ips.len());
    let source = work.join("ips.txt");
    let text = ips.map(|ip| format!("{ip}\n")).collect::<String>();
    fs::write(&source, text)?;
    let status = Running::start(
        command(cfst)
            .current_dir(work)
            .args(["-f"])
            .arg(source)
            .args(["-n", &threads.to_string(), "-tp", &port.to_string(), "-o"])
            .arg(path)
            .args(&options.args),
        control,
    )
    .map_err(|e| format!("无法启动 CFST：{e}"))?
    .wait(control, None)?;
    if !status.success() {
        return Err(format!("CFST 测速失败（{status}）").into());
    }
    if !path.try_exists()? {
        // CFST exits successfully without a file when there are no qualifying IPs.
        fs::write(path, format!("{CFST_HEADER}\n"))?;
    }
    Ok(())
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RowEvent {
    Accepted,
    Progress { message: String },
    RouteWarning { message: String },
}

fn retest_xray_one<E: Clone + Into<Endpoint> + Display + Send + Sync>(
    endpoint: E,
    link: &str,
    options: &xray::Options,
    engine: &Path,
    work: &Path,
    control: &Control,
    progress: impl Fn(RowEvent) + Sync,
) -> Result<Row<E>> {
    let node = xray::Node::parse(link).ok_or("VLESS 节点无效或不受支持（仅 VLESS + WS + TLS）")?;
    xray::retest(
        engine,
        work,
        &[(&node, &[endpoint])],
        options,
        control,
        |message| progress(RowEvent::Progress { message }),
        |_, _| Ok(()),
    )?
    .into_iter()
    .flatten()
    .next()
    .ok_or_else(|| "Xray 未返回复测结果".into())
}

fn active_node_lines(text: &str) -> impl Iterator<Item = (usize, &str)> {
    text.lines()
        .enumerate()
        .map(|(index, line)| (index, line.trim()))
        .filter(|(_, line)| !line.is_empty() && !line.starts_with('#'))
}

fn parse_node_entries(text: &str) -> Result<Vec<(String, xray::Node)>> {
    let parsed = active_node_lines(text)
        .map(|(index, link)| {
            xray::Node::parse(link)
                .map(|node| (link.to_owned(), node))
                .ok_or_else(|| {
                    format!(
                        "VLESS 第 {} 行无效或不受支持（仅 VLESS + WS + TLS）",
                        index + 1
                    )
                })
        })
        .collect::<std::result::Result<Vec<_>, _>>()?;
    let mut seen = BTreeSet::new();
    Ok(parsed
        .into_iter()
        .filter(|(_, node)| seen.insert(node.fingerprint()))
        .collect())
}

fn parse_nodes(text: &str, engine: &Path) -> Result<Vec<xray::Node>> {
    let nodes: Vec<_> = parse_node_entries(text)?
        .into_iter()
        .map(|(_, node)| node)
        .collect();
    if nodes.is_empty() {
        return Err("请填写有效的 VLESS 节点".into());
    }
    if !engine.is_file() {
        return Err("缺少 Xray，无法测速".into());
    }
    Ok(nodes)
}

fn confirm_network(
    ips: &BTreeSet<IpAddr>,
    has_unresolved_targets: bool,
    control: &Control,
    emit: &impl Fn(Event),
) -> Result<()> {
    control.check()?;
    if ips.is_empty() && !has_unresolved_targets {
        return Ok(());
    }
    emit(stage(Stage::CheckingNetwork));
    let route = if has_unresolved_targets && let Some(warning) = unresolved_route_warning(control)?
    {
        Some(warning)
    } else {
        route_warning(ips, control)?
    };
    let warnings = route.into_iter().chain(proxy_warning(control)?);
    let message = warnings
        .map(|warning| {
            warning
                .strip_prefix("测速前提示：")
                .unwrap_or(&warning)
                .to_string()
        })
        .collect::<Vec<_>>()
        .join(" ");
    if !message.is_empty() {
        control.confirm(|| emit(Event::RouteWarning { message }))?;
    }
    Ok(())
}

#[derive(Debug, Serialize)]
pub struct Report {
    pub id: String,
    pub groups: Vec<Group>,
}

pub fn run(
    request: Request,
    cfst: impl FnOnce() -> PathBuf,
    root: &Path,
    control: &Control,
    emit: impl Fn(Event) + Sync,
) -> Result<Report> {
    enum CandidateRound {
        Preview(candidates::CfstEndpoints),
        Live(candidates::PreparedCfst),
    }

    request.input.validate()?;
    let options = Options::parse(&request.settings)?;
    let default_port = request.input.ports.group_port();
    let input = if let Some(ips) = request.preview {
        let addresses = ips.keys().map(SocketAddr::ip).collect();
        confirm_network(&addresses, false, control, &emit)?;
        CandidateRound::Preview(ips)
    } else {
        let input = candidates::parse(&request.input.ips)?
            .prepare(request.input.ports, request.input.candidate_limit);
        confirm_network(&input.ips(), input.has_subscriptions(), control, &emit)?;
        CandidateRound::Live(input)
    };
    control.check()?;
    let _lock = history::lock(root)?;
    let id = history::new_id();
    emit(stage(Stage::PreparingTask));
    control.check()?;
    let cfst = cfst();
    let ips = match input {
        CandidateRound::Preview(ips) => ips,
        CandidateRound::Live(input) => input.resolve(|line, url| {
            control.check()?;
            emit(Event::Subscription { line });
            candidates::fetch(url, control)
        })?,
    };
    let mut grouped = BTreeMap::<u16, Vec<CandidateItem>>::new();
    for (endpoint, notes) in ips {
        grouped
            .entry(endpoint.port())
            .or_default()
            .push(CandidateItem {
                endpoint,
                notes: notes.into_iter().collect(),
            });
    }
    let scans = grouped
        .into_iter()
        .map(|(port, items)| Scan {
            default_port,
            port,
            items,
            batches: Vec::new(),
        })
        .collect();
    let mut record = Record::new_cfst(options.snapshot(), scans);
    let groups = Runner {
        root,
        xray: None,
        control,
        emit,
    }
    .execute(&id, &mut record, Some(&cfst), HashMap::new())?;
    Ok(Report { id, groups })
}

fn index_nodes(nodes: impl IntoIterator<Item = xray::Node>) -> HashMap<String, xray::Node> {
    nodes
        .into_iter()
        .map(|node| (node.fingerprint(), node))
        .collect()
}

fn local_nodes(text: &str) -> HashMap<String, xray::Node> {
    index_nodes(active_node_lines(text).filter_map(|(_, link)| xray::Node::parse(link)))
}

fn history_node<'a>(
    nodes: &'a HashMap<String, xray::Node>,
    reference: &NodeRef,
    idx: usize,
) -> Result<&'a xray::Node> {
    nodes.get(&reference.fingerprint).ok_or_else(|| {
        format!(
            "历史节点 #{} 已缺失或配置已变更，请在输入源中恢复原 VLESS 节点后重试",
            idx + 1
        )
        .into()
    })
}

pub fn run_xray(
    targets: &str,
    node_text: &str,
    settings: &HashMap<String, String>,
    engine: &Path,
    root: &Path,
    control: &Control,
    emit: impl Fn(Event) + Sync,
) -> Result<Report> {
    let input = candidates::parse_xray_targets(targets)?;
    let nodes = parse_nodes(node_text, engine)?;
    let xray_options = xray::Options::parse(settings)?;
    confirm_network(&input.ips(), input.has_unresolved(), control, &emit)?;
    let hosts = input.resolve(|line, url| {
        control.check()?;
        emit(Event::Subscription { line });
        candidates::fetch(url, control)
    })?;
    if hosts.len() > MAX_XRAY_TESTS / nodes.len() {
        return Err(xray_combination_limit().into());
    }
    let mut note_budget = MAX_XRAY_NOTE_BYTES;
    reserve_xray_notes(&mut note_budget, hosts.values().flatten(), nodes.len())?;
    let mut config_budget = xray::MAX_BATCH_CONFIG_BYTES;
    for node in &nodes {
        node.reserve_batch_config(hosts.len(), &mut config_budget)?;
    }
    let node_refs = nodes
        .iter()
        .map(|node| NodeRef {
            default_port: node.port,
            fingerprint: node.fingerprint(),
            name: node.name.clone(),
        })
        .collect();
    let retests = nodes
        .iter()
        .map(|node| {
            let mut merged = BTreeMap::<Endpoint, BTreeSet<String>>::new();
            for ((host, port), notes) in &hosts {
                let endpoint = match host {
                    TargetHost::Ip(ip) => {
                        Endpoint::Ip(SocketAddr::new(*ip, port.unwrap_or(node.port)))
                    }
                    TargetHost::Domain(domain) => Endpoint::Domain {
                        host: domain.clone(),
                        port: port.unwrap_or(node.port),
                    },
                };
                merged
                    .entry(endpoint)
                    .or_default()
                    .extend(notes.iter().cloned());
            }
            merged
                .into_iter()
                .map(|(endpoint, notes)| Retest {
                    endpoint,
                    row: None,
                    notes: notes.into_iter().collect(),
                    rerun: false,
                })
                .collect()
        })
        .collect();
    let mut record = Record::new_xray(xray_options.snapshot(), node_refs, retests);
    let _lock = history::lock(root)?;
    let id = history::new_id();
    let groups = Runner {
        root,
        xray: Some(engine),
        control,
        emit,
    }
    .execute(&id, &mut record, None, index_nodes(nodes))?;
    Ok(Report { id, groups })
}

#[allow(clippy::too_many_arguments)]
pub fn rerun_xray(
    id: &str,
    endpoints: &BTreeSet<Endpoint>,
    node_text: &str,
    settings: &HashMap<String, String>,
    engine: &Path,
    root: &Path,
    control: &Control,
    emit: impl Fn(Event) + Sync,
) -> Result<Report> {
    if endpoints.is_empty() {
        return Err("请勾选要重测的入口".into());
    }
    let _lock = history::lock(root)?;
    control.check()?;
    let mut record = history::load(root, id).map_err(|_| "原测速历史已删除或无法读取")?;
    if record.kind != Kind::Xray || record.status != Status::Completed {
        return Err("只能重测已完成的 Xray 记录".into());
    }
    let known: BTreeSet<_> = record
        .retests
        .iter()
        .flatten()
        .map(|test| &test.endpoint)
        .collect();
    if !endpoints.iter().all(|endpoint| known.contains(endpoint)) {
        return Err("勾选的入口不在本轮 Xray 结果中".into());
    }
    let nodes = parse_nodes(node_text, engine)?;
    let xray_options = xray::Options::parse(settings)?;

    prepare_xray_rerun(&mut record, endpoints, &nodes)?;

    record.settings = xray_options.snapshot();
    confirm_pending_routes(&record, control, &emit)?;
    let groups = Runner {
        root,
        xray: Some(engine),
        control,
        emit,
    }
    .execute(id, &mut record, None, index_nodes(nodes))?;
    Ok(Report {
        id: id.into(),
        groups,
    })
}

fn prepare_xray_rerun(
    record: &mut Record,
    endpoints: &BTreeSet<Endpoint>,
    nodes: &[xray::Node],
) -> Result<()> {
    let node_indices: HashMap<_, _> = record
        .nodes
        .iter()
        .enumerate()
        .map(|(idx, node)| (node.fingerprint.as_str(), idx))
        .collect();
    let mut combinations = MAX_XRAY_TESTS
        .checked_sub(record.retests.iter().map(Vec::len).sum::<usize>())
        .ok_or_else(xray_combination_limit)?;
    let mut note_budget = MAX_XRAY_NOTE_BYTES;
    let mut config_budget = xray::MAX_BATCH_CONFIG_BYTES;
    let mut notes_by_endpoint = HashMap::new();
    for test in record.retests.iter().flatten() {
        reserve_xray_notes(&mut note_budget, &test.notes, 1)?;
        if !test.notes.is_empty() && endpoints.contains(&test.endpoint) {
            notes_by_endpoint
                .entry(&test.endpoint)
                .or_insert(&test.notes);
        }
    }

    let mut updates = Vec::new();
    for node in nodes {
        let fingerprint = node.fingerprint();
        let index = node_indices.get(fingerprint.as_str()).copied();
        let existing: BTreeSet<_> = index
            .into_iter()
            .flat_map(|idx| &record.retests[idx])
            .map(|test| &test.endpoint)
            .filter(|endpoint| endpoints.contains(*endpoint))
            .collect();
        combinations = combinations
            .checked_sub(endpoints.len() - existing.len())
            .ok_or_else(xray_combination_limit)?;
        // Only the selected endpoints will be in the new engine batch.
        node.reserve_batch_config(endpoints.len(), &mut config_budget)?;
        let missing: Vec<_> = endpoints
            .iter()
            .filter(|endpoint| !existing.contains(*endpoint))
            .map(|endpoint| {
                let notes = notes_by_endpoint
                    .get(endpoint)
                    .map_or(&[][..], |notes| notes.as_slice());
                reserve_xray_notes(&mut note_budget, notes, 1)?;
                Ok((endpoint, notes))
            })
            .collect::<Result<_>>()?;
        updates.push((node, index, fingerprint, missing));
    }

    // Materialize added tests only after the complete budget check, before mutating history.
    let updates: Vec<_> = updates
        .into_iter()
        .map(|(node, index, fingerprint, missing)| {
            let added = missing
                .into_iter()
                .map(|(endpoint, notes)| Retest {
                    endpoint: endpoint.clone(),
                    row: None,
                    notes: notes.to_vec(),
                    rerun: false,
                })
                .collect::<Vec<_>>();
            (node, index, fingerprint, added)
        })
        .collect();
    for (node, index, fingerprint, added) in updates {
        if let Some(idx) = index {
            if node.name.is_some() {
                record.nodes[idx].name.clone_from(&node.name);
            }
            for test in &mut record.retests[idx] {
                if endpoints.contains(&test.endpoint) {
                    test.rerun = true;
                }
            }
            record.retests[idx].extend(added);
        } else {
            record.nodes.push(NodeRef {
                default_port: node.port,
                fingerprint,
                name: node.name.clone(),
            });
            record.retests.push(added);
        }
    }
    Ok(())
}

pub fn resume(
    id: &str,
    node_text: &str,
    engines: (&Path, &Path),
    root: &Path,
    control: &Control,
    emit: impl Fn(Event) + Sync,
) -> Result<Vec<Group>> {
    let _lock = history::lock(root)?;
    let mut record = history::load(root, id)?;
    if !matches!(
        record.status,
        Status::Running | Status::Paused | Status::Interrupted | Status::Failed
    ) {
        return Err("只有未完成的测速才能继续".into());
    }
    confirm_pending_routes(&record, control, &emit)?;
    match record.kind {
        Kind::Cfst => Runner {
            root,
            xray: None,
            control,
            emit,
        }
        .execute(id, &mut record, Some(engines.0), HashMap::new()),
        Kind::Xray => Runner {
            root,
            xray: Some(engines.1),
            control,
            emit,
        }
        .execute(id, &mut record, None, local_nodes(node_text)),
    }
}

#[derive(Serialize)]
pub struct CfstRowReport {
    pub groups: Option<Vec<Group>>,
}

pub fn retest_cfst_history(
    root: &Path,
    id: &str,
    endpoint: SocketAddr,
    download: bool,
    cfst: &Path,
    control: &Control,
    progress: impl Fn(RowEvent) + Sync,
) -> Result<CfstRowReport> {
    let _lock = history::lock(root)?;
    let mut record = history::load(root, id)?;
    if record.kind != Kind::Cfst || record.status != Status::Completed {
        return Err("只能重测已完成的 CFST 历史结果".into());
    }
    let saved = record
        .scans
        .iter_mut()
        .flat_map(|scan| &mut scan.batches)
        .filter_map(|batch| batch.rows.as_mut())
        .flatten()
        .find(|row| row.endpoint == endpoint)
        .ok_or("测速历史缺少该入口")?;
    let mut settings = record.settings.clone();
    settings.insert(
        "download".into(),
        if download { "yes" } else { "no" }.into(),
    );
    let options = Options::parse(&settings)?;
    confirm_network(&BTreeSet::from([endpoint.ip()]), false, control, &|event| {
        if let Event::RouteWarning { message } = event {
            progress(RowEvent::RouteWarning { message });
        }
    })?;
    progress(RowEvent::Progress {
        message: if download {
            "正在重测下载…"
        } else {
            "正在重测延迟…"
        }
        .into(),
    });
    let work = PrivateDir::new(std::env::temp_dir().join(format!("cftool-{}", Uuid::new_v4())))?;
    let path = work.path().join("cfst.csv");
    scan(
        cfst,
        work.path(),
        &path,
        &options,
        endpoint.port(),
        std::iter::once(endpoint.ip()),
        control,
    )?;
    let mut rows = parse_cfst(
        &fs::read_to_string(path)?,
        endpoint.port(),
        options.download,
    )?;
    control.check()?;
    let row = match rows.as_mut_slice() {
        [] => return Ok(CfstRowReport { groups: None }),
        [row] if row.endpoint == endpoint => row,
        _ => return Err("CFST 返回未知或重复的入口".into()),
    };
    if download {
        let Some(speed) = row.speed.filter(|&speed| speed > 0.0) else {
            return Ok(CfstRowReport { groups: None });
        };
        saved.speed = Some(speed);
    } else {
        row.speed = saved.speed;
        if row.colo.is_none() {
            row.colo.clone_from(&saved.colo);
        }
        row.notes.clone_from(&saved.notes);
        *saved = row.clone();
    }
    history::save(root, id, &record, Some((control, true)))?;
    Ok(CfstRowReport {
        groups: Some(record.groups()),
    })
}

pub struct HistoryXrayRetest<'a> {
    pub id: &'a str,
    pub endpoint: Endpoint,
    pub node: usize,
    pub nodes: &'a str,
    pub settings: &'a HashMap<String, String>,
}

pub fn retest_xray_history(
    root: &Path,
    request: HistoryXrayRetest<'_>,
    engine: &Path,
    control: &Control,
    progress: impl Fn(RowEvent) + Sync,
) -> Result<Row<Endpoint>> {
    let _lock = history::lock_xray_row(root)?;
    let record = history::load(root, request.id)?;
    if record.kind != Kind::Xray || record.status != Status::Completed {
        return Err("只能重测已完成的 Xray 历史结果".into());
    }
    let node_index = request
        .node
        .checked_sub(1)
        .filter(|&idx| idx < record.nodes.len())
        .ok_or("历史记录缺少节点")?;
    let reference = &record.nodes[node_index];
    let test_idx = record.retests[node_index]
        .iter()
        .position(|test| test.endpoint == request.endpoint)
        .ok_or("测速历史缺少该入口")?;
    let link = active_node_lines(request.nodes)
        .map(|(_, line)| line)
        .find(|link| {
            xray::Node::parse(link)
                .is_some_and(|parsed| parsed.fingerprint() == reference.fingerprint)
        })
        .ok_or_else(|| {
            format!(
                "历史节点 #{} 已缺失或配置已变更，请在输入源中恢复原 VLESS 节点后重试",
                node_index + 1
            )
        })?;
    if !engine.is_file() {
        return Err("缺少 Xray，无法复测".into());
    }
    let options = if request.settings.is_empty() {
        xray::Options::parse(&record.settings)?
    } else {
        xray::Options::parse(request.settings)?
    };
    let (ips, has_unresolved) = match &request.endpoint {
        Endpoint::Ip(addr) => (BTreeSet::from([addr.ip()]), false),
        Endpoint::Domain { .. } => (BTreeSet::new(), true),
    };
    confirm_network(&ips, has_unresolved, control, &|event| {
        if let Event::RouteWarning { message } = event {
            progress(RowEvent::RouteWarning { message });
        }
    })?;
    let work = PrivateDir::new(std::env::temp_dir().join(format!("cftool-{}", Uuid::new_v4())))?;
    let mut row = retest_xray_one(
        request.endpoint.clone(),
        link,
        &options,
        engine,
        work.path(),
        control,
        progress,
    )?;
    let _write = history::lock_xray_write(root, control)?;
    // The test plan is locked, but other rows may have committed since this row started.
    let mut record = history::load(root, request.id)?;
    let test = &mut record.retests[node_index][test_idx];
    row.notes.clone_from(&test.notes);
    test.row = Some(row.clone());
    test.rerun = false;
    history::save(root, request.id, &record, Some((control, true)))?;
    Ok(row)
}

fn confirm_pending_routes(record: &Record, control: &Control, emit: &impl Fn(Event)) -> Result<()> {
    let mut has_domains = false;
    let mut ips: BTreeSet<_> = record
        .scans
        .iter()
        .flat_map(|scan| &scan.items[scan.done_end()..])
        .map(|item| item.endpoint.ip())
        .collect();
    for test in record
        .retests
        .iter()
        .flatten()
        .filter(|test| test.pending())
    {
        match test.endpoint {
            Endpoint::Ip(endpoint) => {
                ips.insert(endpoint.ip());
            }
            Endpoint::Domain { .. } => has_domains = true,
        }
    }
    confirm_network(&ips, has_domains, control, emit)
}

struct Runner<'a, E> {
    root: &'a Path,
    xray: Option<&'a Path>,
    control: &'a Control,
    emit: E,
}

impl<E: Fn(Event) + Sync> Runner<'_, E> {
    fn execute(
        &self,
        id: &str,
        record: &mut Record,
        cfst: Option<&Path>,
        nodes: HashMap<String, xray::Node>,
    ) -> Result<Vec<Group>> {
        self.control.check()?;
        record.status = Status::Running;
        history::save(self.root, id, record, Some((self.control, false)))?;
        let result = self.run_tasks(id, record, cfst, &nodes).and_then(|()| {
            (self.emit)(stage(Stage::SavingResults));
            record.status = Status::Completed;
            history::save(self.root, id, record, Some((self.control, true)))?;
            (self.emit)(stage(Stage::Completed));
            Ok(record.groups())
        });
        if result.is_err() {
            let stopped = self.control.cancelled();
            let mut checkpoint = history::load(self.root, id).map_err(history::WriteError)?;
            checkpoint.status = if stopped {
                Status::Paused
            } else {
                Status::Failed
            };
            history::save(self.root, id, &checkpoint, None).map_err(history::WriteError)?;
            (self.emit)(stage(if stopped {
                Stage::Paused
            } else {
                Stage::Failed
            }));
        }
        result
    }

    fn run_tasks(
        &self,
        id: &str,
        record: &mut Record,
        cfst: Option<&Path>,
        nodes: &HashMap<String, xray::Node>,
    ) -> Result<()> {
        match record.kind {
            Kind::Cfst => self.run_cfst_tasks(id, record, cfst),
            Kind::Xray => self.run_xray_tasks(id, record, nodes),
        }
    }

    fn run_cfst_tasks(&self, id: &str, record: &mut Record, cfst: Option<&Path>) -> Result<()> {
        let emit = &self.emit;
        let options = Options::parse(&record.settings)?;
        let mut done: usize = record.scans.iter().map(Scan::done_end).sum();
        let total = record.scans.iter().map(|scan| scan.items.len()).sum();
        emit(Event::Stage {
            stage: Stage::Cfst,
            progress: Some([done, total]),
        });
        emit(Event::Candidates {
            history_id: id.into(),
            groups: record.candidates(),
        });
        for scan in &record.scans {
            let scan_done = scan.done_end();
            if scan_done > 0 {
                emit(Event::CfstBatchDone {
                    default_port: scan.default_port,
                    endpoints: scan.items[..scan_done]
                        .iter()
                        .map(|item| item.endpoint)
                        .collect(),
                    rows: scan
                        .batches
                        .iter()
                        .filter_map(|batch| batch.rows.as_ref())
                        .flatten()
                        .cloned()
                        .collect(),
                });
            }
        }

        self.control.check()?;
        let work =
            PrivateDir::new(std::env::temp_dir().join(format!("cftool-{}", Uuid::new_v4())))?;
        for index in 0..record.scans.len() {
            self.control.check()?;
            let scan = &mut record.scans[index];
            let start = scan.done_end();
            let end = scan.items.len();
            if start == end {
                continue;
            }
            let Some(cfst) = cfst else {
                return Err("原 CFST 批次尚未完成".into());
            };
            let (default_port, port) = (scan.default_port, scan.port);
            if let Some(batch) = scan.batches.last_mut().filter(|batch| batch.rows.is_none()) {
                batch.end = end;
            } else {
                scan.batches.push(Batch { end, rows: None });
            }
            history::save(self.root, id, record, None)?;

            let items = &record.scans[index].items[start..end];
            let endpoints: Vec<_> = items.iter().map(|item| item.endpoint).collect();
            emit(Event::CfstBatchStart {
                default_port,
                endpoints: endpoints.clone(),
            });
            let path = work.path().join("cfst.csv");
            if path.try_exists()? {
                fs::remove_file(&path)?;
            }
            self::scan(
                cfst,
                work.path(),
                &path,
                &options,
                port,
                endpoints.iter().map(SocketAddr::ip),
                self.control,
            )?;
            let mut rows = parse_cfst(&fs::read_to_string(&path)?, port, options.download)?;
            let mut expected: BTreeMap<_, _> = items
                .iter()
                .map(|item| (item.endpoint, &item.notes))
                .collect();
            for row in &mut rows {
                row.notes = expected
                    .remove(&row.endpoint)
                    .ok_or("CFST 返回未知或重复的入口")?
                    .clone();
            }
            record.scans[index].batches.last_mut().unwrap().rows = Some(rows.clone());
            history::save(self.root, id, record, Some((self.control, false)))?;
            emit(Event::CfstBatchDone {
                default_port,
                endpoints,
                rows,
            });
            done += end - start;
            emit(Event::Stage {
                stage: Stage::Cfst,
                progress: Some([done, total]),
            });
        }
        Ok(())
    }

    fn run_xray_tasks(
        &self,
        id: &str,
        record: &mut Record,
        nodes: &HashMap<String, xray::Node>,
    ) -> Result<()> {
        let emit = &self.emit;
        let options = xray::Options::parse(&record.settings)?;
        emit(stage(Stage::PreparingXray));
        emit(Event::Candidates {
            history_id: id.into(),
            groups: record.candidates(),
        });
        let tests = &record.retests;
        emit(Event::XrayTargets {
            targets: tests
                .iter()
                .enumerate()
                .map(|(idx, tests)| XrayNodeTargets {
                    node: idx + 1,
                    endpoints: tests.iter().map(|test| test.endpoint.clone()).collect(),
                })
                .collect(),
            rounds: options.rounds,
        });
        let mut remaining = Vec::new();
        for (idx, tests) in tests.iter().enumerate() {
            let mut endpoints = Vec::new();
            for test in tests {
                if test.pending() {
                    endpoints.push(test.endpoint.clone());
                } else if let Some(row) = &test.row {
                    let mut row = row.clone();
                    row.notes.clone_from(&test.notes);
                    emit(Event::XrayUpdate { node: idx + 1, row });
                }
            }
            if !endpoints.is_empty() {
                remaining.push((
                    idx,
                    history_node(nodes, &record.nodes[idx], idx)?,
                    endpoints,
                ));
            }
        }
        if remaining.is_empty() {
            return Ok(());
        }
        let xray = self
            .xray
            .filter(|engine| engine.is_file())
            .ok_or("缺少 Xray，无法测速")?;
        let targets: Vec<_> = remaining
            .iter()
            .map(|(_, node, endpoints)| (*node, endpoints.as_slice()))
            .collect();
        let total: usize = tests.iter().map(Vec::len).sum();
        let done = total
            - remaining
                .iter()
                .map(|(_, _, targets)| targets.len())
                .sum::<usize>();
        emit(Event::Stage {
            stage: Stage::Xray,
            progress: Some([done, total]),
        });
        let work =
            PrivateDir::new(std::env::temp_dir().join(format!("cftool-{}", Uuid::new_v4())))?;
        let saved = Mutex::new((record, done));
        let rounds = options.rounds;
        xray::retest(
            xray,
            work.path(),
            &targets,
            &options,
            self.control,
            |_| (),
            |index, mut row| {
                let idx = remaining[index].0;
                if row.sent >= rounds {
                    let (record, done) = &mut *saved.lock().unwrap();
                    let test = record.retests[idx]
                        .iter_mut()
                        .find(|test| test.endpoint == row.endpoint)
                        .ok_or("Xray 返回未知的入口")?;
                    row.notes.clone_from(&test.notes);
                    test.row = Some(row.clone());
                    test.rerun = false;
                    history::save(self.root, id, record, None)?;
                    *done += 1;
                    emit(Event::Stage {
                        stage: Stage::Xray,
                        progress: Some([*done, total]),
                    });
                } else {
                    let (record, _) = &*saved.lock().unwrap();
                    if let Some(test) = record.retests[idx]
                        .iter()
                        .find(|test| test.endpoint == row.endpoint)
                    {
                        row.notes.clone_from(&test.notes);
                    }
                }
                emit(Event::XrayUpdate { node: idx + 1, row });
                Ok(())
            },
        )?;
        Ok(())
    }
}

#[allow(clippy::too_many_arguments)]
pub fn run_favorites_xray(
    entries: &[FavoriteEntry],
    endpoints: &[Endpoint],
    node_text: &str,
    settings: &HashMap<String, String>,
    engine: &Path,
    control: &Control,
    emit: impl Fn(Event) + Sync,
    on_row_done: impl Fn(Endpoint, FavoriteXray) -> Result<()> + Sync,
) -> Result<BTreeMap<Endpoint, Vec<FavoriteXray>>> {
    if endpoints.is_empty() {
        return Err("请先添加或勾选要测速的入口".into());
    }
    let nodes = parse_nodes(node_text, engine)?;
    let options = xray::Options::parse(settings)?;
    let mut seen = BTreeSet::new();
    let mut selected = Vec::new();
    for endpoint in endpoints {
        if seen.insert(endpoint) {
            if selected.len() == MAX_XRAY_TESTS / nodes.len() {
                return Err(xray_combination_limit().into());
            }
            selected.push(endpoint);
        }
    }
    let notes_by_endpoint: HashMap<_, _> = entries
        .iter()
        .filter(|entry| seen.contains(&entry.endpoint))
        .map(|entry| (&entry.endpoint, &entry.notes))
        .collect();
    let mut note_budget = MAX_XRAY_NOTE_BYTES;
    reserve_xray_notes(
        &mut note_budget,
        notes_by_endpoint.values().flat_map(|notes| notes.iter()),
        nodes.len(),
    )?;
    let mut config_budget = xray::MAX_BATCH_CONFIG_BYTES;
    for node in &nodes {
        node.reserve_batch_config(selected.len(), &mut config_budget)?;
        reserve_xray_notes(&mut note_budget, node.name.iter(), selected.len())?;
    }
    let selected: Vec<_> = selected.into_iter().cloned().collect();
    let unique_ips: BTreeSet<IpAddr> = selected.iter().filter_map(Endpoint::ip).collect();
    let has_domains = selected.iter().any(|ep| !ep.is_ip());
    confirm_network(&unique_ips, has_domains, control, &emit)?;
    control.check()?;
    emit(stage(Stage::PreparingXray));
    control.check()?;

    let selected_items: Vec<_> = selected
        .iter()
        .map(|endpoint| CandidateItem {
            endpoint: endpoint.to_string(),
            notes: notes_by_endpoint
                .get(endpoint)
                .map(|notes| (*notes).clone())
                .unwrap_or_default(),
        })
        .collect();
    let groups: Vec<_> = nodes
        .iter()
        .enumerate()
        .map(|(idx, node)| CandidateGroup {
            node: Some(idx + 1),
            node_name: node.name.clone(),
            default_port: node.port,
            items: selected_items.clone(),
        })
        .collect();

    emit(Event::Candidates {
        history_id: "favorites".into(),
        groups,
    });
    emit(Event::XrayTargets {
        targets: (0..nodes.len())
            .map(|idx| XrayNodeTargets {
                node: idx + 1,
                endpoints: selected.clone(),
            })
            .collect(),
        rounds: options.rounds,
    });

    let total = nodes.len() * selected.len();
    emit(Event::Stage {
        stage: Stage::Xray,
        progress: Some([0, total]),
    });

    let work = PrivateDir::new(std::env::temp_dir().join(format!("cftool-{}", Uuid::new_v4())))?;
    let targets: Vec<_> = nodes
        .iter()
        .map(|node| (node, selected.as_slice()))
        .collect();
    let fingerprints: Vec<String> = nodes.iter().map(xray::Node::fingerprint).collect();
    let done = Mutex::new(0usize);
    let rounds = options.rounds;

    let results = xray::retest(
        engine,
        work.path(),
        &targets,
        &options,
        control,
        |_| (),
        |node_idx, mut row| {
            if let Some(notes) = notes_by_endpoint.get(&row.endpoint) {
                row.notes.clone_from(notes);
            }
            if row.sent >= rounds {
                on_row_done(
                    row.endpoint.clone(),
                    FavoriteXray {
                        node_fingerprint: fingerprints[node_idx].clone(),
                        node_name: nodes[node_idx].name.clone(),
                        row: row.clone(),
                    },
                )?;
                let mut count = done.lock().unwrap();
                *count += 1;
                emit(Event::Stage {
                    stage: Stage::Xray,
                    progress: Some([*count, total]),
                });
            }
            emit(Event::XrayUpdate {
                node: node_idx + 1,
                row,
            });
            Ok(())
        },
    )?;

    let mut by_endpoint: BTreeMap<Endpoint, Vec<FavoriteXray>> =
        selected.iter().map(|ep| (ep.clone(), Vec::new())).collect();
    for (node_idx, rows) in results.into_iter().enumerate() {
        for mut row in rows {
            if let Some(notes) = notes_by_endpoint.get(&row.endpoint) {
                row.notes.clone_from(notes);
            }
            if let Some(list) = by_endpoint.get_mut(&row.endpoint) {
                list.push(FavoriteXray {
                    node_fingerprint: fingerprints[node_idx].clone(),
                    node_name: nodes[node_idx].name.clone(),
                    row,
                });
            }
        }
    }

    emit(stage(Stage::Completed));
    Ok(by_endpoint)
}

pub fn resolve_favorite_xray_node(
    node_text: &str,
    fingerprint: &str,
) -> Result<(String, xray::Node)> {
    let parsed = parse_node_entries(node_text)?;
    if parsed.is_empty() {
        return Err("请填写有效的 VLESS 节点".into());
    }

    parsed
        .into_iter()
        .find(|(_, node)| node.fingerprint() == fingerprint)
        .ok_or_else(|| "未找到原 VLESS 节点，请恢复节点配置或重新执行 Xray 测速".into())
}

pub fn retest_favorite_xray(
    endpoint: Endpoint,
    link: &str,
    settings: &HashMap<String, String>,
    engine: &Path,
    control: &Control,
    progress: impl Fn(RowEvent) + Sync,
) -> Result<Row<Endpoint>> {
    if !engine.is_file() {
        return Err("缺少 Xray，无法复测".into());
    }
    let options = xray::Options::parse(settings)?;
    let (ips, has_unresolved) = match &endpoint {
        Endpoint::Ip(addr) => (BTreeSet::from([addr.ip()]), false),
        Endpoint::Domain { .. } => (BTreeSet::new(), true),
    };
    confirm_network(&ips, has_unresolved, control, &|event| {
        if let Event::RouteWarning { message } = event {
            progress(RowEvent::RouteWarning { message });
        }
    })?;
    let work = PrivateDir::new(std::env::temp_dir().join(format!("cftool-{}", Uuid::new_v4())))?;
    retest_xray_one(
        endpoint,
        link,
        &options,
        engine,
        work.path(),
        control,
        progress,
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xray_rerun_preflights_only_missing_combinations_and_pending_configs() {
        let base = "vless://00000000-0000-4000-8000-000000000001@edge.example?type=ws&security=tls";
        let node =
            xray::Node::parse(&format!("{base}&path=/{}#original", "a".repeat(8192))).unwrap();
        let node_ref = NodeRef {
            default_port: node.port,
            fingerprint: node.fingerprint(),
            name: node.name.clone(),
        };
        let tests: Vec<_> = (1..MAX_XRAY_TESTS)
            .map(|port| Retest {
                endpoint: SocketAddr::from(([127, 0, 0, 1], port as u16)).into(),
                row: None,
                notes: vec!["original note".into()],
                rerun: false,
            })
            .collect();
        let chosen = tests[0].endpoint.clone();
        let selected = BTreeSet::from([chosen.clone()]);
        let another = BTreeSet::from([chosen.clone(), tests[1].endpoint.clone()]);
        let mut record = Record::new_xray(HashMap::new(), vec![node_ref], vec![tests]);
        let similar = xray::Node::parse(&format!("{base}&path=/other#similar")).unwrap();
        let nodes = [node, similar];

        assert_eq!(
            prepare_xray_rerun(&mut record, &another, &nodes)
                .unwrap_err()
                .to_string(),
            xray_combination_limit()
        );
        assert_eq!(record.nodes.len(), 1);
        assert!(!record.retests[0][0].rerun);

        record.retests[0][0].notes = vec!["a".repeat(MAX_XRAY_NOTE_BYTES / 2)];
        assert!(
            prepare_xray_rerun(&mut record, &selected, &nodes)
                .unwrap_err()
                .to_string()
                .contains("备注过长")
        );
        assert!(!record.retests[0][0].rerun);
        record.retests[0][0].notes = vec!["original note".into()];

        prepare_xray_rerun(&mut record, &selected, &nodes).unwrap();
        assert_eq!(record.nodes.len(), 2);
        assert!(record.retests[0][0].rerun);
        assert!(!record.retests[0][1].rerun);
        assert_eq!(record.retests[1][0].endpoint, chosen);
        assert_eq!(record.retests[1][0].notes, ["original note"]);
    }

    #[test]
    fn favorites_xray_preflights_combinations_notes_and_configs_before_events() {
        let base = "vless://00000000-0000-4000-8000-000000000001@edge.example?type=ws&security=tls";
        let two_nodes = format!("{base}\n{base}&path=/other");
        let endpoints: Vec<Endpoint> = (1..=MAX_XRAY_TESTS)
            .map(|port| SocketAddr::from(([127, 0, 0, 1], port as u16)).into())
            .collect();
        let favorite = FavoriteEntry {
            endpoint: endpoints[0].clone(),
            notes: vec!["a".repeat(MAX_XRAY_NOTE_BYTES / 2 + 1)],
            xray: Vec::new(),
            saved_at: 0,
        };
        let error = |entries: &[FavoriteEntry], selected: &[Endpoint], nodes: &str| {
            run_favorites_xray(
                entries,
                selected,
                nodes,
                &HashMap::new(),
                &std::env::current_exe().unwrap(),
                &Control::default(),
                |_| panic!("oversized favorites plan emitted an event"),
                |_, _| panic!("oversized favorites plan checkpointed a row"),
            )
            .unwrap_err()
            .to_string()
        };
        assert_eq!(error(&[], &endpoints, &two_nodes), xray_combination_limit());
        assert!(
            error(
                &[favorite],
                &[endpoints[0].clone(), endpoints[0].clone()],
                &two_nodes
            )
            .contains("备注过长")
        );
        let large_config = format!("{base}&path=/{}", "a".repeat(8192));
        assert!(error(&[], &endpoints, &large_config).contains("Xray 配置过大"));
    }

    #[test]
    fn row_contract_and_favorite_identity() {
        assert_eq!(
            serde_json::to_value(RowEvent::RouteWarning {
                message: "unconfirmed".into()
            })
            .unwrap(),
            serde_json::json!({"kind":"routeWarning","message":"unconfirmed"})
        );
        assert_eq!(
            serde_json::to_value(Event::Accepted).unwrap(),
            serde_json::json!({"kind":"accepted"})
        );
        let base = "vless://00000000-0000-4000-8000-000000000001@edge.example?type=ws&security=tls";
        let original = xray::Node::parse(base).unwrap().fingerprint();
        let other = base.replace("edge.example", "other.example");
        let disabled = base.replace("edge.example", "disabled.example");
        let text = format!("# {disabled}#disabled\n{other}#same\n{base}#same");
        assert_eq!(
            resolve_favorite_xray_node(&text, &original)
                .unwrap()
                .1
                .fingerprint(),
            original
        );
        assert!(
            resolve_favorite_xray_node(&text, &xray::Node::parse(&disabled).unwrap().fingerprint())
                .is_err()
        );
        assert!(resolve_favorite_xray_node(&other, &original).is_err());
    }

    #[test]
    fn cancelling_network_preflight_for_subscription_only_does_not_create_a_task() {
        let temp = PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let root = temp.path().join("history");
        let control = Control::default();
        let Err(error) = run(
            Request {
                input: CfstInput {
                    ips: "https://example.invalid/ips".into(),
                    candidate_limit: 256,
                    ports: candidates::CfstPorts::default(),
                },
                settings: HashMap::new(),
                preview: None,
            },
            || panic!("preflight must run before selecting engines"),
            &root,
            &control,
            |event| match event {
                Event::Stage {
                    stage: Stage::CheckingNetwork,
                    ..
                } => {
                    control.cancel();
                }
                _ => panic!("unexpected event before preflight completed: {event:?}"),
            },
        ) else {
            panic!("cancelled preflight started a probe");
        };
        assert_eq!(error.to_string(), "测速已取消");
        assert!(!root.exists());
    }

    #[test]
    fn checks_form_before_preflight_and_creates_task_before_fetching() {
        let temp = PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let root = temp.path().join("history");
        let control = Control::default();
        let request = |ips: &str| Request {
            input: CfstInput {
                ips: ips.into(),
                candidate_limit: 256,
                ports: candidates::CfstPorts::default(),
            },
            settings: HashMap::new(),
            preview: None,
        };
        for (input, expected) in [
            ("https://example.invalid/ips\nnot an IP", "第 2 行"),
            (
                "127.0.0.1\n[::1]:65535",
                "第 2 行：CFST 不支持测速端口 65535",
            ),
        ] {
            let Err(error) = run(
                request(input),
                || panic!("invalid input started a task"),
                &root,
                &control,
                |_| panic!("preflight must not run for invalid input"),
            ) else {
                panic!("invalid input was accepted");
            };
            assert!(error.to_string().contains(expected));
            assert!(!root.exists());
        }

        let events = Mutex::new(Vec::new());
        assert!(
            run(
                request("https://example.invalid/ips"),
                PathBuf::new,
                &root,
                &control,
                |event| match event {
                    Event::RouteWarning { .. } => assert!(control.approve()),
                    Event::Stage { .. } => events.lock().unwrap().push(event),
                    Event::Subscription { line: 1 } => {
                        assert!(root.join(".lock").exists());
                        control.cancel(); // Stop before invoking curl.
                        events.lock().unwrap().push(event);
                    }
                    _ => panic!("started CFST before fetching and validating subscriptions"),
                },
            )
            .is_err()
        );
        assert!(control.cancelled());
        assert_eq!(
            events.into_inner().unwrap(),
            [
                stage(Stage::CheckingNetwork),
                stage(Stage::PreparingTask),
                Event::Subscription { line: 1 },
            ]
        );
        assert!(history::list(&root, None).unwrap().is_empty());
    }

    #[test]
    fn cfst_input_preview_is_reused_in_the_actual_batch() {
        let temp = PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let store = CfstPreviewStore::default();
        let input = serde_json::json!({
            "ips": "1.1.1.1 # direct\n1.1.1.1/32 # cidr\nhttps://example.invalid/ips",
            "candidateLimit": 2,
            "ports": { "fixed": 443, "protocol": "https" },
            "settings": {}
        });
        let preview = store
            .check(
                serde_json::from_value(input.clone()).unwrap(),
                |line, url| {
                    assert_eq!(line, 3);
                    assert_eq!(url.host_str(), Some("example.invalid"));
                    Ok("1.1.1.1 # subscribed\n8.8.8.8 # sampled\n9.9.9.9".into())
                },
            )
            .unwrap();
        assert_eq!(preview.total, Some(2));
        let id = preview.preview_id.unwrap();

        for (key, value) in [
            ("ips", serde_json::json!("8.8.4.4")),
            ("candidateLimit", serde_json::json!(3)),
            (
                "ports",
                serde_json::json!({ "fixed": 8443, "protocol": "https" }),
            ),
        ] {
            let mut changed = input.clone();
            changed[key] = value;
            let mut changed: Request = serde_json::from_value(changed).unwrap();
            assert!(changed.use_preview(&store, &id).is_err());
        }

        let mut request: Request = serde_json::from_value(input.clone()).unwrap();
        request.use_preview(&store, &id).unwrap();
        let expected: Vec<SocketAddr> = ["1.1.1.1:443", "8.8.8.8:443"]
            .map(|endpoint| endpoint.parse().unwrap())
            .into();
        let control = Control::default();
        let events = Mutex::new(Vec::new());
        assert!(
            run(
                request,
                || temp.path().join("unused-cfst"),
                temp.path(),
                &control,
                |event| {
                    match &event {
                        Event::RouteWarning { .. } => {
                            control.approve();
                        }
                        Event::CfstBatchStart { .. } => control.cancel(),
                        Event::Subscription { .. } => {
                            panic!("the checked subscription must not be fetched again")
                        }
                        _ => {}
                    }
                    events.lock().unwrap().push(event);
                }
            )
            .is_err()
        );
        let events = events.into_inner().unwrap();
        assert!(events.iter().any(|event| matches!(event,
            Event::CfstBatchStart { endpoints, .. } if endpoints == &expected && Some(endpoints.len()) == preview.total
        )));
        let record = history::list(temp.path(), Some(Kind::Cfst))
            .unwrap()
            .pop()
            .unwrap();
        let record = history::load(temp.path(), &record.id).unwrap();
        assert_eq!(
            record.scans[0].items[0].notes,
            ["cidr", "direct", "subscribed"]
        );
        let mut second_run: Request = serde_json::from_value(input).unwrap();
        assert!(second_run.use_preview(&store, &id).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn detects_enabled_proxies_and_non_scoped_tunnel_routes() {
        assert!(system_proxy_enabled("  HTTPEnable : 0\n SOCKSEnable : 1"));
        assert!(system_proxy_enabled("  ProxyAutoConfigEnable : 1"));
        assert!(!system_proxy_enabled(" HTTPEnable : 0\n HTTPPort : 1"));
        let idle = "default fe80::%utun0 UGcIg utun0\nfe80::%utun0/64 fe80::1 UCI utun0\nff00::/8 fe80::1 UmCI utun0\ndefault 192.168.1.1 UGScg en0";
        assert_eq!(subscription_tunnel(idle), None);
        assert_eq!(
            subscription_tunnel(&format!("{idle}\n 128.0/1 198.18.0.1 UGSc utun4")),
            Some("utun4")
        );
        assert_eq!(
            subscription_tunnel("2000::/3 fe80::1 UGSc utun5"),
            Some("utun5")
        );
    }

    #[cfg(unix)]
    #[test]
    fn runs_one_cfst_batch_per_port_and_resumes_without_repeating_saved_batches() {
        use std::{
            os::unix::fs::PermissionsExt,
            sync::atomic::{AtomicUsize, Ordering},
        };

        let temp = PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let root = temp.path().join("history");
        let cfst = temp.path().join("cfst");
        fs::write(
            &cfst,
            format!(
                r#"#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -f) input="$2" ;;
    -n) threads="$2" ;;
    -tp) port="$2" ;;
    -o) output="$2" ;;
  esac
  shift
done
expected=$(wc -l < "$input" | tr -d '[:space:]')
[ "$expected" -le 2 ] || expected=2
[ "$threads" -eq "$expected" ] || exit 1
printf '%s\n' '{CFST_HEADER}' > "$output"
while read -r ip; do
  case "$ip" in
    127.0.0.8) [ "$port" = 443 ] || exit 1 ;;
    *) [ "$port" = 8443 ] || exit 1 ;;
  esac
  case "$ip" in 127.0.0.1|127.0.0.2|127.0.0.8) continue ;; esac
  printf '%s,3,2,0.33333333333333337,2.15,1.25,HKG\n' "$ip" >> "$output"
done < "$input"
"#
            ),
        )
        .unwrap();
        fs::set_permissions(&cfst, fs::Permissions::from_mode(0o700)).unwrap();

        let ips = (1..=7)
            .map(|n| format!("127.0.0.{n}:8443 # 备注 {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        let settings = HashMap::from([("n".into(), "2".into())]);
        let stopped = Control::default();
        let started = AtomicUsize::new(0);
        assert!(
            run(
                Request {
                    input: CfstInput {
                        ips: format!("{ips}\n127.0.0.8"),
                        candidate_limit: 256,
                        ports: candidates::CfstPorts::fixed(443),
                    },
                    settings: settings.clone(),
                    preview: None,
                },
                || cfst.clone(),
                &root,
                &stopped,
                |event| {
                    if matches!(event, Event::RouteWarning { .. }) {
                        stopped.approve();
                    }
                    if let Event::CfstBatchStart { endpoints, .. } = event
                        && started.fetch_add(1, Ordering::Relaxed) == 1
                    {
                        assert_eq!(endpoints.len(), 7);
                        assert!(endpoints.iter().all(|endpoint| endpoint.port() == 8443));
                        stopped.cancel();
                    }
                }
            )
            .is_err()
        );
        let entries = history::list(&root, Some(Kind::Cfst)).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(history::list(&root, Some(Kind::Xray)).unwrap().is_empty());
        assert_eq!(entries[0].status, Status::Paused);
        let id = &entries[0].id;
        let mut record = history::load(&root, id).unwrap();
        let scan = &record.scans[0];
        assert_eq!((scan.port, scan.done_end()), (443, 1));
        assert_eq!(scan.batches[0].rows.as_deref(), Some(&[][..]));
        let scan = &mut record.scans[1];
        assert_eq!((scan.port, scan.batches[0].end), (8443, 7));
        assert!(scan.batches[0].rows.is_none());

        // Recreate a legacy checkpoint with only a prefix saved for this port.
        scan.batches = vec![
            Batch {
                end: 2,
                rows: Some(Vec::new()),
            },
            Batch { end: 6, rows: None },
        ];
        record.status = Status::Running;
        history::save(&root, id, &record, None).unwrap();
        assert_eq!(
            history::list(&root, Some(Kind::Cfst)).unwrap()[0].status,
            Status::Interrupted
        );

        let resumed = Control::default();
        let starts = Mutex::new(Vec::new());
        let result = resume(
            id,
            "",
            (&cfst, &cfst),
            &root,
            &resumed,
            |event| match event {
                Event::RouteWarning { .. } => {
                    resumed.approve();
                }
                Event::CfstBatchStart { endpoints, .. } => starts.lock().unwrap().push(endpoints),
                _ => (),
            },
        )
        .unwrap();
        let starts = starts.into_inner().unwrap();
        let replayed: Vec<_> = starts
            .iter()
            .flatten()
            .map(|endpoint| endpoint.ip().to_string())
            .collect();
        assert_eq!(starts.iter().map(Vec::len).collect::<Vec<_>>(), [5]);
        assert_eq!(
            replayed,
            [
                "127.0.0.3",
                "127.0.0.4",
                "127.0.0.5",
                "127.0.0.6",
                "127.0.0.7"
            ]
        );
        assert_eq!(
            history::list(&root, Some(Kind::Cfst)).unwrap()[0].status,
            Status::Completed
        );
        assert_eq!(history::load(&root, id).unwrap().groups(), result);
        let first = &result[0].cfst[0];
        assert_eq!(first.colo.as_deref(), Some("HKG"));
        assert_eq!(first.notes, ["备注 3"]);

        let download = Control::default();
        let starts = AtomicUsize::new(0);
        run(
            Request {
                input: CfstInput {
                    ips: format!("{ips}\n127.0.0.8"),
                    candidate_limit: 256,
                    ports: candidates::CfstPorts::fixed(443),
                },
                settings: HashMap::from_iter(
                    settings
                        .into_iter()
                        .chain([("download".into(), "yes".into())]),
                ),
                preview: None,
            },
            || cfst.clone(),
            &root,
            &download,
            |event| match event {
                Event::RouteWarning { .. } => {
                    download.approve();
                }
                Event::CfstBatchStart { endpoints, .. } => {
                    let port = endpoints[0].port();
                    assert!(endpoints.iter().all(|endpoint| endpoint.port() == port));
                    assert_eq!(
                        (port, endpoints.len()),
                        if port == 8443 { (8443, 7) } else { (443, 1) }
                    );
                    starts.fetch_add(1, Ordering::Relaxed);
                }
                _ => (),
            },
        )
        .unwrap();
        assert_eq!(starts.load(Ordering::Relaxed), 2);
    }

    #[cfg(unix)]
    #[test]
    fn retests_cfst_latency_and_download_independently() {
        use std::os::unix::fs::PermissionsExt;

        let temp = PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let root = temp.path();
        let cfst = root.join("cfst");
        fs::write(
            &cfst,
            format!(
                r#"#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -f) input="$2" ;;
    -n) threads="$2" ;;
    -tp) port="$2" ;;
    -t) attempts="$2" ;;
    -dd) no_download=yes ;;
    -url) url="$2" ;;
    -o) output="$2" ;;
  esac
  shift
done
[ "$threads:$port:$attempts" = 1:8443:3 ] || exit 1
[ "$(cat "$input")" = 127.0.0.1 ] || exit 1
printf '%s\n' '{CFST_HEADER}' > "$output"
if [ "$no_download" = yes ]; then
  [ -z "$url" ] || exit 1
  [ -e "$0.empty" ] || printf '%s\n' '127.0.0.1,3,3,0,9,0,NRT' >> "$output"
else
  [ "$url" = https://cf.xiu2.xyz/url ] || exit 1
  speed=12.5
  [ ! -e "$0.empty" ] || speed=0
  printf '%s\n' "127.0.0.1,3,2,0.33,50,$speed,LAX" >> "$output"
fi
"#
            ),
        )
        .unwrap();
        fs::set_permissions(&cfst, fs::Permissions::from_mode(0o700)).unwrap();

        let mut rows = parse_cfst(
            &format!("{CFST_HEADER}\n127.0.0.1,3,3,0,1,0,HKG\n127.0.0.2,3,3,0,2,0,SIN\n"),
            8443,
            false,
        )
        .unwrap();
        rows[0].notes = vec!["原备注".into()];
        let original = rows[0].clone();
        let endpoint = original.endpoint;
        let other = rows[1].clone();
        let settings = HashMap::from([
            ("t".into(), "3".into()),
            ("n".into(), "200".into()),
            ("download".into(), "no".into()),
        ]);
        let mut record = Record::new_cfst(
            settings.clone(),
            vec![Scan {
                default_port: 443,
                port: 8443,
                items: rows
                    .iter()
                    .map(|row| CandidateItem {
                        endpoint: row.endpoint,
                        notes: row.notes.clone(),
                    })
                    .collect(),
                batches: vec![Batch {
                    end: rows.len(),
                    rows: Some(rows),
                }],
            }],
        );
        record.status = Status::Completed;
        let id = history::new_id();
        history::save(root, &id, &record, None).unwrap();

        let retest =
            |download, cancel| {
                let control = Control::default();
                retest_cfst_history(root, &id, endpoint, download, &cfst, &control, |event| {
                    match event {
                        RowEvent::RouteWarning { .. } => assert!(control.approve()),
                        RowEvent::Progress { .. } if cancel => control.cancel(),
                        _ => {}
                    }
                })
            };
        let updated = retest(true, false).unwrap().groups.unwrap();
        let mut expected = original;
        expected.speed = Some(12.5);
        assert_eq!(updated[0].cfst, [expected.clone(), other.clone()]);

        let updated = retest(false, false).unwrap().groups.unwrap();
        expected.latency = Some(9.0);
        expected.colo = Some("NRT".into());
        assert_eq!(updated[0].cfst, [other, expected]);

        fs::write(root.join("cfst.empty"), "").unwrap();
        assert!(retest(true, false).unwrap().groups.is_none());
        assert!(retest(false, false).unwrap().groups.is_none());
        assert!(retest(true, true).is_err());
        let saved = history::load(root, &id).unwrap();
        assert_eq!(saved.settings, settings);
        assert_eq!(saved.groups(), updated);
    }

    #[test]
    fn checkpoints_unified_xray_targets_and_skips_commented_nodes() {
        let temp = PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let root = temp.path();
        let engine = std::env::current_exe().unwrap();
        let credential = "98765432-0000-4000-8000-000000000001";
        let first = format!("vless://{credential}@node.example:8443?type=ws&security=tls");
        let second = format!("vless://{credential}@node.example?type=ws&security=tls");
        let commented = format!("# {first}&path=/ignored");
        let nodes = format!("{commented}\n{first}\n{first}\n{second}");
        let control = Control::default();
        let pause_before_engine = |event| match event {
            Event::RouteWarning { .. } => assert!(control.approve()),
            Event::Candidates { .. } => control.cancel(),
            Event::CfstBatchStart { .. } => panic!("xray tests must not run CFST"),
            _ => (),
        };
        for invalid in [
            "edge.example:0",
            "edge.example:65536",
            "edge.example:",
            "http://edge.example/targets.txt",
        ] {
            let error = run_xray(
                invalid,
                &nodes,
                &HashMap::new(),
                &engine,
                root,
                &control,
                |_| {
                    panic!("invalid input must not start a probe");
                },
            )
            .unwrap_err();
            assert!(error.to_string().contains("第 1 行"));
        }
        let xray_settings = HashMap::from([("rounds".into(), "4".into())]);
        assert!(
            run_xray(
                "104.16.0.1#HKG\n2edge.example:443#优选 | 三网\n2edge.example:443\nEdge.Example\n# 纯备注\n",
                &nodes,
                &xray_settings,
                &engine,
                root,
                &control,
                pause_before_engine,
            )
            .is_err()
        );
        let entries = history::list(root, Some(Kind::Xray)).unwrap();
        assert_eq!(entries.len(), 1);
        assert!(history::list(root, Some(Kind::Cfst)).unwrap().is_empty());
        let id = &entries[0].id;
        let mut record = history::load(root, id).unwrap();
        assert_eq!(record.status, Status::Paused);
        assert!(record.scans.is_empty());
        assert_eq!(record.nodes.len(), 2);
        let groups = record.candidates();
        for (group, (ip_fallback, domain_fallback)) in groups.iter().zip([
            ("104.16.0.1:8443", "edge.example:8443"),
            ("104.16.0.1:443", "edge.example:443"),
        ]) {
            assert_eq!(group.items.len(), 3);
            let endpoints: Vec<_> = group.items.iter().map(|i| i.endpoint.as_str()).collect();
            assert!(endpoints.contains(&ip_fallback));
            assert!(endpoints.contains(&"2edge.example:443"));
            assert!(endpoints.contains(&domain_fallback));
        }
        let test = &mut record.retests[0][0];
        test.row = Some(Row {
            endpoint: test.endpoint.clone(),
            sent: 4,
            received: 0,
            loss: 1.0,
            latency: None,
            latency_min: None,
            latency_max: None,
            speed: None,
            colo: None,
            notes: Vec::new(),
        });
        history::save(root, id, &record, None).unwrap();
        assert_eq!(
            history::load(root, id).unwrap().groups()[0].xray[0].notes,
            record.retests[0][0].notes
        );
        let json = fs::read_to_string(root.join(format!("{id}.json"))).unwrap();
        assert!(!json.contains(credential));
    }

    #[cfg(windows)]
    #[test]
    fn bundled_cfst_writes_replayable_loopback_rows() {
        let temporary =
            PrivateDir::new(std::env::temp_dir().join(format!("cftool-{}", Uuid::new_v4())))
                .unwrap();
        let loopback = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = loopback.local_addr().unwrap();
        let output = temporary.path().join("result.csv");
        let options = Options::parse(&HashMap::from([("t".into(), "1".into())])).unwrap();
        scan(
            &crate::engines::test_binary("cfst"),
            temporary.path(),
            &output,
            &options,
            address.port(),
            std::iter::once(address.ip()),
            &Control::default(),
        )
        .unwrap();
        let rows = parse_cfst(&fs::read_to_string(output).unwrap(), address.port(), false).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].endpoint, address);
        assert_eq!(rows[0].received, 1);
    }

    #[test]
    fn runs_resumes_reruns_and_retests_unified_xray() {
        use std::net::TcpListener;

        let tmp = PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let root = tmp.path();
        let first = TcpListener::bind("127.0.0.1:0").unwrap();
        let second = TcpListener::bind("127.0.0.1:0").unwrap();
        let a = first.local_addr().unwrap();
        let b = second.local_addr().unwrap();
        drop((first, second));
        let xray = crate::engines::test_binary("xray");
        let credential = "98765432-0000-4000-8000-000000000001";
        let node =
            format!("vless://{credential}@example.invalid:8443?type=ws&security=tls#ORA-CDN");
        let settings = HashMap::from([
            ("rounds".into(), "2".into()),
            ("timeout".into(), "1".into()),
        ]);
        let targets = format!("{a} # 一\n{b} # 二");

        let stopping = Control::default();
        assert!(
            run_xray(
                &targets,
                &node,
                &settings,
                &xray,
                root,
                &stopping,
                |event| match event {
                    Event::RouteWarning { .. } => {
                        stopping.approve();
                    }
                    Event::XrayUpdate { row, .. } if row.sent == 2 => stopping.cancel(),
                    _ => (),
                }
            )
            .is_err()
        );

        let entries = history::list(root, Some(Kind::Xray)).unwrap();
        assert_eq!(entries.len(), 1);
        let id = &entries[0].id;
        assert_eq!(history::load(root, id).unwrap().status, Status::Paused);

        let control = Control::default();
        let groups = resume(id, &node, (&xray, &xray), root, &control, |event| {
            if matches!(event, Event::RouteWarning { .. }) {
                control.approve();
            }
        })
        .unwrap();
        assert_eq!(groups.len(), 1);
        assert_eq!(groups[0].xray.len(), 2);
        assert!(groups[0].xray.iter().all(|row| row.sent == 2));

        let rerun = Control::default();
        let report = rerun_xray(
            id,
            &BTreeSet::from([Endpoint::Ip(a)]),
            &node,
            &HashMap::from([
                ("rounds".into(), "1".into()),
                ("timeout".into(), "1".into()),
            ]),
            &xray,
            root,
            &rerun,
            |event| {
                if matches!(event, Event::RouteWarning { .. }) {
                    rerun.approve();
                }
            },
        )
        .unwrap();
        let row_a = report.groups[0]
            .xray
            .iter()
            .find(|r| r.endpoint == Endpoint::Ip(a))
            .unwrap();
        assert_eq!(row_a.sent, 1);

        let changes = [(a, 2_u32), (b, 1)];
        std::thread::scope(|scope| {
            let (started, ready) = std::sync::mpsc::channel();
            let node = &node;
            let xray = &xray;
            let jobs = changes.map(|(endpoint, rounds)| {
                let (release, gate) = std::sync::mpsc::channel();
                let gate = Mutex::new(Some(gate));
                let started = started.clone();
                let job = scope.spawn(move || {
                    let control = Control::default();
                    let settings = HashMap::from([
                        ("timeout".into(), "1".into()),
                        ("rounds".into(), rounds.to_string()),
                    ]);
                    let row = retest_xray_history(
                        root,
                        HistoryXrayRetest {
                            id,
                            endpoint: Endpoint::Ip(endpoint),
                            node: 1,
                            nodes: node,
                            settings: &settings,
                        },
                        xray,
                        &control,
                        |msg| match msg {
                            RowEvent::RouteWarning { .. } => {
                                control.approve();
                            }
                            RowEvent::Progress { .. } => {
                                if let Some(gate) = gate.lock().unwrap().take() {
                                    started.send(()).unwrap();
                                    gate.recv_timeout(Duration::from_secs(10)).unwrap();
                                }
                            }
                            RowEvent::Accepted => (),
                        },
                    )
                    .unwrap();
                    assert_eq!(row.sent, rounds);
                });
                (release, job)
            });
            for _ in &jobs {
                ready.recv_timeout(Duration::from_secs(10)).unwrap();
            }
            assert!(history::lock(root).is_err());
            for (release, _) in &jobs {
                release.send(()).unwrap();
            }
            for (_, job) in jobs {
                job.join().unwrap();
            }
        });
        let saved = history::load(root, id).unwrap();
        for (endpoint, rounds) in changes {
            let row = saved.retests[0]
                .iter()
                .find(|test| test.endpoint == Endpoint::Ip(endpoint))
                .unwrap()
                .row
                .as_ref()
                .unwrap();
            assert_eq!(row.sent, rounds);
        }
    }

    #[test]
    fn validates_candidate_addresses_and_cfst_settings() {
        let ips = candidates::parse("127.0.0.1 # note\n[2001:db8::1]:8443\n2001:db8::2")
            .unwrap()
            .prepare(candidates::CfstPorts::fixed(443), 256)
            .resolve(|_, _| unreachable!())
            .unwrap();
        assert_eq!(
            ips[&"127.0.0.1:443".parse().unwrap()],
            BTreeSet::from(["note".into()])
        );
        assert!(ips.contains_key(&"[2001:db8::1]:8443".parse().unwrap()));
        assert!(ips.contains_key(&"[2001:db8::2]:443".parse().unwrap()));
        for input in [
            "1.1.1.1:0",
            "[fe80::1%0]:443",
            "http://example.com",
            "# empty",
        ] {
            assert!(candidates::parse(input).is_err());
        }
        assert!(Options::parse(&HashMap::from([("tlr".into(), "NaN".into())])).is_err());
        assert!(Options::parse(&HashMap::from([("tll".into(), "10000".into())])).is_err());
    }

    #[test]
    fn resolves_https_subscriptions_without_trusting_their_contents() {
        let url = "https://example.invalid/ips?key=secret";
        let body = "\u{feff}104.25.245.128:443#微测优选 | 移动 | HKG | 104.25.245.128\r\n[2606:4700::1111]:8443#CFYes优选 | 电信 | [2606:4700::1111]\r\n";
        let input = candidates::parse(&format!("127.0.0.1\n{url} # note\n{url}"))
            .unwrap()
            .prepare(candidates::CfstPorts::fixed(443), 256);
        assert_eq!(input.ips().len(), 1);
        assert!(input.has_subscriptions());
        let mut downloads = 0;
        let ips = input
            .resolve(|line, received| {
                downloads += 1;
                assert_eq!(line, 2);
                assert_eq!(received.as_str(), url);
                Ok(body.into())
            })
            .unwrap();
        assert_eq!(downloads, 1);
        assert_eq!(ips.len(), 3);
        assert!(ips.contains_key(&"127.0.0.1:443".parse().unwrap()));
        assert_eq!(
            ips[&"104.25.245.128:443".parse().unwrap()],
            BTreeSet::from(["微测优选 | 移动 | HKG | 104.25.245.128".into()])
        );
        assert!(ips.contains_key(&"[2606:4700::1111]:8443".parse().unwrap()));
        assert_eq!(
            candidates::import_ip_subscription(body).unwrap().join("\n"),
            body.trim_start_matches('\u{feff}')
                .trim_end()
                .replace("\r\n", "\n")
        );

        for entry in [
            "127.0.0.1",
            "192.168.1.1:443",
            "[::ffff:127.0.0.1]:443",
            "ff02::1",
            "https://example.invalid/other",
        ] {
            let err = candidates::parse(url)
                .unwrap()
                .prepare(candidates::CfstPorts::fixed(443), 256)
                .resolve(|_, _| Ok(format!("1.1.1.1\n{entry}")))
                .unwrap_err()
                .to_string();
            assert!(err.contains("第 1 行：订阅内容第 2 行"), "{err}");
            assert!(!err.contains("secret"));
        }
        assert!(
            candidates::parse(url)
                .unwrap()
                .prepare(candidates::CfstPorts::fixed(443), 256)
                .resolve(|_, _| Ok("# no candidates".into()))
                .is_err()
        );
        assert!(
            candidates::parse(url)
                .unwrap()
                .prepare(candidates::CfstPorts::fixed(443), 256)
                .resolve(|_, _| Ok("1.1.1.1\n".repeat(1025)))
                .is_err()
        );
        assert!(candidates::parse("https://user:pass@example.invalid/ips").is_err());
    }
}
