mod candidates;
mod config;
mod engines;
mod favorites;
mod history;
mod input_groups;
mod probe;
mod process;
mod xray;

use engines::{Component, Engine, UpdateCache, engine_update};
use process::Control;
use std::{
    collections::{BTreeSet, HashMap},
    fs,
    io::{self, Read, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, Condvar, Mutex, RwLock,
        atomic::{AtomicBool, Ordering},
    },
};
use tauri::{AppHandle, Manager, RunEvent, State, ipc::Channel};

#[derive(Default)]
struct ProbeState {
    engine_files: RwLock<()>,
    cfst_preview: probe::CfstPreviewStore,
    favorites_lock: Mutex<()>,
    active: Mutex<Vec<ActiveProbe>>,
    finished: Condvar,
    exiting: AtomicBool,
}

#[derive(PartialEq, Eq)]
struct XrayRowKey {
    history_id: String,
    node: usize,
    endpoint: xray::Endpoint,
}

struct ActiveProbe {
    id: String,
    control: Arc<Control>,
    row: Option<XrayRowKey>,
}

struct ActiveRun<'a>(&'a ProbeState, String);

impl Drop for ActiveRun<'_> {
    fn drop(&mut self) {
        self.0.active.lock().unwrap().retain(|run| run.id != self.1);
        self.0.finished.notify_all();
    }
}

fn history_dir(app: &AppHandle) -> tauri::Result<PathBuf> {
    Ok(app.path().app_data_dir()?.join("history"))
}

const MIB: usize = 1024 * 1024;
const INPUT_LIMIT: usize = MIB;
const CFST_INPUT_LIMIT: usize = 10 * MIB;
const VLESS_NODES: StoredInput = StoredInput {
    filename: "nodes.txt",
    label: "VLESS 节点",
};
const XRAY_TARGETS: StoredInput = StoredInput {
    filename: "xray-targets.txt",
    label: "待测目标",
};

struct StoredInput {
    filename: &'static str,
    label: &'static str,
}

fn check_input_size(text: &str, label: &str, limit: usize) -> io::Result<()> {
    if text.len() > limit {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("{label}超过 {} MB", limit / MIB),
        ));
    }
    Ok(())
}

fn check_cfst_input_size(text: &str) -> io::Result<()> {
    check_input_size(text, "IP 列表", CFST_INPUT_LIMIT)
}

impl StoredInput {
    fn check_size(&self, text: &str) -> io::Result<()> {
        check_input_size(text, self.label, INPUT_LIMIT)
    }

    fn read(&self, dir: &Path) -> io::Result<Option<String>> {
        let file = match fs::File::open(dir.join(self.filename)) {
            Ok(file) => file,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err),
        };
        let mut text = String::new();
        file.take(INPUT_LIMIT as u64 + 1)
            .read_to_string(&mut text)?;
        self.check_size(&text)?;
        Ok(Some(text))
    }

    fn write(&self, dir: &Path, text: &str) -> io::Result<()> {
        self.check_size(text)?;
        write_atomic(dir, self.filename, text)
    }
}

fn write_atomic(dir: &Path, filename: &str, text: &str) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let temporary = process::PrivateDir::new(dir.join(format!(".write-{}", uuid::Uuid::new_v4())))?;
    let path = temporary.path().join(filename);
    let mut file = process::private_file_options()
        .create_new(true)
        .write(true)
        .open(&path)?;
    file.write_all(text.as_bytes())?;
    file.sync_all()?;
    drop(file);
    fs::rename(path, dir.join(filename))
}

