use crate::StoredInput;
use serde_json::{Map, Value};
use std::{
    fs::{self, OpenOptions},
    os::unix::fs::OpenOptionsExt,
    path::Path,
};
use tauri::{AppHandle, Manager};

type Config = Map<String, Value>;
const CONFIG: StoredInput = StoredInput {
    filename: "config.json",
    label: "config.json",
};

fn read_config(dir: &Path) -> Result<Config, String> {
    let Some(text) = CONFIG.read(dir).map_err(|err| err.to_string())? else {
        return Ok(Config::new());
    };
    serde_json::from_str(&text).map_err(|err| format!("config.json 格式无效：{err}"))
}

fn section<'a>(config: &'a Config, key: &str) -> Result<Option<&'a Config>, String> {
    config
        .get(key)
        .map(|value| {
            value
                .as_object()
                .ok_or_else(|| format!("config.json 的 {key} 配置格式无效"))
        })
        .transpose()
}

fn write_section(dir: &Path, key: &str, settings: Config) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    // Lock a stable path; CONFIG.write replaces the config file itself.
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .mode(0o600)
        .open(dir.join(".config.lock"))
        .map_err(|err| err.to_string())?;
    lock.lock().map_err(|err| err.to_string())?;
    let mut config = read_config(dir)?;
    section(&config, key)?;
    config.insert(key.into(), Value::Object(settings));
    let text = serde_json::to_string_pretty(&config).map_err(|err| err.to_string())? + "\n";
    CONFIG.write(dir, &text).map_err(|err| err.to_string())
}

async fn config_task<T: Send + 'static>(
    app: AppHandle,
    task: impl FnOnce(&Path) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || task(&dir))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn load_cfst_settings(app: AppHandle) -> Result<Option<Config>, String> {
    config_task(app, |dir| Ok(section(&read_config(dir)?, "cfst")?.cloned())).await
}

#[tauri::command]
pub async fn save_cfst_settings(app: AppHandle, settings: String) -> Result<(), String> {
    CONFIG
        .check_size(&settings)
        .map_err(|err| err.to_string())?;
    config_task(app, move |dir| {
        let settings = serde_json::from_str(&settings).map_err(|_| "CFST 参数格式无效")?;
        write_section(dir, "cfst", settings)
    })
    .await
}

#[tauri::command]
pub async fn load_xray_settings(app: AppHandle) -> Result<Option<Config>, String> {
    config_task(app, |dir| Ok(section(&read_config(dir)?, "xray")?.cloned())).await
}

#[tauri::command]
pub async fn save_xray_settings(app: AppHandle, settings: String) -> Result<(), String> {
    CONFIG
        .check_size(&settings)
        .map_err(|err| err.to_string())?;
    config_task(app, move |dir| {
        let settings = serde_json::from_str(&settings).map_err(|_| "Xray 参数格式无效")?;
        write_section(dir, "xray", settings)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::PrivateDir;
    use std::{os::unix::fs::PermissionsExt, sync::Barrier};

    #[test]
    fn persists_cfst_and_xray_settings_without_overwriting_other_sections() {
        let temporary =
            PrivateDir::new(std::env::temp_dir().join(uuid::Uuid::new_v4().to_string())).unwrap();
        let dir = temporary.path();
        let path = dir.join(CONFIG.filename);
        assert!(
            section(&read_config(dir).unwrap(), "cfst")
                .unwrap()
                .is_none()
        );
        assert!(
            section(&read_config(dir).unwrap(), "xray")
                .unwrap()
                .is_none()
        );

        fs::write(&path, r#"{"future":{"key":true}}"#).unwrap();
        let first = serde_json::from_str(r#"{"mode":"http","n":42,"tp":null}"#).unwrap();
        write_section(dir, "cfst", first).unwrap();
        let second: Config = serde_json::from_str(r#"{"mode":"tcp","n":100,"tp":null}"#).unwrap();
        let xray: Config =
            serde_json::from_str(r#"{"rounds":5,"timeout":10,"parallel":6}"#).unwrap();
        let start = Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| {
                start.wait();
                write_section(dir, "cfst", second.clone()).unwrap();
            });
            start.wait();
            write_section(dir, "xray", xray.clone()).unwrap();
        });
        let config = read_config(dir).unwrap();
        assert_eq!(section(&config, "cfst").unwrap(), Some(&second));
        assert_eq!(section(&config, "xray").unwrap(), Some(&xray));
        assert_eq!(config["future"]["key"], true);
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        for corrupt in ["{", r#"{"cfst":null}"#, "[]"] {
            fs::write(&path, corrupt).unwrap();
            assert!(write_section(dir, "cfst", second.clone()).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), corrupt);
        }
    }
}
