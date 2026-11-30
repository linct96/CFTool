use crate::{
    probe::{CandidateGroup, CandidateItem, Group, Row, sort_cfst},
    process::{Control, PrivateDir, Result},
    xray::{self, Endpoint},
};
use chrono::{NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    fs::{self, DirBuilder, File, OpenOptions},
    io::{self, BufReader, BufWriter, Write},
    os::unix::fs::{DirBuilderExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Duration,
};
use uuid::Uuid;

const TIME_FORMAT: &str = "%Y%m%dT%H%M%S%.3fZ";
const VERSION: u32 = 1;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Cfst,
    Xray,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Status {
    Running,
    Paused,
    Interrupted,
    Failed,
    Completed,
    #[serde(skip_deserializing)]
    Archived,
}

impl Status {
    fn in_history(self) -> Self {
        if self == Self::Running {
            Self::Interrupted
        } else {
            self
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct NodeRef {
    pub default_port: u16,
    pub fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Batch {
    pub end: usize,
    // An empty result still means this batch completed, unlike None.
    pub rows: Option<Vec<Row>>,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Scan {
    pub default_port: u16,
    pub port: u16,
    pub items: Vec<CandidateItem>,
    pub batches: Vec<Batch>,
}

impl Scan {
    pub fn done_end(&self) -> usize {
        self.batches
            .iter()
            .rev()
            .find(|batch| batch.rows.is_some())
            .map_or(0, |batch| batch.end)
    }
}

#[derive(Deserialize, Serialize)]
pub struct Retest {
    pub endpoint: Endpoint,
    pub row: Option<Row<Endpoint>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
    // Keep the last saved result until its replacement is ready.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rerun: bool,
}

impl Retest {
    pub fn pending(&self) -> bool {
        self.rerun || self.row.is_none()
    }
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    version: u32,
    pub kind: Kind,
    pub status: Status,
    pub settings: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scans: Vec<Scan>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub nodes: Vec<NodeRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub retests: Vec<Vec<Retest>>,
}

impl Record {
    pub fn new_cfst(settings: HashMap<String, String>, scans: Vec<Scan>) -> Self {
        Self {
            version: VERSION,
            kind: Kind::Cfst,
            status: Status::Running,
            settings,
            scans,
            nodes: Vec::new(),
            retests: Vec::new(),
        }
    }

    pub fn new_xray(
        settings: HashMap<String, String>,
        nodes: Vec<NodeRef>,
        retests: Vec<Vec<Retest>>,
    ) -> Self {
        Self {
            version: VERSION,
            kind: Kind::Xray,
            status: Status::Running,
            settings,
            scans: Vec::new(),
            nodes,
            retests,
        }
    }

    pub fn candidates(&self) -> Vec<CandidateGroup> {
        match self.kind {
            Kind::Cfst => self
                .scans
                .first()
                .map(|first| {
                    let default_port = first.default_port;
                    let items = self
                        .scans
                        .iter()
                        .filter(|scan| scan.default_port == default_port)
                        .flat_map(|scan| &scan.items)
                        .map(|item| CandidateItem {
                            endpoint: item.endpoint.to_string(),
                            notes: item.notes.clone(),
                        })
                        .collect();
                    vec![CandidateGroup {
                        node: None,
                        node_name: None,
                        default_port,
                        items,
                    }]
                })
                .unwrap_or_default(),
            Kind::Xray => self
                .nodes
                .iter()
                .enumerate()
                .map(|(idx, node)| CandidateGroup {
                    node: Some(idx + 1),
                    node_name: node.name.clone(),
                    default_port: node.default_port,
                    items: self
                        .retests
                        .get(idx)
                        .into_iter()
                        .flatten()
                        .map(|test| CandidateItem {
                            endpoint: test.endpoint.to_string(),
                            notes: test.notes.clone(),
                        })
                        .collect(),
                })
                .collect(),
        }
    }

    pub fn scans_by_default(&self) -> BTreeMap<u16, Vec<Row>> {
        let mut all = BTreeMap::<_, Vec<Row>>::new();
        for scan in &self.scans {
            all.entry(scan.default_port).or_default().extend(
                scan.batches
                    .iter()
                    .filter_map(|batch| batch.rows.as_ref())
                    .flatten()
                    .cloned(),
            );
        }
        let download = self
            .settings
            .get("download")
            .is_some_and(|value| value == "yes");
        for rows in all.values_mut() {
            sort_cfst(rows, download);
        }
        all
    }

    pub fn groups(&self) -> Vec<Group> {
        match self.kind {
            Kind::Cfst => {
                let scans = self.scans_by_default();
                self.scans
                    .first()
                    .map(|first| {
                        let cfst = scans.get(&first.default_port).cloned().unwrap_or_default();
                        vec![Group {
                            node_fingerprint: None,
                            node: None,
                            node_name: None,
                            archive_port: None,
                            cfst,
                            xray: Vec::new(),
                        }]
                    })
                    .unwrap_or_default()
            }
            Kind::Xray => self
                .nodes
                .iter()
                .enumerate()
                .map(|(idx, node)| {
                    let mut xray: Vec<_> = self
                        .retests
                        .get(idx)
                        .into_iter()
                        .flatten()
                        .filter_map(|test| {
                            let mut row = test.row.clone()?;
                            row.notes.clone_from(&test.notes);
                            Some(row)
                        })
                        .collect();
                    xray::sort_results(&mut xray);
                    Group {
                        node_fingerprint: Some(node.fingerprint.clone()),
                        node: Some(idx + 1),
                        node_name: node.name.clone(),
                        archive_port: None,
                        cfst: Vec::new(),
                        xray,
                    }
                })
                .collect(),
        }
    }

    // Don't execute a record with inconsistent boundaries or target identities.
    fn validate(&self) -> Result<()> {
        if self.version != VERSION {
            return Err("不支持此测速历史版本".into());
        }
        match self.kind {
            Kind::Cfst => {
                if self.scans.is_empty() || !self.nodes.is_empty() || !self.retests.is_empty() {
                    return Err("CFST 历史结构无效".into());
                }
                let mut groups = BTreeSet::new();
                for scan in &self.scans {
                    let mut start = 0;
                    let mut ips = BTreeSet::new();
                    if scan.port == 0
                        || scan.default_port == 0
                        || scan.items.is_empty()
                        || !groups.insert((scan.default_port, scan.port))
                        || scan.items.iter().any(|item| {
                            item.endpoint.port() != scan.port || !ips.insert(item.endpoint.ip())
                        })
                    {
                        return Err("CFST 历史计划无效".into());
                    }
                    let mut qualified = BTreeSet::new();
                    for (idx, batch) in scan.batches.iter().enumerate() {
                        if batch.end <= start
                            || batch.end > scan.items.len()
                            || batch.rows.is_none() && idx + 1 != scan.batches.len()
                        {
                            return Err("CFST 历史检查点无效".into());
                        }
                        if let Some(rows) = &batch.rows {
                            let allowed: BTreeSet<_> = scan.items[start..batch.end]
                                .iter()
                                .map(|item| item.endpoint)
                                .collect();
                            if rows.iter().any(|row| {
                                !allowed.contains(&row.endpoint) || !qualified.insert(row.endpoint)
                            }) {
                                return Err("CFST 检查点含未知或重复的入口".into());
                            }
                        }
                        start = batch.end;
                    }
                }
                if self.status == Status::Completed
                    && !self
                        .scans
                        .iter()
                        .all(|scan| scan.done_end() == scan.items.len())
                {
                    return Err("测速历史缺少已完成的 CFST 检查点".into());
                }
            }
            Kind::Xray => {
                if !self.scans.is_empty()
                    || self.nodes.is_empty()
                    || self.retests.len() != self.nodes.len()
                    || (self.status != Status::Completed && self.retests.iter().all(Vec::is_empty))
                    || self.retests.iter().map(Vec::len).sum::<usize>()
                        > crate::probe::MAX_XRAY_TESTS
                {
                    return Err("Xray 历史结构无效".into());
                }
                for (tests, node) in self.retests.iter().zip(&self.nodes) {
                    if node.default_port == 0 {
                        return Err("Xray 历史节点端口无效".into());
                    }
                    let mut seen = BTreeSet::new();
                    for test in tests {
                        if !seen.insert(&test.endpoint)
                            || (test.pending() && self.status == Status::Completed)
                            || match &test.row {
                                Some(row) => row.endpoint != test.endpoint || row.sent == 0,
                                None => false,
                            }
                        {
                            return Err("Xray 历史检查点无效".into());
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub id: String,
    pub kind: Kind,
    started_at: i64,
    pub status: Status,
}

impl Entry {
    fn parse(id: &str, kind: Kind, status: Status) -> Option<Self> {
        let (time, suffix) = id.split_once('-')?;
        let timestamp = NaiveDateTime::parse_from_str(time, TIME_FORMAT).ok()?;
        if timestamp.format(TIME_FORMAT).to_string() != time
            || Uuid::parse_str(suffix).ok()?.simple().to_string() != suffix
        {
            return None;
        }
        Some(Self {
            id: id.into(),
            kind,
            started_at: timestamp.and_utc().timestamp_millis(),
            status,
        })
    }
}

pub fn new_id() -> String {
    format!(
        "{}-{}",
        Utc::now().format(TIME_FORMAT),
        Uuid::new_v4().simple()
    )
}

fn lock_file(root: &Path, name: &str) -> Result<File> {
    DirBuilder::new().recursive(true).mode(0o700).create(root)?;
    check_root(root)?;
    Ok(OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .mode(0o600)
        .open(root.join(name))?)
}

pub fn lock(root: &Path) -> Result<File> {
    lock_history(root, false)
}

pub fn lock_xray_row(root: &Path) -> Result<File> {
    lock_history(root, true)
}

pub fn lock_xray_write(root: &Path, control: &Control) -> Result<File> {
    let file = lock_file(root, ".xray-write.lock")?;
    loop {
        control.check()?;
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(std::fs::TryLockError::WouldBlock) => control.sleep(Duration::from_millis(10))?,
            Err(std::fs::TryLockError::Error(err)) => return Err(err.into()),
        }
    }
}

// Row probes share the history lock but exclude round changes and deletion across app instances.
fn lock_history(root: &Path, shared: bool) -> Result<File> {
    let file = lock_file(root, ".lock")?;
    match if shared {
        file.try_lock_shared()
    } else {
        file.try_lock()
    } {
        Ok(()) => Ok(file),
        Err(std::fs::TryLockError::WouldBlock) => Err("另一轮测速正在使用历史，请稍后重试".into()),
        Err(std::fs::TryLockError::Error(err)) => Err(err.into()),
    }
}

fn check_root(root: &Path) -> Result<()> {
    if !fs::symlink_metadata(root)?.is_dir() {
        return Err("测速历史目录无效".into());
    }
    Ok(())
}

#[derive(Debug)]
pub struct WriteError(pub Box<dyn std::error::Error + Send + Sync>);

impl std::fmt::Display for WriteError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "无法保存测速历史：{}", self.0)
    }
}

impl std::error::Error for WriteError {}

pub fn save(
    root: &Path,
    id: &str,
    record: &Record,
    guarded: Option<(&Control, bool)>,
) -> Result<()> {
    let destination = json_path(root, id)?;
    let temporary = PrivateDir::new(root.join(format!(".write-{}", Uuid::new_v4())))?;
    let path = temporary.path().join("record.json");
    let mut file = BufWriter::new(
        OpenOptions::new()
            .create_new(true)
            .mode(0o600)
            .write(true)
            .open(&path)?,
    );
    serde_json::to_writer(&mut file, record)?;
    file.flush()?;
    file.get_ref().sync_all()?;
    if let Some((control, finish)) = guarded {
        control.commit(finish, || fs::rename(&path, &destination))?;
    } else {
        fs::rename(&path, &destination)?;
    }
    Ok(())
}

fn json_path(root: &Path, id: &str) -> Result<PathBuf> {
    Entry::parse(id, Kind::Cfst, Status::Running).ok_or("无效的测速记录编号")?;
    check_root(root)?;
    Ok(root.join(format!("{id}.json")))
}

fn record_reader(path: &Path) -> Result<BufReader<File>> {
    if !fs::symlink_metadata(path)?.is_file() {
        return Err("测速历史文件无效".into());
    }
    Ok(BufReader::new(File::open(path)?))
}

pub fn load(root: &Path, id: &str) -> Result<Record> {
    let record: Record = serde_json::from_reader(record_reader(&json_path(root, id)?)?)?;
    record.validate()?;
    Ok(record)
}

#[derive(Deserialize)]
struct Header {
    version: u32,
    #[serde(default, deserialize_with = "present_kind")]
    kind: Option<Kind>,
    status: Status,
}

// A missing kind identifies the old v1 format; a malformed kind does not.
fn present_kind<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> std::result::Result<Option<Kind>, D::Error> {
    Kind::deserialize(deserializer).map(Some)
}

impl Header {
    fn read(path: &Path) -> Result<Self> {
        Ok(serde_json::from_reader(record_reader(path)?)?)
    }

    fn is_legacy(&self) -> bool {
        self.version == VERSION && self.kind.is_none()
    }
}

// Decode the saved scores only. The old mixed plan is never used by load().
#[derive(Deserialize)]
struct LegacyRecord {
    settings: HashMap<String, String>,
    scans: Vec<Scan>,
    nodes: Vec<NodeRef>,
    retests: Option<Vec<Vec<LegacyRetest>>>,
}

#[derive(Deserialize)]
struct LegacyRetest {
    row: Option<Row>,
}

impl LegacyRecord {
    fn read(path: &Path) -> Result<Self> {
        Ok(serde_json::from_reader(record_reader(path)?)?)
    }

    fn kinds(&self) -> impl Iterator<Item = Kind> {
        [
            (!self.scans.is_empty()).then_some(Kind::Cfst),
            (!self.nodes.is_empty()
                && self
                    .retests
                    .as_ref()
                    .is_some_and(|tests| tests.iter().any(|node| !node.is_empty())))
            .then_some(Kind::Xray),
        ]
        .into_iter()
        .flatten()
    }

    fn detail(self, kind: Kind) -> Detail {
        let download = self
            .settings
            .get("download")
            .is_some_and(|value| value == "yes");
        let (groups, cfst_progress, xray_progress) = match kind {
            Kind::Cfst => {
                let progress = [
                    self.scans.iter().map(Scan::done_end).sum(),
                    self.scans.iter().map(|scan| scan.items.len()).sum(),
                ];
                let mut by_port = BTreeMap::<_, Vec<_>>::new();
                for scan in self.scans {
                    by_port.entry(scan.default_port).or_default().extend(
                        scan.batches
                            .into_iter()
                            .filter_map(|batch| batch.rows)
                            .flatten(),
                    );
                }
                let groups = by_port
                    .into_iter()
                    .map(|(port, mut cfst)| {
                        sort_cfst(&mut cfst, download);
                        Group {
                            node: None,
                            node_fingerprint: None,
                            node_name: None,
                            archive_port: Some(port),
                            cfst,
                            xray: Vec::new(),
                        }
                    })
                    .collect();
                (groups, progress, None)
            }
            Kind::Xray => {
                let mut groups = Vec::new();
                let mut progress = [0, 0];
                let mut retests = self.retests.unwrap_or_default().into_iter();
                for (idx, node) in self.nodes.into_iter().enumerate() {
                    let tests = retests.next().unwrap_or_default();
                    progress[1] += tests.len();
                    let mut xray: Vec<_> = tests
                        .into_iter()
                        .filter_map(|test| test.row.map(Into::into))
                        .collect();
                    progress[0] += xray.len();
                    xray::sort_results(&mut xray);
                    groups.push(Group {
                        node: Some(idx + 1),
                        node_fingerprint: Some(node.fingerprint),
                        node_name: None,
                        archive_port: None,
                        cfst: Vec::new(),
                        xray,
                    });
                }
                (groups, [0, 0], Some(progress))
            }
        };
        Detail {
            kind,
            status: Status::Archived,
            settings: self.settings,
            groups,
            download,
            rounds: xray::DEFAULT_ROUNDS,
            cfst_progress,
            xray_progress,
        }
    }
}

pub fn list(root: &Path, kind_filter: Option<Kind>) -> Result<Vec<Entry>> {
    match fs::symlink_metadata(root) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Ok(meta) if meta.is_dir() => (),
        Ok(_) => return Err("测速历史目录无效".into()),
        Err(e) => return Err(e.into()),
    }
    let mut records = Vec::new();
    for file in fs::read_dir(root)? {
        let file = file?;
        let name = file.file_name();
        let Some(name) = name.to_str() else { continue };
        let file_type = file.file_type()?;
        if file_type.is_file()
            && let Some(id) = name.strip_suffix(".json")
            && let Ok(header) = Header::read(&file.path())
            && header.version == VERSION
        {
            let mut add = |kind, status| {
                if kind_filter.is_none_or(|filter| filter == kind)
                    && let Some(entry) = Entry::parse(id, kind, status)
                {
                    records.push(entry);
                }
            };
            if let Some(kind) = header.kind {
                add(kind, header.status.in_history());
            } else if let Ok(legacy) = LegacyRecord::read(&file.path()) {
                for kind in legacy.kinds() {
                    add(kind, Status::Archived);
                }
            }
        }
    }
    records.sort_by(|a, b| b.id.cmp(&a.id));
    Ok(records)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    kind: Kind,
    status: Status,
    settings: HashMap<String, String>,
    groups: Vec<Group>,
    download: bool,
    rounds: u32,
    cfst_progress: [usize; 2],
    xray_progress: Option<[usize; 2]>,
}

pub fn read(root: &Path, id: &str, kind: Option<Kind>) -> Result<Detail> {
    let record = match load(root, id) {
        Ok(record) => record,
        Err(err) => {
            let path = json_path(root, id)?;
            if !Header::read(&path).is_ok_and(|header| header.is_legacy()) {
                return Err(err);
            }
            let legacy = LegacyRecord::read(&path)?;
            let kind = legacy
                .kinds()
                .find(|view| kind.is_none_or(|kind| *view == kind))
                .ok_or("此归档没有该类型的测速记录")?;
            return Ok(legacy.detail(kind));
        }
    };
    if kind.is_some_and(|kind| kind != record.kind) {
        return Err("测速历史类型不符".into());
    }
    let rounds = match record.kind {
        Kind::Xray => xray::Options::parse(&record.settings)
            .map(|o| o.rounds)
            .unwrap_or(xray::DEFAULT_ROUNDS),
        Kind::Cfst => xray::DEFAULT_ROUNDS,
    };
    Ok(Detail {
        kind: record.kind,
        status: record.status.in_history(),
        groups: record.groups(),
        download: record
            .settings
            .get("download")
            .is_some_and(|value| value == "yes"),
        rounds,
        cfst_progress: [
            record.scans.iter().map(Scan::done_end).sum(),
            record.scans.iter().map(|scan| scan.items.len()).sum(),
        ],
        xray_progress: (record.kind == Kind::Xray).then(|| {
            [
                record
                    .retests
                    .iter()
                    .flatten()
                    .filter(|test| !test.pending())
                    .count(),
                record.retests.iter().map(Vec::len).sum(),
            ]
        }),
        settings: record.settings,
    })
}

pub fn delete_xray_result(
    root: &Path,
    id: &str,
    node: usize,
    endpoint: &Endpoint,
) -> Result<Vec<Group>> {
    let _lock = lock(root)?;
    let mut record = load(root, id)?;
    if record.kind != Kind::Xray || record.status != Status::Completed {
        return Err("只能删除已完成的 Xray 结果".into());
    }
    let tests = node
        .checked_sub(1)
        .and_then(|index| record.retests.get_mut(index))
        .ok_or("测速历史缺少该节点")?;
    let index = tests
        .iter()
        .position(|test| &test.endpoint == endpoint)
        .ok_or("测速历史缺少该结果")?;
    tests.remove(index);
    save(root, id, &record, None).map_err(WriteError)?;
    Ok(record.groups())
}

pub fn delete(root: &Path, id: &str) -> Result<()> {
    let _lock = lock(root)?;
    let path = json_path(root, id)?;
    if !fs::symlink_metadata(&path)?.is_file() {
        return Err("测速历史文件无效".into());
    }
    if Header::read(&path).is_ok_and(|header| header.is_legacy()) {
        return Err("旧版测速归档为只读，不能删除".into());
    }
    fs::remove_file(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_v1_mixed_and_pending_archives_preserve_saved_scores_and_bytes() {
        use serde_json::json;

        let dir = PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let root = dir.path();
        let mixed_id = "20261130T100000.000Z-0123456789abcdef0123456789abcdef";
        let pending_id = "20261130T100001.000Z-0123456789abcdef0123456789abcdef";
        let row = |endpoint: &str, sent: u32, latency: f64, speed: Option<f64>, note: &str| {
            json!({
                "endpoint": endpoint, "sent": sent, "received": sent, "loss": 0.0,
                "latency": latency, "latency_min": latency, "latency_max": latency,
                "speed": speed, "colo": "HKG", "notes": [note]
            })
        };
        let a = "192.0.2.1:443";
        let b = "192.0.2.2:443";
        let c = "192.0.2.3:8443";
        let mut old = json!({
            "version": 1, "status": "paused", "settings": {"download": "yes"},
            "inheritedPort": null, "sourceId": null,
            "scans": [
                {
                    "default_port": 443, "port": 443, "next_size": 2,
                    "items": [{"endpoint": a, "notes": ["original"]}, {"endpoint": b, "notes": ["second"]}],
                    "batches": [{"end": 2, "rows": [row(a, 4, 11.0, Some(4.0), "original"), row(b, 4, 20.0, Some(3.0), "second")]}]
                },
                {
                    "default_port": 8443, "port": 443, "next_size": 1,
                    "items": [{"endpoint": a, "notes": ["original"]}],
                    "batches": [{"end": 1, "rows": [row(a, 4, 15.0, Some(9.0), "original")]}]
                },
                {
                    "default_port": 8443, "port": 8443, "next_size": 1,
                    "items": [{"endpoint": c, "notes": ["other port"]}],
                    "batches": [{"end": 1, "rows": [row(c, 4, 30.0, Some(2.0), "other port")]}]
                }
            ],
            "nodes": [{"default_port": 443, "fingerprint": "first-node"}, {"default_port": 8443, "fingerprint": "second-node"}],
            "retests": [
                [{"endpoint": a, "row": row(a, 3, 50.0, None, "original")}, {"endpoint": b, "row": null}],
                [{"endpoint": a, "row": null}, {"endpoint": c, "row": row(c, 3, 80.0, None, "other port")}]
            ]
        });
        let mixed_path = root.join(format!("{mixed_id}.json"));
        let mixed_bytes = format!("{}\n", serde_json::to_string_pretty(&old).unwrap());
        fs::write(&mixed_path, &mixed_bytes).unwrap();
        old["retests"] = serde_json::Value::Null;
        old["scans"][2]["batches"][0]["rows"] = serde_json::Value::Null;
        let pending_path = root.join(format!("{pending_id}.json"));
        let pending_bytes = serde_json::to_vec(&old).unwrap();
        fs::write(&pending_path, &pending_bytes).unwrap();

        let entries = list(root, None).unwrap();
        assert_eq!(entries.len(), 3);
        assert!(entries.iter().all(|entry| entry.status == Status::Archived));
        assert_eq!(list(root, Some(Kind::Cfst)).unwrap().len(), 2);
        let xray_entries = list(root, Some(Kind::Xray)).unwrap();
        assert_eq!(xray_entries.len(), 1);
        assert_eq!(xray_entries[0].id, mixed_id);

        let cfst = read(root, mixed_id, None).unwrap();
        assert_eq!(cfst.kind, Kind::Cfst);
        assert_eq!(cfst.status, Status::Archived);
        assert!(cfst.download);
        assert_eq!(cfst.cfst_progress, [4, 4]);
        assert_eq!(cfst.groups.len(), 2);
        assert!(cfst.groups.iter().all(|group| group.xray.is_empty()));
        for (group, (port, endpoints, latency, speed)) in cfst
            .groups
            .iter()
            .zip([(443, [a, b], 11.0, 4.0), (8443, [a, c], 15.0, 9.0)])
        {
            assert_eq!(group.archive_port, Some(port));
            assert_eq!(
                group
                    .cfst
                    .iter()
                    .map(|row| row.endpoint.to_string())
                    .collect::<Vec<_>>(),
                endpoints
            );
            assert_eq!(
                (group.cfst[0].latency, group.cfst[0].speed),
                (Some(latency), Some(speed))
            );
            assert_eq!(group.cfst[0].notes, ["original"]);
        }

        let xray = read(root, mixed_id, Some(Kind::Xray)).unwrap();
        assert_eq!(xray.status, Status::Archived);
        assert_eq!(xray.xray_progress, Some([2, 4]));
        assert_eq!(xray.groups.len(), 2);
        assert!(xray.groups.iter().all(|group| group.cfst.is_empty()));
        assert_eq!(
            xray.groups[0].node_fingerprint.as_deref(),
            Some("first-node")
        );
        assert_eq!(xray.groups[0].xray.len(), 1);
        assert_eq!(xray.groups[0].xray[0].notes, ["original"]);
        assert_eq!(xray.groups[0].xray[0].latency, Some(50.0));
        assert_eq!(
            xray.groups[1].node_fingerprint.as_deref(),
            Some("second-node")
        );
        assert_eq!(xray.groups[1].xray[0].endpoint.to_string(), c);

        let pending = read(root, pending_id, Some(Kind::Cfst)).unwrap();
        assert_eq!(pending.cfst_progress, [3, 4]);
        assert_eq!(pending.groups[0].cfst.len(), 2);
        assert!(read(root, pending_id, Some(Kind::Xray)).is_err());
        for id in [mixed_id, pending_id] {
            assert!(load(root, id).is_err());
            assert!(delete(root, id).is_err());
        }
        assert_eq!(fs::read(mixed_path).unwrap(), mixed_bytes.as_bytes());
        assert_eq!(fs::read(pending_path).unwrap(), pending_bytes);
    }

    #[test]
    fn deletes_only_the_selected_xray_result_and_keeps_empty_history() {
        let dir = PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let root = dir.path();
        let id = new_id();
        let endpoint = Endpoint::try_from("edge.example:443".to_owned()).unwrap();
        let node = |name: &str| NodeRef {
            default_port: 443,
            fingerprint: name.into(),
            name: Some(name.into()),
        };
        let test = || Retest {
            endpoint: endpoint.clone(),
            row: Some(Row {
                endpoint: endpoint.clone(),
                sent: 4,
                received: 0,
                loss: 1.0,
                latency: None,
                latency_min: None,
                latency_max: None,
                speed: None,
                colo: None,
                notes: Vec::new(),
            }),
            notes: Vec::new(),
            rerun: false,
        };
        let mut record = Record::new_xray(
            HashMap::new(),
            vec![node("first"), node("second")],
            vec![vec![test()], vec![test()]],
        );
        record.status = Status::Paused;
        save(root, &id, &record, None).unwrap();
        assert!(delete_xray_result(root, &id, 1, &endpoint).is_err());
        assert_eq!(load(root, &id).unwrap().retests[0].len(), 1);

        record.status = Status::Completed;
        save(root, &id, &record, None).unwrap();
        let row_lock = lock_xray_row(root).unwrap();
        assert!(delete_xray_result(root, &id, 1, &endpoint).is_err());
        drop(row_lock);

        let groups = delete_xray_result(root, &id, 1, &endpoint).unwrap();
        assert!(groups[0].xray.is_empty());
        assert_eq!(groups[1].node, Some(2));
        assert_eq!(groups[1].xray[0].endpoint, endpoint);
        assert_eq!(read(root, &id, None).unwrap().xray_progress, Some([1, 1]));
        assert!(delete_xray_result(root, &id, 1, &endpoint).is_err());

        delete_xray_result(root, &id, 2, &endpoint).unwrap();
        let detail = read(root, &id, Some(Kind::Xray)).unwrap();
        assert_eq!(detail.status, Status::Completed);
        assert_eq!(detail.xray_progress, Some([0, 0]));
        assert!(detail.groups.iter().all(|group| group.xray.is_empty()));
    }
}
