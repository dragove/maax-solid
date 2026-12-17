//! Local exports and portable plans. Only system dialogs choose file destinations.
use std::{
    fs::{self, File},
    io::{Read, Write},
    path::Path,
};

use anyhow::{Context, Result, ensure};
use maax_profile::{Plan, Task};
use nsh_core::{
    file_dialog::{FileFilter, OpenDialog, SaveDialog},
    prelude::*,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tempfile::NamedTempFile;

const MAX_PLAN: u64 = 16 * 1024 * 1024;

/// Local diagnostics and portable task plans.
#[module]
pub struct Exports;

#[module]
impl Exports {
    /// Save formatted logs or a local diagnostics folder. Cancellation returns an empty path.
    pub async fn logs(logs: String, diagnostics: bool) -> Result<String, String> {
        let version = app_info()
            .and_then(|info| info.version)
            .unwrap_or_else(|| env!("CARGO_PKG_VERSION").into());
        let generated = maax_profile::export_timestamp();
        let stamp = generated[..19].replace(':', "-");
        if diagnostics {
            let Some(parent) = pick_paths(OpenDialog::folders())
                .await?
                .and_then(|v| v.into_iter().next())
            else {
                return Ok(String::new());
            };
            let root = crate::profile_dir()?;
            let tools = crate::tools::ToolFiles::snapshots().await?;
            let copilot = crate::copilot::CopilotFiles::load().await?;
            return run(move || {
                let bundle = Bundle {
                    version: &version,
                    generated: &generated,
                    logs: &logs,
                    tools: &tools,
                    copilot: &copilot,
                };
                bundle.write(&root, &parent)
            })
            .await;
        }
        let filter = FileFilter::new("Log", ["log", "txt"]);
        let dialog = SaveDialog::new()
            .file_name(format!("maax-logs-{stamp}.log"))
            .filter(filter.clone());
        let Some(path) = pick_save_path(dialog).await? else {
            return Ok(String::new());
        };
        run(move || {
            let text = format!("# Maax {version} logs\n# Exported {generated}\n\n{logs}");
            save(&path, &filter, text.as_bytes())
        })
        .await
    }

    /// Save a WPF-compatible roster with a UTF-8 BOM, or return an empty path on cancellation.
    pub async fn oper_box(extension: String, content: String) -> Result<String, String> {
        let label = match extension.as_str() {
            "json" => "JSON",
            "md" => "Markdown",
            "csv" => "CSV",
            _ => return Err("Unknown roster format".into()),
        };
        let filter = FileFilter::new(label, [extension.as_str()]);
        let dialog = SaveDialog::new()
            .file_name(format!("Arknights_OperBox_Export.{extension}"))
            .filter(filter.clone());
        let Some(path) = pick_save_path(dialog).await? else {
            return Ok(String::new());
        };
        run(move || save(&path, &filter, format!("\u{feff}{content}").as_bytes())).await
    }

    /// Save the selected profile plan as portable JSON, or return an empty path on cancellation.
    pub async fn export_plan(plan_id: String) -> Result<String, String> {
        let root = crate::profile_dir()?;
        let plan = run(move || {
            maax_profile::load_config(&root)?
                .workspace
                .plans
                .into_iter()
                .find(|plan| plan.id == plan_id)
                .context("Unknown task plan")
        })
        .await?;
        let filter = FileFilter::new("JSON", ["json"]);
        let dialog = SaveDialog::new()
            .file_name(plan_filename(&plan.name))
            .filter(filter.clone());
        let Some(path) = pick_save_path(dialog).await? else {
            return Ok(String::new());
        };
        run(move || save(&path, &filter, &encode(&plan)?)).await
    }

    /// Pick and validate a portable plan. Returns JSON {name,tasks} or the JSON literal null.
    pub async fn import_plan() -> Result<String, String> {
        let dialog = OpenDialog::files().filter(FileFilter::new("JSON", ["json"]));
        let Some(path) = pick_paths(dialog).await?.and_then(|v| v.into_iter().next()) else {
            return Ok("null".into());
        };
        run(move || decode(&path)).await
    }
}

async fn run<T: Send + 'static>(
    work: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T, String> {
    blocking(work)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

fn save(path: &Path, filter: &FileFilter, bytes: &[u8]) -> Result<String> {
    ensure!(filter.matches(path), "Invalid file extension");
    let mut tmp = NamedTempFile::new_in(path.parent().context("Missing destination folder")?)?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist_noclobber(path)
        .context("Cannot create export; choose a new filename")?;
    Ok(path.display().to_string())
}

fn plan_filename(name: &str) -> String {
    let mut stem = String::new();
    let mut separator = false;
    for c in name.chars().take(80) {
        if c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '一'..='龥') {
            stem.push(c);
            separator = false;
        } else if !separator {
            stem.push('-');
            separator = true;
        }
    }
    format!("{stem}.json")
}

fn encode(plan: &Plan) -> Result<Vec<u8>> {
    let bytes =
        serde_json::to_vec_pretty(&json!({"version":1,"name":plan.name,"tasks":plan.tasks}))?;
    ensure!(bytes.len() as u64 <= MAX_PLAN, "Plan exceeds 16 MiB");
    Ok(bytes)
}

#[derive(Deserialize)]
struct PortablePlan {
    #[serde(default, rename = "version")]
    _version: f64,
    #[serde(default)]
    name: String,
    tasks: Vec<Task>,
}

fn decode(path: &Path) -> Result<String> {
    ensure!(
        FileFilter::new("JSON", ["json"]).matches(path) && fs::symlink_metadata(path)?.is_file(),
        "Expected a JSON file"
    );
    let mut bytes = Vec::new();
    File::open(path)?
        .take(MAX_PLAN + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= MAX_PLAN, "Plan exceeds 16 MiB");
    let raw = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
    ensure!(
        raw.iter().find(|b| !b.is_ascii_whitespace()) == Some(&b'{'),
        "Expected a plan object"
    );
    let plan: PortablePlan = serde_json::from_slice(raw).context("Invalid plan file")?;
    for task in &plan.tasks {
        maax_profile::validate_task(task)?;
    }
    let mut name = plan.name.trim();
    if name.is_empty() {
        name = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Plan")
            .trim();
    }
    ensure!(
        !name.contains('\0') && !name.is_empty(),
        "Invalid plan name"
    );
    Ok(json!({"name": name, "tasks": plan.tasks}).to_string())
}

struct Bundle<'a> {
    version: &'a str,
    generated: &'a str,
    logs: &'a str,
    tools: &'a str,
    copilot: &'a str,
}