#[tauri::command]
async fn load_vless_nodes(app: AppHandle) -> Result<Option<String>, String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        VLESS_NODES.read(&dir).map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn save_vless_nodes(app: AppHandle, nodes: String) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        VLESS_NODES
            .write(&dir, &nodes)
            .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn load_xray_targets(app: AppHandle) -> Result<Option<String>, String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        XRAY_TARGETS.read(&dir).map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn save_xray_targets(app: AppHandle, targets: String) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        XRAY_TARGETS
            .write(&dir, &targets)
            .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn check_cfst_candidates(
    app: AppHandle,
    input: probe::CfstInput,
) -> Result<probe::CfstPreview, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ProbeState>();
        let control = Control::default();
        state
            .cfst_preview
            .check(input, |_, url| candidates::fetch(url, &control))
            .map_err(|err| err.to_string())
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn run_probe(
    app: AppHandle,
    operation_id: String,
    request: String,
    preview_id: Option<String>,
    progress: Channel<probe::Event>,
) -> Result<Option<probe::Report>, String> {
    // Allow for JSON escaping and request metadata before parsing the input.
    if request.len() > 6 * CFST_INPUT_LIMIT + 64 * 1024 {
        return Err(format!("测速输入超过 {} MB", CFST_INPUT_LIMIT / MIB));
    }
    let mut request: probe::Request =
        serde_json::from_str(&request).map_err(|_| "测速输入格式无效")?;
    let cfst = Component::new(&app, Engine::Cfst).map_err(|err| err.to_string())?;
    let root = history_dir(&app).map_err(|err| err.to_string())?;
    let app_handle = app.clone();
    probe_task(app, operation_id, move |control| {
        progress.send(probe::Event::Accepted)?;
        if let Some(id) = preview_id {
            let state = app_handle.state::<ProbeState>();
            request.use_preview(&state.cfst_preview, &id)?;
        }
        probe::run(
            request,
            || cfst.for_probe(),
            &root,
            control,
            |event| {
                if progress.send(event).is_err() {
                    control.cancel();
                }
            },
        )
    })
    .await
}

#[tauri::command]
async fn run_xray_probe(
    app: AppHandle,
    operation_id: String,
    targets: String,
    nodes: String,
    settings: HashMap<String, String>,
    progress: Channel<probe::Event>,
) -> Result<Option<probe::Report>, String> {
    XRAY_TARGETS
        .check_size(&targets)
        .map_err(|err| err.to_string())?;
    VLESS_NODES
        .check_size(&nodes)
        .map_err(|err| err.to_string())?;
    let xray = Component::new(&app, Engine::Xray).map_err(|err| err.to_string())?;
    let root = history_dir(&app).map_err(|err| err.to_string())?;
    probe_task(app, operation_id, move |control| {
        progress.send(probe::Event::Accepted)?;
        probe::run_xray(
            &targets,
            &nodes,
            &settings,
            &xray.for_probe(),
            &root,
            control,
            |event| {
                if progress.send(event).is_err() {
                    control.cancel();
                }
            },
        )
    })
    .await
}

#[tauri::command]
async fn rerun_xray_probe(
    app: AppHandle,
    operation_id: String,
    id: String,
    endpoints: BTreeSet<xray::Endpoint>,
    nodes: String,
    settings: HashMap<String, String>,
    progress: Channel<probe::Event>,
) -> Result<Option<probe::Report>, String> {
    VLESS_NODES
        .check_size(&nodes)
        .map_err(|err| err.to_string())?;
    let xray = Component::new(&app, Engine::Xray).map_err(|err| err.to_string())?;
    let root = history_dir(&app).map_err(|err| err.to_string())?;
    probe_task(app, operation_id, move |control| {
        progress.send(probe::Event::Accepted)?;
        probe::rerun_xray(
            &id,
            &endpoints,
            &nodes,
            &settings,
            &xray.for_probe(),
            &root,
            control,
            |event| {
                if progress.send(event).is_err() {
                    control.cancel();
                }
            },
        )
    })
    .await
}

#[tauri::command]
async fn resume_probe(
    app: AppHandle,
    operation_id: String,
    id: String,
    nodes: String,
    progress: Channel<probe::Event>,
) -> Result<Option<Vec<probe::Group>>, String> {
    VLESS_NODES
        .check_size(&nodes)
        .map_err(|err| err.to_string())?;
    let cfst = Component::new(&app, Engine::Cfst).map_err(|err| err.to_string())?;
    let xray = Component::new(&app, Engine::Xray).map_err(|err| err.to_string())?;
    let root = history_dir(&app).map_err(|err| err.to_string())?;
    probe_task(app, operation_id, move |control| {
        progress.send(probe::Event::Accepted)?;
        probe::resume(
            &id,
            &nodes,
            (&cfst.for_probe(), &xray.for_probe()),
            &root,
            control,
            |event| {
                if progress.send(event).is_err() {
                    control.cancel();
                }
            },
        )
    })
    .await
}

