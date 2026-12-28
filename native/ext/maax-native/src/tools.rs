use anyhow::{Context, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fs, io::ErrorKind, path::Path};
use tempfile::NamedTempFile;

/// Recruitment resources and per-device recognition results in the native profile.
#[module]
pub struct ToolFiles;

#[module]
impl ToolFiles {
    /// Unlike public recruitment, task pickers can use the whole battle catalogue.
    pub async fn operators(theme: String) -> Result<String, String> {
        crate::work(move |root| operators(&crate::active_core(root)?.resource_path, &theme)).await
    }

    /// Client-specific roster for exports, including alternate forms and unowned operators.
    pub async fn roster(core_id: String, client: String) -> Result<String, String> {
        crate::work(move |root| roster(&crate::find_core(root, &core_id)?.resource_path, &client))
            .await
    }

    /// Read only the avatar for a displayed operator, not all catalogue images.
    pub async fn avatar(core_id: String, id: String) -> Result<String, String> {
        crate::work(move |root| {
            Ok(crate::find_core(root, &core_id)?
                .avatar(&id)
                .map(|bytes| format!("data:image/png;base64,{}", STANDARD.encode(bytes))))
        })
        .await
    }

    /// Returns the active core's tag list and bilingual operators as JSON.
    pub async fn recruitment() -> Result<String, String> {
        crate::work(|root| recruitment(&crate::active_core(root)?.root.join("resource"))).await
    }

    /// Returns item names and categories for the active core as JSON.
    pub async fn item_index() -> Result<String, String> {
        crate::work(|root| item_index(&crate::active_core(root)?.root.join("resource"))).await
    }

    /// Reads the latest validated snapshots as JSON, keyed by device ID.
    pub async fn snapshots() -> Result<String, String> {
        crate::work(read_snapshots).await
    }

    /// Atomically replaces the recognition snapshots.
    pub async fn save_snapshots(data: String) -> Result<(), String> {
        crate::work(move |root| save_snapshots(root, &data))
            .await
            .map(|_| ())
    }
}

fn resource(dir: &Path, name: &str) -> anyhow::Result<Value> {
    let bytes = fs::read(dir.join(name)).with_context(|| format!("Reading {name}"))?;
    serde_json::from_slice(&bytes).with_context(|| format!("Invalid {name}"))
}

fn roster(dir: &Path, client: &str) -> anyhow::Result<Vec<Value>> {
    let unavailable = match client {
        "YoStarEN" => "name_en_unavailable",
        "YoStarJP" => "name_jp_unavailable",
        "YoStarKR" => "name_kr_unavailable",
        "txwy" => "name_tw_unavailable",
        _ => "",
    };
    let battle = resource(dir, "battle_data.json")?;
    let mut rows = Vec::new();
    for (id, entry) in battle["chars"]
        .as_object()
        .context("Missing battle catalogue")?
    {
        // MaaWpfGui DataHelper._virtualOperators: reserve and temporary recruits.
        let number = id.split('_').nth(1).and_then(|n| n.parse::<u32>().ok());
        if matches!(number, Some(504..=514 | 600..=618))
            || entry[unavailable] == true
            || !matches!(
                entry["profession"].as_str(),
                Some(
                    "CASTER"
                        | "MEDIC"
                        | "PIONEER"
                        | "SNIPER"
                        | "SPECIAL"
                        | "SUPPORT"
                        | "TANK"
                        | "WARRIOR"
                )
            )
        {
            continue;
        }
        if let Some(name) = entry["name"].as_str().filter(|n| !n.is_empty()) {
            rows.push(
                json!({"id": id, "name": name, "nameEn": entry["name_en"].as_str().unwrap_or(name),
                    "rarity": entry["rarity"].as_u64().unwrap_or(0)}),
            );
        }
    }
    ensure!(!rows.is_empty(), "Empty operator roster");
    Ok(rows)
}

