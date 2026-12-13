use std::{
    collections::{HashSet, hash_map::DefaultHasher},
    fs,
    hash::{Hash, Hasher},
    io::{ErrorKind, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, ensure};
use nsh_core::{
    file_dialog::{FileFilter, OpenDialog},
    prelude::*,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const LIMIT: usize = 4 * 1024 * 1024;

/// Standalone Copilot batch and immutable assignment files in the native profile.
#[module]
pub struct CopilotFiles;

#[module]
impl CopilotFiles {
    /// Returns the validated batch as JSON, or null on first use.
    pub async fn load() -> Result<String, String> {
        in_profile(|dir| {
            let path = dir.join("setup.json");
            if !path.try_exists()? {
                return Ok("null".into());
            }
            ensure!(
                fs::symlink_metadata(dir)?.is_dir() && fs::symlink_metadata(&path)?.is_file(),
                "Invalid Copilot setup path"
            );
            let file = fs::File::open(path)?;
            let mut raw = String::new();
            file.take(LIMIT as u64 + 1).read_to_string(&mut raw)?;
            checked_setup(dir, &raw)
        })
        .await
    }

    /// Validates a batch before atomically replacing the saved setup.
    pub async fn save(setup: String) -> Result<(), String> {
        in_profile(move |dir| {
            let raw = checked_setup(dir, &setup)?;
            atomic_write(dir, "setup.json", &raw)?;
            Ok(())
        })
        .await
    }

    /// Imports only files selected in the system dialog. Never treat their contents as links.
    pub async fn pick() -> Result<String, String> {
        let dialog = OpenDialog::files()
            .multiple(true)
            .filter(FileFilter::new("JSON", ["json"]));
        let paths = pick_paths(dialog).await?.unwrap_or_default();
        in_profile(move |dir| {
            ensure!(paths.len() <= 100, "Select at most 100 assignments");
            let mut files = Vec::new();
            for path in paths {
                ensure!(path.is_file(), "Expected an assignment file");
                let mut raw = String::new();
                fs::File::open(path)?
                    .take(LIMIT as u64 + 1)
                    .read_to_string(&mut raw)?;
                ensure!(raw.len() <= LIMIT, "Assignment exceeds 4 MiB");
                files.push(import(dir, 0, raw.trim_start_matches('\u{feff}'))?);
            }
            Ok(serde_json::to_string(&files)?)
        })
        .await
    }

    /// Imports pasted JSON, a numeric code or a supported HTTPS PRTS link.
    pub async fn resolve(input: String) -> Result<String, String> {
        in_profile(move |dir| {
            let input = input.trim_start_matches('\u{feff}').trim();
            let mut files = vec![];
            if input.starts_with('{') {
                files.push(import(dir, 0, input)?);
            } else {
                let (set, id) = reference(input)?;
                let ids = if set {
                    let data = request(&format!("/set/get?id={id}"), &[])?;
                    let ids: Vec<u64> = serde_json::from_value(data["copilot_ids"].clone())?;
                    ensure!((1..=100).contains(&ids.len()), "Expected 1–100 assignments");
                    ids
                } else {
                    vec![id]
                };
                for id in ids {
                    check_id(id)?;
                    let data = request(&format!("/copilot/get/{id}"), &[])?;
                    let raw = data["content"].as_str().context("Missing PRTS content")?;
                    files.push(import(dir, id, raw)?);
                }
            }
            Ok(serde_json::to_string(&files)?)
        })
        .await
    }

    /// Searches one page of public PRTS assignments by stage.
    pub async fn search(stage: String, page: u32) -> Result<String, String> {
        in_profile(move |_| {
            ensure!(stage.len() <= 256 && page > 0, "Invalid search");
            let data = request(
                "/copilot/query",
                &[
                    ("level_keyword", stage.trim()),
                    ("page", &page.to_string()),
                    ("limit", "10"),
                    ("orderBy", "hot"),
                    ("desc", "true"),
                    ("language", "zh"),
                ],
            )?;
            let rows = data["data"].as_array().context("Invalid PRTS results")?;
            let items: Vec<_> = rows
                .iter()
                .filter_map(|row| {
                    let id = row["id"].as_u64()?;
                    check_id(id).ok()?;
                    let mut info = describe(id, row["content"].as_str()?).ok()?;
                    info["uploader"] = json!(row["uploader"].as_str().unwrap_or_default());
                    Some(info)
                })
                .collect();
            Ok(json!({"items":items, "hasNext":data["has_next"] == true}).to_string())
        })
        .await
    }
}

async fn in_profile<T: Send + 'static>(
    work: impl FnOnce(&Path) -> Result<T> + Send + 'static,
) -> Result<T, String> {
    let root = crate::profile_dir()?;
    blocking(move || work(&maax_cores::asset_path(&root, "copilot")?))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

#[derive(Serialize, Deserialize)]
struct Setup {
    items: Vec<Item>,
    options: Options,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Item {
    id: String,
    copilot_id: u64,
    filename: PathBuf,
    stage: String,
    title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<Kind>,
    #[serde(skip_serializing_if = "Option::is_none")]
    modes: Option<Modes>,
    #[serde(skip_serializing_if = "Option::is_none")]
    is_raid: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    enabled: Option<bool>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Normal,
    Sss,
    Paradox,
}

#[derive(Serialize, Deserialize)]
struct Modes {
    normal: bool,
    raid: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Options {
    formation: bool,
    add_trust: bool,
    ignore_requirements: bool,
    use_sanity_potion: bool,
    support_unit_usage: u8,
    loop_times: u8,
    formation_index: u8,
}

fn checked_setup(dir: &Path, raw: &str) -> Result<String> {
    ensure!(raw.len() <= LIMIT, "Batch too large");
    let setup: Setup = serde_json::from_str(raw)?;
    let options = &setup.options;
    ensure!(
        options.support_unit_usage <= 3
            && (1..=99).contains(&options.loop_times)
            && options.formation_index <= 4,
        "Invalid Copilot options"
    );
    let mut ids = HashSet::new();
    for item in &setup.items {
        ensure!(
            !item.id.is_empty() && ids.insert(&item.id),
            "Invalid assignment ID"
        );
        let name = item
            .filename
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        ensure!(
            item.filename.parent() == Some(dir)
                && name.starts_with("assignment-")
                && name.ends_with(".json")
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.')),
            "Invalid assignment path"
        );
        // A missing file can still be removed in the editor, but a link must
        // never let a saved batch lead MaaCore outside the managed directory.
        match fs::symlink_metadata(&item.filename) {
            Ok(metadata) => ensure!(metadata.is_file(), "Invalid assignment file"),
            Err(e) if e.kind() == ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(serde_json::to_string(&setup)?)
}

fn atomic_write(dir: &Path, name: &str, raw: &str) -> Result<PathBuf> {
    fs::create_dir_all(dir)?;
    ensure!(
        !fs::symlink_metadata(dir)?.file_type().is_symlink(),
        "Invalid Copilot directory"
    );
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.write_all(raw.as_bytes())?;
    temp.as_file().sync_all()?;
    let path = dir.join(name);
    temp.persist(&path)?;
    Ok(path)
}

fn describe(id: u64, raw: &str) -> Result<Value> {
    ensure!(raw.len() <= LIMIT, "Assignment exceeds 4 MiB");
    let content: Value = serde_json::from_str(raw)?;
    let stage = content["stage_name"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .context("Missing stage_name")?;
    let title = content["doc"]["title"]
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(stage);
    ensure!(
        stage.len() <= 512 && title.len() <= 4096,
        "Assignment title or stage too long"
    );
    Ok(
        json!({"copilotId":id, "stage":stage, "title":title, "sss":content["type"]=="SSS",
        "difficulty":content["difficulty"].as_u64().unwrap_or_default()}),
    )
}

fn import(dir: &Path, id: u64, raw: &str) -> Result<Value> {
    let mut info = describe(id, raw)?;
    // A failed set import must not change files used by the current batch.
    let mut hash = DefaultHasher::new();
    raw.hash(&mut hash);
    let name = format!("assignment-{id}-{:016x}.json", hash.finish());
    info["filename"] = json!(atomic_write(dir, &name, raw)?);
    Ok(info)
}

fn check_id(id: u64) -> Result<()> {
    ensure!((1..=9_007_199_254_740_991).contains(&id), "Invalid PRTS ID");
    Ok(())
}

fn reference(input: &str) -> Result<(bool, u64)> {
    // Parse identifiers only. Never issue a request to a pasted URL.
    let input = input
        .strip_prefix("https://prts.plus/")
        .or_else(|| input.strip_prefix("https://prts.maa.plus/"))
        .map(|s| {
            s.strip_prefix("#/")
                .unwrap_or(s)
                .split(['?', '#'])
                .next()
                .unwrap_or_default()
                .trim_end_matches('/')
        })
        .unwrap_or(input);
    let (set, digits) = if let Some(rest) = input
        .strip_prefix("set/")
        .or_else(|| input.strip_prefix("s/"))
    {
        (true, rest)
    } else if let Some(rest) = input.strip_prefix("copilot/") {
        (false, rest)
    } else if let Some(rest) = input.strip_prefix(['s', 'S']) {
        (true, rest)
    } else {
        (false, input)
    };
    ensure!(
        digits.bytes().all(|b| b.is_ascii_digit()),
        "Expected a PRTS code or HTTPS link"
    );
    let id = digits.parse()?;
    check_id(id)?;
    Ok((set, id))
}

fn request(path: &str, query: &[(&str, &str)]) -> Result<Value> {
    // Serialize requests and leave the same minimum gap as the desktop client.
    static LAST: Mutex<Option<Instant>> = Mutex::new(None);
    let mut last = LAST.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(start) = *last {
        std::thread::sleep(Duration::from_millis(750).saturating_sub(start.elapsed()));
    }
    *last = Some(Instant::now());
    let agent: ureq::Agent = ureq::Agent::config_builder()
        .max_redirects(0)
        .timeout_global(Some(Duration::from_secs(20)))
        .build()
        .into();
    let mut req = agent.get(format!("https://prts.maa.plus{path}"));
    for &(key, value) in query {
        req = req.query(key, value);
    }
    let mut response = req.call()?;
    ensure!(
        response.status().is_success(),
        "PRTS HTTP {}",
        response.status()
    );
    let raw = response
        .body_mut()
        .with_config()
        .limit(8 * 1024 * 1024)
        .read_to_string()?;
    let mut body: Value = serde_json::from_str(&raw)?;
    ensure!(
        body["status_code"].as_u64().unwrap_or_default() < 400 && body["data"].is_object(),
        "PRTS: {}",
        body["message"].as_str().unwrap_or("Invalid response")
    );
    Ok(body["data"].take())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_recognized_references() {
        for text in [
            "12",
            "https://prts.plus/copilot/12",
            "https://prts.plus/#/copilot/12?x=y",
        ] {
            assert_eq!(reference(text).unwrap(), (false, 12));
        }
        for text in ["s12", "https://prts.plus/set/12"] {
            assert_eq!(reference(text).unwrap(), (true, 12));
        }
        for text in [
            "0",
            "-1",
            "1.2",
            "9007199254740992",
            "prts://12",
            "http://prts.plus/copilot/12",
            "https://prts.plus.evil/copilot/12",
            "https://prts.plus/copilot/12/../3",
        ] {
            assert!(reference(text).is_err());
        }
    }

    #[test]
    fn import_and_replace_preserve_valid_files() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let dir = temp.path();
        let raw = r#"{"stage_name":"lt_1","type":"SSS","doc":{"title":"Test"}}"#;
        let info = import(dir, 7, raw)?;
        assert_eq!(info["title"], "Test");
        assert_eq!(info["sss"], true);
        assert!(import(dir, 7, "{}").is_err());
        let revised = import(dir, 7, r#"{"stage_name":"lt_2"}"#)?;
        assert_ne!(info["filename"], revised["filename"]);
        assert_eq!(fs::read_to_string(info["filename"].as_str().unwrap())?, raw);
        let mut setup = json!({"items":[{"id":"a","copilotId":7,"filename":info["filename"],"kind":"sss","stage":"lt_1","title":"Test"}],
            "options":{"formation":true,"addTrust":false,"ignoreRequirements":false,"useSanityPotion":false,"supportUnitUsage":0,"loopTimes":1,"formationIndex":0}});
        let path = atomic_write(dir, "setup.json", &checked_setup(dir, &setup.to_string())?)?;
        setup["options"]["loopTimes"] = json!(2);
        atomic_write(dir, "setup.json", &checked_setup(dir, &setup.to_string())?)?;
        assert_eq!(
            serde_json::from_str::<Value>(&fs::read_to_string(path)?)?,
            setup
        );
        setup["options"]["loopTimes"] = json!(0);
        assert!(checked_setup(dir, &setup.to_string()).is_err());
        setup["options"]["loopTimes"] = json!(1);
        setup["items"][0]["filename"] = json!(dir.join("../assignment-other.json"));
        assert!(checked_setup(dir, &setup.to_string()).is_err());
        Ok(())
    }
}
