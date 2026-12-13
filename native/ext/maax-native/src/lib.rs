//! Only these operations are exposed to TSX. Native paths come from the
//! system picker or the app's own profile, not an arbitrary filesystem RPC.
#![forbid(unsafe_code)]
mod copilot;
mod exports;
mod sessions;
mod tools;

use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use maax_cores as cores;
use maax_profile as profile;
use nsh_core::{
    file_dialog::{FileFilter, OpenDialog},
    prelude::*,
};
use serde::Serialize;
use serde_json::json;
use std::{
    path::{Path, PathBuf},
    sync::Mutex,
};

#[native_module("maax-native")]
fn native(registry: &mut Registry) {
    registry
        .module::<Desktop>()
        .module::<exports::Exports>()
        .module::<copilot::CopilotFiles>()
        .module::<tools::ToolFiles>();
}

pub(crate) fn profile_dir() -> Result<PathBuf, String> {
    if cfg!(debug_assertions)
        && let Some(dir) = std::env::var_os("MAAX_TEST_PROFILE")
    {
        return Ok(dir.into());
    }
    data_dir().ok_or_else(|| "NSH data directory unavailable".into())
}

pub(crate) fn active_core(root: &Path) -> Result<cores::Core> {
    selected_core(root, &profile::load_config(root)?.settings)
}

fn selected_core(root: &Path, settings: &profile::Settings) -> Result<cores::Core> {
    let id = settings
        .active_core_id
        .as_deref()
        .context("Select a MaaCore installation")?;
    find_core(root, id)
}

fn find_core(root: &Path, id: &str) -> Result<cores::Core> {
    cores::list(root)?
        .into_iter()
        .find(|c| c.id == id && c.status == "ready")
        .context("MaaCore unavailable")
}