impl Bundle<'_> {
    fn write(&self, root: &Path, parent: &Path) -> Result<String> {
        ensure!(fs::symlink_metadata(parent)?.is_dir(), "Expected a folder");
        let profile = maax_profile::load(root)?;
        let cores = maax_cores::list(root)?;
        let summary = json!({
            "generatedAt":self.generated,
            "runtime":{"app":{"name":"Maax","version":self.version},"system":{
                "platform":std::env::consts::OS,"arch":std::env::consts::ARCH,
                "cpuCount":std::thread::available_parallelism().ok().map(|v|v.get())
            }},
            "settings":profile.settings, "engine":{"activeCoreId":profile.settings.active_core_id},
            "cores":cores,"devices":profile.workspace.devices,
            "counts":{"plans":profile.workspace.plans.len(),"schedules":profile.schedules.len(),"runs":profile.history.len()}
        });
        let stamp = self.generated[..19].replace(':', "-");
        let dir = tempfile::Builder::new()
            .prefix(&format!("maax-diagnostics-{stamp}-"))
            .tempdir_in(parent)?;
        let write = |name: &str, bytes: &[u8]| -> Result<()> {
            File::create_new(dir.path().join(name))?.write_all(bytes)?;
            Ok(())
        };
        let json_file = |name, value: Value| write(name, &serde_json::to_vec_pretty(&value)?);
        json_file("summary.json", summary)?;
        json_file("workspace.json", json!({"plans":profile.workspace.plans}))?;
        json_file("schedules.json", json!(profile.schedules))?;
        json_file(
            "history.json",
            json!({"entries":profile.history,"stats":{"total":profile.history.len()}}),
        )?;
        write("tools.json", self.tools.as_bytes())?;
        write("copilot.json", self.copilot.as_bytes())?;
        write("logs.txt", self.logs.as_bytes())?;
        let readme = format!(
            "Maax {} diagnostics bundle\nGenerated {}\n\nThis bundle contains local configuration, device addresses, installed core paths and recent run logs. Review it before sharing publicly.\n",
            self.version, self.generated
        );
        write("README.txt", readme.as_bytes())?;
        Ok(dir.keep().display().to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn portable_plans_round_trip_without_device_metadata_or_clobbering() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let plan = Plan {
            name: "主线 / 1-7".into(),
            tasks: vec![Task {
                id: "t".into(),
                r#type: "Fight".into(),
                params: json!({"stage":"1-7"}),
                ..Default::default()
            }],
            ..Default::default()
        };
        let path = dir.path().join(plan_filename(&plan.name));
        assert_eq!(path.file_name().unwrap(), "主线-1-7.json");
        let filter = FileFilter::new("JSON", ["json"]);
        save(&path, &filter, &encode(&plan)?)?;
        assert!(save(&path, &filter, b"replacement").is_err());
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&path)?)?,
            json!({"version":1,"name":plan.name,"tasks":plan.tasks})
        );
        assert_eq!(
            serde_json::from_str::<Value>(&decode(&path)?)?,
            json!({"name":plan.name,"tasks":plan.tasks})
        );
        Ok(())
    }

    #[test]
    fn old_plans_use_the_filename_but_bad_tasks_are_rejected() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("daily.json");
        fs::write(&path, r#"{"tasks":[]}"#)?;
        assert_eq!(
            serde_json::from_str::<Value>(&decode(&path)?)?["name"],
            "daily"
        );
        for bad in [
            json!({}),
            json!({"version":"1","tasks":[]}),
            json!({"tasks":[{"type":"Fight"}]}),
            json!({"tasks":[{"id":"t","name":"x","enabled":true,"type":"Bad","createdAt":1,"params":{}}]}),
            json!({"tasks":[{"id":"t","name":"x","enabled":true,"type":"Fight","createdAt":1,"params":[]}]}),
        ] {
            fs::write(&path, bad.to_string())?;
            assert!(decode(&path).is_err());
        }
        Ok(())
    }

    #[test]
    fn bundles_are_unique_local_and_warn_before_sharing() -> Result<()> {
        let root = tempfile::tempdir()?;
        let parent = tempfile::tempdir()?;
        let generated = maax_profile::export_timestamp();
        assert!(generated.ends_with('Z'));
        let bundle = Bundle {
            version: "test",
            generated: &generated,
            logs: "event",
            tools: "{}",
            copilot: "null",
        };
        let first = bundle.write(root.path(), parent.path())?;
        assert_ne!(first, bundle.write(root.path(), parent.path())?);
        let dir = Path::new(&first);
        assert_eq!(fs::read_dir(dir)?.count(), 8);
        assert_eq!(fs::read_to_string(dir.join("logs.txt"))?, "event");
        assert!(fs::read_to_string(dir.join("README.txt"))?.contains("device addresses"));
        Ok(())
    }
}