fn operators(dir: &Path, theme: &str) -> anyhow::Result<Vec<Value>> {
    let mut priority = BTreeMap::new();
    if matches!(
        theme,
        "Phantom" | "Mizuki" | "Sami" | "Sarkaz" | "JieGarden" | "BlackFlow"
    ) && let Ok(data) = resource(dir, &format!("roguelike/{theme}/recruitment.json"))
    {
        for group in data["priority"].as_array().into_iter().flatten() {
            for entry in group["opers"].as_array().into_iter().flatten() {
                if entry["is_start"] == true
                    && let Some(name) = entry["name"].as_str()
                {
                    let rank = priority.len();
                    priority.entry(name.trim().to_owned()).or_insert(rank);
                }
            }
        }
    }
    let battle = resource(dir, "battle_data.json")?;
    let mut rows = Vec::new();
    for (id, entry) in battle["chars"]
        .as_object()
        .context("Missing battle catalogue")?
    {
        let Some(name) = entry["name"].as_str().filter(|n| !n.is_empty()) else {
            continue;
        };
        if entry["profession"] == "TRAP" {
            continue;
        }
        let rank = priority.get(name).copied().unwrap_or(usize::MAX);
        let rarity = entry["rarity"].as_u64().unwrap_or(1);
        let order = entry["sortIndex"].as_i64().unwrap_or(0);
        rows.push((
            (rank, std::cmp::Reverse(rarity), order),
            name,
            json!({
                "id": id, "name": name, "nameEn": entry["name_en"].as_str().unwrap_or(""),
                "profession": entry["profession"].as_str().unwrap_or(""),
                "rarity": rarity, "recommended": rank != usize::MAX,
            }),
        ));
    }
    rows.sort_by_key(|(key, _, _)| *key);
    let mut names = std::collections::HashSet::new();
    Ok(rows
        .into_iter()
        .filter(|(_, name, _)| names.insert(*name))
        .map(|(_, _, row)| row)
        .collect())
}

