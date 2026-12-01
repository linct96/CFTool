use crate::{check_cfst_input_size, write_atomic};
use serde::{Deserialize, Serialize};
use std::{collections::HashSet, fs, io, path::Path};
use tauri::{AppHandle, Manager};

const GROUPS_FILE: &str = "cfst-input-groups.json";

#[derive(Deserialize, Serialize)]
struct Group {
    id: String,
    name: String,
    ips: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputGroups {
    active_id: String,
    groups: Vec<Group>,
}

impl InputGroups {
    fn validate(&self) -> Result<(), String> {
        let mut ids = HashSet::new();
        let mut names = HashSet::new();
        for group in &self.groups {
            let name = group.name.trim();
            if group.id.is_empty() || !ids.insert(group.id.as_str()) {
                return Err("输入组编号无效或重复".into());
            }
            if name.is_empty() || !names.insert(name) {
                return Err("输入组名称为空或重复".into());
            }
            if name.encode_utf16().count() > 80 {
                return Err("输入组名称最多 80 个字符".into());
            }
            check_cfst_input_size(&group.ips).map_err(|err| err.to_string())?;
        }
        if !ids.contains(self.active_id.as_str()) {
            return Err("当前输入组不存在".into());
        }
        Ok(())
    }
}

fn load(dir: &Path) -> Result<InputGroups, String> {
    match fs::read_to_string(dir.join(GROUPS_FILE)) {
        Ok(text) => {
            let groups: InputGroups = serde_json::from_str(&text).map_err(|err| err.to_string())?;
            groups.validate()?;
            return Ok(groups);
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {}
        Err(err) => return Err(err.to_string()),
    }
    Ok(InputGroups {
        active_id: "default".into(),
        groups: vec![Group {
            id: "default".into(),
            name: "默认组".into(),
            ips: String::new(),
        }],
    })
}

fn save(dir: &Path, groups: &InputGroups) -> Result<(), String> {
    groups.validate()?;
    let text = serde_json::to_string(groups).map_err(|err| err.to_string())?;
    write_atomic(dir, GROUPS_FILE, &text).map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn load_cfst_input_groups(app: AppHandle) -> Result<InputGroups, String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || load(&dir))
        .await
        .map_err(|err| err.to_string())?
}

#[tauri::command]
pub async fn save_cfst_input_groups(app: AppHandle, groups: InputGroups) -> Result<(), String> {
    let dir = app.path().app_data_dir().map_err(|err| err.to_string())?;
    tauri::async_runtime::spawn_blocking(move || save(&dir, &groups))
        .await
        .map_err(|err| err.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cfst_input_groups_start_empty_and_persist_selection_and_copies() {
        let temp = crate::process::PrivateDir::new(
            std::env::temp_dir().join(uuid::Uuid::new_v4().to_string()),
        )
        .unwrap();
        let dir = temp.path();
        let mut stored = load(dir).unwrap();
        assert_eq!(stored.active_id, "default");
        assert_eq!(stored.groups[0].name, "默认组");
        assert!(stored.groups[0].ips.is_empty());

        let original = "\u{feff}# 手工选址\r\n1.1.1.1:443  # 原备注\r\n\r\n";
        stored.groups[0].ips = original.into();
        stored.groups.push(Group {
            id: "second".into(),
            name: "另一组".into(),
            ips: "8.8.8.8 # 另一组备注\n".into(),
        });
        stored.active_id = "second".into();
        save(dir, &stored).unwrap();

        let mut reopened = load(dir).unwrap();
        assert_eq!(reopened.active_id, "second");
        assert_eq!(reopened.groups[1].ips, "8.8.8.8 # 另一组备注\n");
        assert_eq!(reopened.groups[0].ips, original);
        reopened.active_id = "default".into();
        save(dir, &reopened).unwrap();
        let mut reopened = load(dir).unwrap();
        assert_eq!(reopened.active_id, "default");
        reopened.groups.push(Group {
            id: "copy".into(),
            name: "默认组副本".into(),
            ips: reopened.groups[0].ips.clone(),
        });
        reopened.active_id = "copy".into();
        save(dir, &reopened).unwrap();

        let mut reopened = load(dir).unwrap();
        assert_eq!(reopened.active_id, "copy");
        assert_eq!(reopened.groups[2].ips, original);
        assert_eq!(reopened.groups[0].ips, original);
        assert_eq!(fs::read_dir(dir).unwrap().count(), 1);

        reopened.groups[0].ips = "a".repeat(10 * crate::MIB);
        reopened.validate().unwrap();
        reopened.groups[0].ips.push('a');
        assert_eq!(reopened.validate().unwrap_err(), "IP 列表超过 10 MB");
    }
}