async fn work<T: Serialize + Send + 'static>(
    op: impl FnOnce(&Path) -> Result<T> + Send + 'static,
) -> Result<String, String> {
    let root = profile_dir()?;
    blocking(move || op(&root).and_then(|value| Ok(serde_json::to_string(&value)?)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

#[derive(Clone, Copy, JsObject)]
pub struct Transfer {
    pub received: u64,
    pub total: Option<u64>,
    pub downloaded: bool,
}

// A single installer at a time. The UI samples counters, not one event per chunk.
static TRANSFER: Mutex<Option<Transfer>> = Mutex::new(None);
fn progress(received: u64, total: Option<u64>, downloaded: bool) {
    *TRANSFER.lock().unwrap() = Some(Transfer {
        received,
        total,
        downloaded,
    });
}

static INSTALL: Mutex<()> = Mutex::new(());
fn exclusive<T>(op: impl FnOnce() -> Result<T>) -> Result<T> {
    let _job = INSTALL
        .try_lock()
        .map_err(|_| anyhow::anyhow!("MaaCore is busy"))?;
    let result = op();
    *TRANSFER.lock().unwrap() = None;
    result
}

#[derive(Serialize)]
struct Snapshot {
    root: PathBuf,
    profile: profile::Profile,
    cores: Vec<cores::Core>,
}

/// Native commands. Data snapshots and command results are encoded as JSON.
#[module]
pub struct Desktop;

#[module]
impl Desktop {
    /// Startup data, including only the latest history entry per device.
    pub async fn snapshot() -> Result<String, String> {
        work(|root| {
            profile::migrate_config(root)?;
            Ok(Snapshot {
                root: root.to_owned(),
                profile: profile::overview(root)?,
                cores: cores::list(root)?,
            })
        })
        .await
    }

    /// Load the full run log only when requested by the history page.
    pub async fn history() -> Result<String, String> {
        work(profile::load_history).await
    }

    /// Refresh the installation list without reloading the workspace or history.
    pub async fn cores() -> Result<String, String> {
        work(cores::list).await
    }

    /// Forget terminal runs without changing schedules.
    pub async fn clear_history() -> Result<String, String> {
        work(profile::clear_history).await
    }

    /// Reference a video without copying it into the profile.
    pub async fn pick_video() -> Result<String, String> {
        let dialog = OpenDialog::files().filter(FileFilter::new(
            "Video",
            ["mp4", "mkv", "avi", "mov", "flv", "webm"],
        ));
        let path = pick_paths(dialog).await?.and_then(|mut files| files.pop());
        path.unwrap_or_default()
            .into_os_string()
            .into_string()
            .map_err(|_| "Invalid video path".into())
    }

    /// Validate and atomically save devices and their plans.
    pub async fn save_workspace(data: String) -> Result<String, String> {
        work(move |root| profile::save_workspace(root, &serde_json::from_str(&data)?)).await
    }

    /// Save preferences, guarding the active installation.
    pub async fn save_settings(data: String) -> Result<String, String> {
        work(move |root| {
            let next: profile::Settings = serde_json::from_str(&data)?;
            let current = profile::load_config(root)?.settings;
            if current.active_core_id != next.active_core_id {
                if let Some(id) = &next.active_core_id {
                    find_core(root, id)?;
                }
                sessions::while_disconnected(|| profile::save_settings(root, &next))
            } else {
                profile::save_settings(root, &next)
            }
        })
        .await
    }

    /// Persist validated local schedules and trigger outcomes.
    pub async fn save_schedules(data: String) -> Result<String, String> {
        work(move |root| profile::save_schedules(root, &serde_json::from_str::<Vec<_>>(&data)?))
            .await
    }

    /// Find schedules due in the local catch-up window.
    pub async fn due() -> Result<String, String> {
        work(|root| {
            let now = profile::now();
            Ok(profile::load_config(root)?
                .schedules
                .into_iter()
                .filter(|s| profile::due(s, now))
                .collect::<Vec<_>>())
        })
        .await
    }

    /// Pick and copy an Electron profile into an empty profile.
    pub async fn import_profile() -> Result<String, String> {
        let selected = pick_paths(OpenDialog::folders()).await?;
        work(move |root| {
            let imported = selected
                .and_then(|v| v.into_iter().next())
                .map(|dir| sessions::while_disconnected(|| profile::import(root, &dir)))
                .transpose()?;
            Ok(imported.is_some())
        })
        .await
    }

    /// Register a folder or extract a picked archive.
    pub async fn import_core(folder: bool) -> Result<String, String> {
        let selected = pick_paths(if folder {
            OpenDialog::folders()
        } else {
            OpenDialog::files()
        })
        .await?;
        work(move |root| {
            exclusive(|| {
                selected
                    .and_then(|v| v.into_iter().next())
                    .map(|path| cores::import(root, &path))
                    .transpose()
            })
        })
        .await
    }

    /// Query the official stable version.
    pub async fn latest() -> Result<String, String> {
        work(|_| cores::latest()).await
    }
    /// Optional event suggestions. Headless fixtures must never require the network.
    pub async fn activity_stages(client: String) -> Result<String, String> {
        if cfg!(debug_assertions) && std::env::var_os("MAAX_TEST_PROFILE").is_some() {
            return Ok("[]".into());
        }
        work(move |_| cores::activity_stages(&client, profile::now())).await
    }
    /// Bytes written to staging for the current core or resource archive.
    pub fn transfer() -> Option<Transfer> {
        *TRANSFER.lock().unwrap()
    }
    /// Install the latest stable release for this platform.
    pub async fn install() -> Result<String, String> {
        work(|root| exclusive(|| cores::install(root, progress))).await
    }
    /// Replace a registered stable download, never an imported directory.
    pub async fn repair(id: String) -> Result<String, String> {
        work(move |root| {
            exclusive(|| sessions::while_disconnected(|| cores::repair(root, &id, progress)))
        })
        .await
    }
    /// Keep the installation ID when moving it to a user-selected parent.
    pub async fn relocate(id: String) -> Result<String, String> {
        let selected = pick_paths(OpenDialog::folders()).await?;
        work(move |root| {
            if let Some(parent) = selected.and_then(|mut paths| paths.pop()) {
                exclusive(|| sessions::while_disconnected(|| cores::relocate(root, &id, &parent)))?;
            }
            Ok(())
        })
        .await
    }
    /// Forget a core without deleting its files.
    pub async fn remove(id: String) -> Result<String, String> {
        work(move |root| {
            exclusive(|| {
                ensure!(
                    profile::load_config(root)?
                        .settings
                        .active_core_id
                        .as_deref()
                        != Some(&id),
                    "Cannot remove active core"
                );
                cores::remove(root, &id)
            })
        })
        .await
    }
    /// Read the latest available resource revision.
    pub async fn check_resources(id: String) -> Result<String, String> {
        work(move |root| cores::check(&find_core(root, &id)?)).await
    }
    /// Install or restore resources while no host is using them.
    pub async fn update_resources(id: String, restore: bool) -> Result<String, String> {
        work(move |root| {
            exclusive(|| {
                sessions::while_disconnected(|| {
                    let core = find_core(root, &id)?;
                    if restore {
                        cores::restore(root, &core)
                    } else {
                        cores::update(root, &core, progress)
                    }
                })
            })
        })
        .await
    }

    /// Scan with the device editor's current ADB path and suggest a connection profile.
    pub async fn discover(adb_path: String) -> Result<String, String> {
        work(move |_| {
            Ok(maax_engine::discover(&adb_path)?
                .into_iter()
                .map(|address| json!({"address": address, "config": maax_engine::connection_config(&address)}))
                .collect::<Vec<_>>())
        }).await
    }
    /// Start an isolated host and wait for a device connection.
    pub async fn connect(id: String) -> Result<String, String> {
        work(move |root| sessions::connect(root, id)).await
    }
    /// Retire an idle host.
    pub async fn disconnect(id: String) -> Result<String, String> {
        work(move |_| sessions::disconnect(&id)).await
    }
    /// Return a captured PNG as a data URL.
    pub async fn capture(id: String) -> Result<String, String> {
        work(move |_| {
            Ok(format!(
                "data:image/png;base64,{}",
                STANDARD.encode(sessions::capture(&id)?)
            ))
        })
        .await
    }
    /// Submit a validated task batch for one device.
    pub async fn start(id: String, plan: Option<String>, tasks: String) -> Result<String, String> {
        work(move |root| sessions::start(root, &id, plan, serde_json::from_str(&tasks)?)).await
    }
    /// Stop a queue and return its terminal history entry.
    pub async fn stop(id: String) -> Result<String, String> {
        work(move |root| sessions::stop(root, &id)).await
    }
    /// Drain queued callbacks and project the run status.
    pub async fn poll(id: String) -> Result<String, String> {
        work(move |root| sessions::poll(root, &id)).await
    }

    /// Check for a StatusNotifier host before hiding the only window.
    pub async fn tray_available() -> Result<bool, String> {
        #[cfg(target_os = "linux")]
        return blocking(|| {
            std::process::Command::new("gdbus")
                .args([
                    "call",
                    "--session",
                    "--timeout",
                    "2",
                    "--dest",
                    "org.kde.StatusNotifierWatcher",
                    "--object-path",
                    "/StatusNotifierWatcher",
                    "--method",
                    "org.freedesktop.DBus.Properties.Get",
                    "org.kde.StatusNotifierWatcher",
                    "IsStatusNotifierHostRegistered",
                ])
                .output()
                .is_ok_and(|o| {
                    o.status.success() && String::from_utf8_lossy(&o.stdout).contains("true")
                })
        })
        .await
        .map_err(|e| e.to_string());
        #[cfg(not(target_os = "linux"))]
        Ok(cfg!(windows))
    }

    /// Flush terminal history, stop the children, then release only our own ADB daemon.
    pub async fn shutdown() -> Result<String, String> {
        work(sessions::shutdown).await
    }
}