#[tauri::command]
async fn retest_history_cfst(
    app: AppHandle,
    operation_id: String,
    id: String,
    endpoint: std::net::SocketAddr,
    download: bool,
    progress: Channel<probe::RowEvent>,
) -> Result<Option<probe::CfstRowReport>, String> {
    let cfst = Component::new(&app, Engine::Cfst).map_err(|err| err.to_string())?;
    let root = history_dir(&app).map_err(|err| err.to_string())?;
    probe_task(app, operation_id, move |control| {
        progress.send(probe::RowEvent::Accepted)?;
        probe::retest_cfst_history(
            &root,
            &id,
            endpoint,
            download,
            &cfst.for_probe(),
            control,
            |event| {
                if progress.send(event).is_err() {
                    control.cancel();
                }
            },
        )
    })
    .await
}

#[derive(serde::Deserialize)]
struct HistoryXrayRetestRequest {
    id: String,
    endpoint: xray::Endpoint,
    node: usize,
    nodes: String,
    #[serde(default)]
    settings: HashMap<String, String>,
}

#[tauri::command]
async fn retest_history_xray(
    app: AppHandle,
    operation_id: String,
    request: HistoryXrayRetestRequest,
    progress: Channel<probe::RowEvent>,
) -> Result<Option<probe::Row<xray::Endpoint>>, String> {
    let HistoryXrayRetestRequest {
        id,
        endpoint,
        node,
        nodes,
        settings,
    } = request;
    VLESS_NODES
        .check_size(&nodes)
        .map_err(|err| err.to_string())?;
    let component = Component::new(&app, Engine::Xray).map_err(|err| err.to_string())?;
    let root = history_dir(&app).map_err(|err| err.to_string())?;
    let limit = xray::Options::parse(&settings)
        .map_err(|err| err.to_string())?
        .parallel;
    let row = XrayRowKey {
        history_id: id.clone(),
        node,
        endpoint: endpoint.clone(),
    };
    run_probe_task(app, operation_id, Some((row, limit)), move |control| {
        progress.send(probe::RowEvent::Accepted)?;
        probe::retest_xray_history(
            &root,
            probe::HistoryXrayRetest {
                id: &id,
                endpoint,
                node,
                nodes: &nodes,
                settings: &settings,
            },
            &component.for_probe(),
            control,
            |message| {
                if progress.send(message).is_err() {
                    control.cancel();
                }
            },
        )
    })
    .await
}

async fn probe_task<T: Send + 'static>(
    app: AppHandle,
    operation_id: String,
    task: impl FnOnce(&Control) -> process::Result<T> + Send + 'static,
) -> Result<Option<T>, String> {
    run_probe_task(app, operation_id, None, task).await
}

async fn run_probe_task<T: Send + 'static>(
    app: AppHandle,
    operation_id: String,
    xray_row: Option<(XrayRowKey, usize)>,
    task: impl FnOnce(&Control) -> process::Result<T> + Send + 'static,
) -> Result<Option<T>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ProbeState>();
        let mut active = state.active.lock().unwrap();
        if state.exiting.load(Ordering::Relaxed) {
            return Ok(None);
        }
        if active.iter().any(|run| run.id == operation_id) {
            return Err("测速任务已存在".into());
        }
        let row = match xray_row {
            Some((row, limit)) if active.iter().all(|run| run.row.is_some()) => {
                if active.iter().any(|run| run.row.as_ref() == Some(&row)) {
                    return Err("该行正在重测".into());
                }
                if active.len() >= limit {
                    return Err("已达到 Xray 并发上限".into());
                }
                Some(row)
            }
            None if active.is_empty() => None,
            _ => return Err("已有测速正在运行".into()),
        };
        let _engine_files = state
            .engine_files
            .try_read()
            .map_err(|_| "组件正在更新，请稍后测速")?;
        let control = Arc::new(Control::default());
        active.push(ActiveProbe {
            id: operation_id.clone(),
            control: control.clone(),
            row,
        });
        let _run = ActiveRun(&state, operation_id);
        drop(active);

        let result = task(&control);
        match result {
            Ok(value) => Ok(Some(value)),
            Err(err) if control.cancelled() && !err.is::<history::WriteError>() => Ok(None),
            Err(err) => Err(err.to_string()),
        }
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
fn approve_probe(state: State<'_, ProbeState>, operation_id: String) -> Result<(), String> {
    if state
        .active
        .lock()
        .unwrap()
        .iter()
        .any(|run| run.id == operation_id && run.control.approve())
    {
        Ok(())
    } else {
        Err("没有待确认的测速".into())
    }
}