fn recruitment(dir: &Path) -> anyhow::Result<Value> {
    let table = resource(dir, "recruitment.json")?;
    let battle = if dir.join("battle_data.json").try_exists()? {
        resource(dir, "battle_data.json")?
    } else {
        Value::Null
    };
    let mut tags: Vec<&str> = table["tags"]
        .as_object()
        .into_iter()
        .flat_map(|map| map.keys().map(String::as_str))
        .collect();
    let derive_tags = tags.is_empty();
    let mut operators = Vec::new();
    for entry in table["operators"]
        .as_array()
        .context("Missing recruitment operators")?
    {
        let (Some(id), Some(name)) = (entry["id"].as_str(), entry["name"].as_str()) else {
            continue;
        };
        if id.is_empty() || name.is_empty() {
            continue;
        }
        let names: Vec<_> = entry["tags"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        if derive_tags {
            for tag in &names {
                if !tags.contains(tag) {
                    tags.push(tag);
                }
            }
        }
        let rarity = entry["rarity"]
            .as_f64()
            .or_else(|| entry["rarity"].as_str()?.parse().ok())
            .filter(|n| n.is_finite())
            .unwrap_or(1.0)
            .round()
            .max(1.0);
        operators.push(json!({
            "id": id, "name": name,
            "nameEn": battle["chars"][id]["name_en"].as_str().unwrap_or(name),
            "rarity": rarity as u64, "tags": names
        }));
    }
    ensure!(
        !operators.is_empty() && !tags.is_empty(),
        "Empty recruitment.json"
    );
    Ok(json!({"tags": tags, "operators": operators}))
}

fn item_index(dir: &Path) -> anyhow::Result<Value> {
    let table = resource(dir, "item_index.json")?;
    let mut index = serde_json::Map::new();
    for (id, entry) in table.as_object().context("Invalid item index")? {
        index.insert(
            id.clone(),
            json!({
                "name": entry["name"].as_str(),
                "classifyType": entry["classifyType"].as_str(),
            }),
        );
    }
    Ok(Value::Object(index))
}

type Snapshots = BTreeMap<String, DeviceResults>;

#[derive(Serialize, Deserialize)]
struct DeviceResults {
    #[serde(skip_serializing_if = "Option::is_none")]
    operbox: Option<OperatorScan>,
    #[serde(skip_serializing_if = "Option::is_none")]
    depot: Option<DepotScan>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OperatorScan {
    updated_at: u64,
    done: bool,
    entries: Vec<Operator>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Operator {
    id: String,
    name: String,
    name_en: String,
    rarity: u64,
    own: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    elite: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    level: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    potential: Option<u64>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DepotScan {
    updated_at: u64,
    done: bool,
    items: Vec<Item>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    item_id: String,
    name: String,
    count: u64,
    group: String,
}

fn read_snapshots(root: &Path) -> anyhow::Result<Snapshots> {
    let path = root.join("config/tools.json");
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            ensure!(meta.is_file(), "Not a regular tools.json");
            serde_json::from_slice(&fs::read(path)?).context("Invalid tools.json")
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Snapshots::new()),
        Err(e) => Err(e.into()),
    }
}

fn save_snapshots(root: &Path, data: &str) -> anyhow::Result<()> {
    let snapshots: Snapshots = serde_json::from_str(data)?;
    let dir = root.join("config");
    fs::create_dir_all(&dir)?;
    ensure!(
        fs::symlink_metadata(&dir)?.is_dir(),
        "Unsafe config directory"
    );
    let mut file = NamedTempFile::new_in(&dir)?;
    serde_json::to_writer(&mut file, &snapshots)?;
    file.persist(dir.join("tools.json"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roster_filters_client_and_virtual_operators_but_keeps_forms() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        fs::write(
            dir.path().join("battle_data.json"),
            json!({"chars":{
                "a":{"name":"A","profession":"CASTER"},
                "b":{"name":"A","profession":"MEDIC","name_en_unavailable":true},
                "char_504_rguard":{"name":"Reserve","profession":"WARRIOR"},
                "token":{"name":"Token","profession":"TOKEN"}
            }})
            .to_string(),
        )?;
        assert_eq!(roster(dir.path(), "Official")?.len(), 2);
        assert_eq!(
            roster(dir.path(), "YoStarEN")?,
            vec![json!({"id":"a","name":"A","nameEn":"A","rarity":0})]
        );
        Ok(())
    }

    #[test]
    fn starting_operators_follow_theme_priority_then_rarity_and_game_order() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        fs::write(
            dir.path().join("battle_data.json"),
            json!({"chars":{
                "a":{"name":"A","rarity":6,"sortIndex":9},
                "b":{"name":"B","rarity":6,"sortIndex":1},
                "c":{"name":"C","rarity":2},
                "d":{"name":"C","rarity":1},
                "trap":{"name":"Trap","profession":"TRAP"}
            }})
            .to_string(),
        )?;
        let theme = dir.path().join("roguelike/Sami");
        fs::create_dir_all(&theme)?;
        fs::write(
            theme.join("recruitment.json"),
            json!({"priority":[{"opers":[
                {"name":"A"},{"name":"C","is_start":true}
            ]}]})
            .to_string(),
        )?;
        let rows = operators(dir.path(), "Sami")?;
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["id"], "c");
        assert_eq!(rows[0]["recommended"], true);
        assert_eq!(rows[1]["id"], "b");
        assert_eq!(operators(dir.path(), "Phantom")?[0]["id"], "b");
        Ok(())
    }

    #[test]
    fn recruitment_uses_core_tags_and_optional_english_names() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("recruitment.json");
        fs::write(&path, json!({"operators":[{"id":"a","name":"银灰","tags":["输出","输出",5],"rarity":6.4},{}]}).to_string())?;
        let first = recruitment(dir.path())?;
        assert_eq!(first["tags"], json!(["输出"]));
        assert_eq!(first["operators"][0]["nameEn"], "银灰");
        assert_eq!(first["operators"][0]["rarity"], 6);
        fs::write(
            &path,
            json!({"operators": first["operators"], "tags":{"近卫干员":{}}}).to_string(),
        )?;
        fs::write(
            dir.path().join("battle_data.json"),
            r#"{"chars":{"a":{"name_en":"SilverAsh"}}}"#,
        )?;
        let data = recruitment(dir.path())?;
        assert_eq!(data["operators"][0]["nameEn"], "SilverAsh");
        assert_eq!(data["tags"], json!(["近卫干员"]));
        fs::write(path, "{")?;
        assert!(recruitment(dir.path()).is_err());
        Ok(())
    }

    #[test]
    fn depot_index_only_exposes_item_metadata() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        fs::write(
            dir.path().join("item_index.json"),
            r#"{"42":{"name":"装置","classifyType":"MATERIAL","unused":1}}"#,
        )?;
        let index = item_index(dir.path())?;
        assert_eq!(
            index["42"],
            json!({"name":"装置","classifyType":"MATERIAL"})
        );
        Ok(())
    }

    #[test]
    fn invalid_update_preserves_both_devices_and_previous_scans() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        assert!(read_snapshots(root)?.is_empty());
        let data = json!({
            "one": {
                "operbox":{"updatedAt":1,"done":true,"entries":[{"id":"a","name":"银灰","nameEn":"SilverAsh","rarity":6,"own":true}]},
                "depot":{"updatedAt":2,"done":false,"items":[{"itemId":"42","name":"装置","count":1,"group":"MATERIAL"}]}
            },
            "two":{"operbox":{"updatedAt":3,"done":true,"entries":[]}}
        });
        save_snapshots(root, "{}")?;
        save_snapshots(root, &data.to_string())?;
        assert!(save_snapshots(root, r#"{"one":{"depot":false}}"#).is_err());
        assert_eq!(serde_json::to_value(read_snapshots(root)?)?, data);
        Ok(())
    }
}
