use crate::{
    probe::Row,
    process::{PrivateDir, private_file_options},
    xray::Endpoint,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{self, Read, Write},
    path::Path,
};
use uuid::Uuid;

const VERSION: u32 = 1;
const FAVORITES_LIMIT: usize = 4 * 1024 * 1024;
const FILENAME: &str = "favorites.json";

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteXray {
    pub node_fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_name: Option<String>,
    pub row: Row<Endpoint>,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteEntry {
    pub endpoint: Endpoint,
    #[serde(default)]
    pub notes: Vec<String>,
    #[serde(default)]
    pub xray: Vec<FavoriteXray>,
    pub saved_at: i64,
}

#[derive(Deserialize, Serialize)]
struct FavoritesFile {
    version: u32,
    #[serde(default)]
    items: Vec<FavoriteEntry>,
}

pub fn load(dir: &Path) -> Result<Vec<FavoriteEntry>, String> {
    let file = match fs::File::open(dir.join(FILENAME)) {
        Ok(file) => file,
        Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(err.to_string()),
    };
    let mut text = String::new();
    file.take(FAVORITES_LIMIT as u64 + 1)
        .read_to_string(&mut text)
        .map_err(|err| err.to_string())?;
    if text.len() > FAVORITES_LIMIT {
        return Err("favorites.json 超过 4 MB".into());
    }
    let parsed: FavoritesFile =
        serde_json::from_str(&text).map_err(|err| format!("favorites.json 格式无效：{err}"))?;
    if parsed.version != VERSION {
        return Err(format!("favorites.json 版本不受支持（{}）", parsed.version));
    }
    Ok(parsed.items)
}

pub fn save(dir: &Path, items: &[FavoriteEntry]) -> Result<(), String> {
    let payload = serde_json::to_string_pretty(&FavoritesFile {
        version: VERSION,
        items: items.to_vec(),
    })
    .map_err(|err| err.to_string())?
        + "\n";
    if payload.len() > FAVORITES_LIMIT {
        return Err("favorites.json 超过 4 MB".into());
    }
    fs::create_dir_all(dir).map_err(|err| err.to_string())?;
    let temporary = PrivateDir::new(dir.join(format!(".write-{}", Uuid::new_v4())))
        .map_err(|err| err.to_string())?;
    let path = temporary.path().join(FILENAME);
    let mut file = private_file_options()
        .create_new(true)
        .write(true)
        .open(&path)
        .map_err(|err| err.to_string())?;
    file.write_all(payload.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|err| err.to_string())?;
    drop(file);
    fs::rename(path, dir.join(FILENAME)).map_err(|err| err.to_string())
}

fn merge_entry(existing: &mut FavoriteEntry, incoming: FavoriteEntry) {
    if !incoming.notes.is_empty() {
        existing.notes = incoming.notes;
    }
    if !incoming.xray.is_empty() {
        existing.xray = incoming.xray;
    }
    existing.saved_at = incoming.saved_at;
}

pub fn upsert(dir: &Path, incoming: Vec<FavoriteEntry>) -> Result<Vec<FavoriteEntry>, String> {
    let mut items = load(dir)?;
    let mut prepended = Vec::new();
    let mut seen_new = BTreeSet::new();

    for entry in incoming {
        if let Some(existing) = items
            .iter_mut()
            .find(|item| item.endpoint == entry.endpoint)
        {
            merge_entry(existing, entry);
        } else if seen_new.insert(entry.endpoint.clone()) {
            prepended.push(entry);
        } else if let Some(pending) = prepended
            .iter_mut()
            .find(|item| item.endpoint == entry.endpoint)
        {
            merge_entry(pending, entry);
        }
    }

    if !prepended.is_empty() {
        prepended.extend(items);
        items = prepended;
    }

    save(dir, &items)?;
    Ok(items)
}

pub fn remove(dir: &Path, endpoints: &[Endpoint]) -> Result<Vec<FavoriteEntry>, String> {
    let mut items = load(dir)?;
    if endpoints.is_empty() {
        return Ok(items);
    }
    let targets: BTreeSet<&Endpoint> = endpoints.iter().collect();
    let before = items.len();
    items.retain(|entry| !targets.contains(&entry.endpoint));
    if items.len() != before {
        save(dir, &items)?;
    }
    Ok(items)
}

pub fn update_xray_row(
    dir: &Path,
    endpoint: Endpoint,
    xray_entry: FavoriteXray,
) -> Result<Vec<FavoriteEntry>, String> {
    let mut items = load(dir)?;
    let Some(entry) = items.iter_mut().find(|item| item.endpoint == endpoint) else {
        return Ok(items);
    };

    let matched = entry
        .xray
        .iter_mut()
        .find(|slot| slot.node_fingerprint == xray_entry.node_fingerprint);

    if let Some(slot) = matched {
        *slot = xray_entry;
    } else {
        entry.xray.push(xray_entry);
    }

    save(dir, &items)?;
    Ok(items)
}

pub fn replace_xray_for_endpoints(
    dir: &Path,
    results: &BTreeMap<Endpoint, Vec<FavoriteXray>>,
) -> Result<Vec<FavoriteEntry>, String> {
    let mut items = load(dir)?;
    if results.is_empty() {
        return Ok(items);
    }
    let mut changed = false;
    for entry in &mut items {
        if let Some(xray_list) = results.get(&entry.endpoint) {
            entry.xray = xray_list.clone();
            changed = true;
        }
    }
    if changed {
        save(dir, &items)?;
    }
    Ok(items)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::PermissionsExt;

    fn sample_row(endpoint: Endpoint, latency: f64) -> Row<Endpoint> {
        Row {
            endpoint,
            sent: 3,
            received: 3,
            loss: 0.0,
            latency: Some(latency),
            latency_min: Some(latency - 2.0),
            latency_max: Some(latency + 2.0),
            speed: None,
            colo: None,
            notes: vec!["HK".into()],
        }
    }

    #[test]
    fn persists_upserts_and_protects_corrupt_favorites() {
        let temporary =
            PrivateDir::new(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let dir = temporary.path();
        let path = dir.join(FILENAME);
        assert!(load(dir).unwrap().is_empty());

        let ep1: Endpoint = "1.1.1.1:443".to_owned().try_into().unwrap();
        let ep2: Endpoint = "edge.example:8443".to_owned().try_into().unwrap();

        let items = upsert(
            dir,
            vec![
                FavoriteEntry {
                    endpoint: ep1.clone(),
                    notes: vec!["CF1".into()],
                    xray: vec![FavoriteXray {
                        node_fingerprint: "fp-a".into(),
                        node_name: Some("HK".into()),
                        row: sample_row(ep1.clone(), 40.0),
                    }],
                    saved_at: 100,
                },
                FavoriteEntry {
                    endpoint: ep2.clone(),
                    notes: vec!["Domain".into()],
                    xray: Vec::new(),
                    saved_at: 101,
                },
            ],
        )
        .unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].endpoint, ep1);
        assert_eq!(items[1].endpoint, ep2);
        #[cfg(unix)]
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );

        let with_xray = update_xray_row(
            dir,
            ep2.clone(),
            FavoriteXray {
                node_fingerprint: "fp-a".into(),
                node_name: Some("HK".into()),
                row: sample_row(ep2.clone(), 45.0),
            },
        )
        .unwrap();
        assert_eq!(with_xray[1].xray.len(), 1);

        // Upsert ep1 without xray preserves existing xray.
        let merged = upsert(
            dir,
            vec![FavoriteEntry {
                endpoint: ep1.clone(),
                notes: Vec::new(),
                xray: Vec::new(),
                saved_at: 200,
            }],
        )
        .unwrap();
        assert_eq!(merged[0].notes, vec!["CF1"]);
        assert_eq!(merged[0].xray.len(), 1);

        let remaining = remove(dir, &[ep1]).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].endpoint, ep2);

        for corrupt in ["{", r#"{"version":2,"items":[]}"#, "[]"] {
            fs::write(&path, corrupt).unwrap();
            assert!(load(dir).is_err());
            assert!(upsert(dir, Vec::new()).is_err());
            assert_eq!(fs::read_to_string(&path).unwrap(), corrupt);
        }
    }
}