#[tauri::command]
fn stop_probe(state: State<'_, ProbeState>, operation_id: String) -> Result<(), String> {
    if let Some(run) = state
        .active
        .lock()
        .unwrap()
        .iter()
        .find(|run| run.id == operation_id)
    {
        run.control.cancel();
        Ok(())
    } else {
        Err("任务已结束或尚未登记".into())
    }
}

async fn history_task<T: Send + 'static>(
    app: AppHandle,
    task: impl FnOnce(PathBuf) -> process::Result<T> + Send + 'static,
) -> Result<T, String> {
    let root = history_dir(&app).map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || task(root).map_err(|err| err.to_string()))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn list_probe_history(
    app: AppHandle,
    kind: Option<history::Kind>,
) -> Result<Vec<history::Entry>, String> {
    history_task(app, move |root| history::list(&root, kind)).await
}

#[tauri::command]
async fn read_probe_history(
    app: AppHandle,
    id: String,
    kind: Option<history::Kind>,
) -> Result<history::Detail, String> {
    history_task(app, move |root| history::read(&root, &id, kind)).await
}

#[tauri::command]
async fn delete_probe_history(app: AppHandle, id: String) -> Result<(), String> {
    history_task(app, move |root| history::delete(&root, &id)).await
}

#[tauri::command]
async fn delete_xray_result(
    app: AppHandle,
    id: String,
    node: usize,
    endpoint: xray::Endpoint,
) -> Result<Vec<probe::Group>, String> {
    let state_app = app.clone();
    history_task(app, move |root| {
        let state = state_app.state::<ProbeState>();
        let active = state.active.lock().unwrap();
        if !active.is_empty() {
            return Err("请在测速结束后删除结果".into());
        }
        history::delete_xray_result(&root, &id, node, &endpoint)
    })
    .await
}

async fn favorites_task<T: Send + 'static>(
    app: AppHandle,
    task: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ProbeState>();
        let _guard = state.favorites_lock.lock().unwrap();
        task(&dir)
    })
    .await
    .map_err(|err| err.to_string())?
}

#[tauri::command]
async fn load_favorites(app: AppHandle) -> Result<Vec<favorites::FavoriteEntry>, String> {
    favorites_task(app, favorites::load).await
}

#[tauri::command]
async fn upsert_favorites(
    app: AppHandle,
    entries: Vec<favorites::FavoriteEntry>,
) -> Result<Vec<favorites::FavoriteEntry>, String> {
    favorites_task(app, move |dir| favorites::upsert(dir, entries)).await
}

#[tauri::command]
async fn remove_favorites(
    app: AppHandle,
    endpoints: Vec<xray::Endpoint>,
) -> Result<Vec<favorites::FavoriteEntry>, String> {
    favorites_task(app, move |dir| favorites::remove(dir, &endpoints)).await
}

#[tauri::command]
async fn run_favorites_xray(
    app: AppHandle,
    operation_id: String,
    endpoints: Vec<xray::Endpoint>,
    nodes: String,
    settings: HashMap<String, String>,
    progress: Channel<probe::Event>,
) -> Result<Option<Vec<favorites::FavoriteEntry>>, String> {
    VLESS_NODES
        .check_size(&nodes)
        .map_err(|err| err.to_string())?;
    let xray = Component::new(&app, Engine::Xray).map_err(|err| err.to_string())?;
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    let app_handle = app.clone();
    probe_task(app, operation_id, move |control| {
        progress.send(probe::Event::Accepted)?;
        let entries = {
            let state = app_handle.state::<ProbeState>();
            let _guard = state.favorites_lock.lock().unwrap();
            favorites::load(&dir)?
        };
        let by_endpoint = probe::run_favorites_xray(
            &entries,
            &endpoints,
            &nodes,
            &settings,
            &xray.for_probe(),
            control,
            |event| {
                if progress.send(event).is_err() {
                    control.cancel();
                }
            },
            |endpoint, xray_entry| {
                let state = app_handle.state::<ProbeState>();
                let _guard = state.favorites_lock.lock().unwrap();
                favorites::update_xray_row(&dir, endpoint, xray_entry)?;
                Ok(())
            },
        )?;
        let state = app_handle.state::<ProbeState>();
        let _guard = state.favorites_lock.lock().unwrap();
        Ok(favorites::replace_xray_for_endpoints(&dir, &by_endpoint)?)
    })
    .await
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct FavoriteRetestRequest {
    endpoint: xray::Endpoint,
    node_fingerprint: String,
    nodes: String,
    #[serde(default)]
    settings: HashMap<String, String>,
}

#[tauri::command]
async fn retest_favorite(
    app: AppHandle,
    operation_id: String,
    request: FavoriteRetestRequest,
    progress: Channel<probe::RowEvent>,
) -> Result<Option<Vec<favorites::FavoriteEntry>>, String> {
    let FavoriteRetestRequest {
        endpoint,
        node_fingerprint,
        nodes,
        settings,
    } = request;
    VLESS_NODES
        .check_size(&nodes)
        .map_err(|err| err.to_string())?;
    let component = Component::new(&app, Engine::Xray).map_err(|err| err.to_string())?;
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    let app_handle = app.clone();
    probe_task(app, operation_id, move |control| {
        progress.send(probe::RowEvent::Accepted)?;
        let (raw_link, parsed_node) = probe::resolve_favorite_xray_node(&nodes, &node_fingerprint)?;
        let row = probe::retest_favorite_xray(
            endpoint.clone(),
            &raw_link,
            &settings,
            &component.for_probe(),
            control,
            |message| {
                if progress.send(message).is_err() {
                    control.cancel();
                }
            },
        )?;
        let state = app_handle.state::<ProbeState>();
        let _guard = state.favorites_lock.lock().unwrap();
        Ok(favorites::update_xray_row(
            &dir,
            endpoint,
            favorites::FavoriteXray {
                node_fingerprint: parsed_node.fingerprint(),
                node_name: parsed_node.name.clone(),
                row,
            },
        )?)
    })
    .await
}

#[derive(Default)]
struct CloseGate {
    channel: Option<Channel<()>>,
    requested: bool,
}

impl CloseGate {
    fn notify(&mut self) -> bool {
        self.requested = self.channel.as_ref().is_some_and(|tx| tx.send(()).is_ok());
        self.requested
    }
}

#[tauri::command]
fn watch_close(state: State<'_, Mutex<CloseGate>>, channel: Channel<()>) {
    *state.lock().unwrap() = CloseGate {
        channel: Some(channel),
        requested: false,
    };
}

#[tauri::command]
fn finish_close(app: AppHandle, state: State<'_, Mutex<CloseGate>>) -> Result<(), String> {
    let mut gate = state.lock().unwrap();
    if !gate.requested {
        return Err("窗口尚未请求退出".into());
    }
    gate.channel = None;
    drop(gate);
    app.exit(0);
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .manage(ProbeState::default())
        .manage(Mutex::new(CloseGate::default()))
        .manage(UpdateCache::default())
        .invoke_handler(tauri::generate_handler![
            watch_close,
            finish_close,
            config::load_cfst_settings,
            config::save_cfst_settings,
            config::load_xray_settings,
            config::save_xray_settings,
            input_groups::load_cfst_input_groups,
            input_groups::save_cfst_input_groups,
            candidates::import_ip_subscription,
            load_vless_nodes,
            save_vless_nodes,
            load_xray_targets,
            save_xray_targets,
            engine_update,
            check_cfst_candidates,
            run_probe,
            run_xray_probe,
            rerun_xray_probe,
            resume_probe,
            retest_history_cfst,
            retest_history_xray,
            approve_probe,
            stop_probe,
            list_probe_history,
            read_probe_history,
            delete_probe_history,
            delete_xray_result,
            load_favorites,
            upsert_favorites,
            remove_favorites,
            run_favorites_xray,
            retest_favorite
        ])
        .build(tauri::generate_context!())
        .expect("failed to build cftool")
        .run(|app, event| {
            match &event {
                RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::CloseRequested { api, .. },
                    ..
                } if label == "main"
                    && app.state::<Mutex<CloseGate>>().lock().unwrap().notify() =>
                {
                    api.prevent_close()
                }
                RunEvent::ExitRequested { api, .. }
                    if app.state::<Mutex<CloseGate>>().lock().unwrap().notify() =>
                {
                    api.prevent_exit()
                }
                _ => {}
            }
            if let RunEvent::Exit = event {
                let state = app.state::<ProbeState>();
                let active = state.active.lock().unwrap();
                state.exiting.store(true, Ordering::Relaxed);
                for run in active.iter() {
                    run.control.cancel();
                }
                drop(active);
                app.state::<UpdateCache>().shutdown();
                drop(
                    state
                        .finished
                        .wait_while(state.active.lock().unwrap(), |runs| !runs.is_empty()),
                );
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    #[test]
    fn close_gate_waits_for_registered_renderer_before_exit() {
        let mut gate = CloseGate::default();
        assert!(!gate.notify());
        let count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let seen = count.clone();
        gate.channel = Some(Channel::new(move |_| {
            seen.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }));
        assert!(gate.notify());
        assert!(gate.requested);
        assert_eq!(count.load(Ordering::Relaxed), 1);
        gate.channel = None;
        assert!(!gate.notify());
    }

    #[test]
    fn restores_xray_targets_verbatim() {
        let temporary =
            process::PrivateDir::new(std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()))
                .unwrap();
        let dir = temporary.path().join("app-data");
        assert_eq!(XRAY_TARGETS.read(&dir).unwrap(), None);

        let edited = "203.0.113.11:443 # 手动备注\n[2001:db8::1]:8443\n\n";
        XRAY_TARGETS.write(&dir, edited).unwrap();
        assert_eq!(XRAY_TARGETS.read(&dir).unwrap().as_deref(), Some(edited));
        let oversized = "a".repeat(INPUT_LIMIT + 1);
        assert!(XRAY_TARGETS.write(&dir, &oversized).is_err());
        assert_eq!(XRAY_TARGETS.read(&dir).unwrap().as_deref(), Some(edited));

        XRAY_TARGETS.write(&dir, "").unwrap();
        assert_eq!(XRAY_TARGETS.read(&dir).unwrap().as_deref(), Some(""));
        let path = dir.join(XRAY_TARGETS.filename);
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        fs::write(&path, oversized).unwrap();
        assert!(XRAY_TARGETS.read(&dir).is_err());
        fs::write(&path, [0xff]).unwrap();
        assert!(XRAY_TARGETS.read(&dir).is_err());
    }

    #[test]
    fn restores_existing_vless_nodes_and_persists_clearing_them() {
        let temporary =
            process::PrivateDir::new(std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()))
                .unwrap();
        let dir = temporary.path();
        let path = dir.join("nodes.txt");
        assert_eq!(VLESS_NODES.read(dir).unwrap(), None);
        let first = "vless://first.example\nvless://second.example\n";
        fs::write(&path, first).unwrap();
        assert_eq!(VLESS_NODES.read(dir).unwrap().as_deref(), Some(first));
        let second = "vless://third.example";
        VLESS_NODES.write(dir, second).unwrap();
        assert!(
            VLESS_NODES
                .write(dir, &"a".repeat(INPUT_LIMIT + 1))
                .is_err()
        );
        assert_eq!(VLESS_NODES.read(dir).unwrap().as_deref(), Some(second));
        VLESS_NODES.write(dir, "").unwrap();
        assert_eq!(VLESS_NODES.read(dir).unwrap().as_deref(), Some(""));
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);
    }
}
