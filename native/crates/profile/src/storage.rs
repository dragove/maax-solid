use std::{
    collections::{HashMap, HashSet},
    fs::{self, File, Metadata},
    io::{ErrorKind, Read, Write},
    path::{Component, Path, PathBuf},
};

use anyhow::{Context, Result, ensure};
use serde::{Serialize, de::DeserializeOwned};
use tempfile::NamedTempFile;

use crate::{HistoryEntry, Profile, Schedule, Settings, Workspace, validate};

const KEEP: usize = 500;
const MAX_BYTES: u64 = 16 * 1024 * 1024;
const SETTINGS: &str = "settings.json";
const WORKSPACE: &str = "workspace.json";
const HISTORY: &str = "history.json";
const SCHEDULES: &str = "schedules.json";
const LOCK: &str = ".profile.lock";
const PENDING: &str = ".profile-import";

fn config_dir(root: &Path) -> Result<PathBuf> {
    ensure!(!root.as_os_str().is_empty(), "empty profile root");
    Ok(root.join("config"))
}

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
        Ok(meta) => {
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                ensure!(
                    meta.file_attributes() & 0x400 == 0,
                    "reparse point: {}",
                    path.display()
                );
            }
            ensure!(
                meta.is_file() || meta.is_dir(),
                "unsafe path: {}",
                path.display()
            );
            Ok(Some(meta))
        }
    }
}

fn directory(path: &Path) -> Result<bool> {
    ensure!(!path.as_os_str().is_empty(), "empty profile path");
    let mut current = PathBuf::new();
    for part in path.components() {
        ensure!(part != Component::ParentDir, "unsafe profile path");
        current.push(part);
        if let Component::Normal(_) = part
            && let Some(meta) = metadata(&current)?
        {
            ensure!(meta.is_dir(), "not a directory: {}", current.display());
        }
    }
    Ok(path.try_exists()?)
}

fn regular(path: &Path) -> Result<bool> {
    let Some(meta) = metadata(path)? else {
        return Ok(false);
    };
    ensure!(meta.is_file(), "not a regular file: {}", path.display());
    Ok(true)
}

// Serialize read/modify/write across worker threads and application instances.
// Lock a stable sibling, not a JSON inode that is replaced on each save.
fn lock(dir: &Path) -> Result<File> {
    if !directory(dir)? {
        fs::create_dir_all(dir)?;
    }
    let path = dir.join(LOCK);
    regular(&path)?;
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    file.lock()?;
    ensure!(
        !regular(&dir.join(PENDING))?,
        "incomplete profile import; inspect the native profile before continuing"
    );
    Ok(file)
}

fn read<T: DeserializeOwned + Default>(dir: &Path, name: &str) -> Result<T> {
    let path = dir.join(name);
    if !regular(&path)? {
        return Ok(T::default());
    }
    let mut bytes = Vec::new();
    File::open(&path)?
        .take(MAX_BYTES + 1)
        .read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= MAX_BYTES, "{name} is too large");
    serde_json::from_slice(&bytes).with_context(|| format!("invalid {name}"))
}

fn read_history(dir: &Path) -> Result<Vec<HistoryEntry>> {
    let mut entries = read::<Vec<HistoryEntry>>(dir, HISTORY)?;
    validate::history(&entries)?;
    entries.truncate(KEEP);
    Ok(entries)
}

fn read_config(dir: &Path) -> Result<Profile> {
    let profile = Profile {
        settings: read(dir, SETTINGS)?,
        workspace: read(dir, WORKSPACE)?,
        schedules: read(dir, SCHEDULES)?,
        history: Vec::new(),
    };
    validate::settings(&profile.settings)?;
    validate::workspace(&profile.workspace)?;
    validate::schedules(&profile.schedules)?;
    Ok(profile)
}

fn read_profile(dir: &Path) -> Result<Profile> {
    let mut profile = read_config(dir)?;
    profile.history = read_history(dir)?;
    Ok(profile)
}

fn stage<T: Serialize + ?Sized>(dir: &Path, data: &T) -> Result<NamedTempFile> {
    let bytes = serde_json::to_vec(data)?;
    ensure!(bytes.len() as u64 <= MAX_BYTES, "profile file is too large");
    let mut tmp = NamedTempFile::new_in(dir)?;
    tmp.write_all(&bytes)?;
    tmp.as_file().sync_all()?;
    Ok(tmp)
}

fn replace<T: Serialize + ?Sized>(dir: &Path, name: &str, data: &T) -> Result<()> {
    let path = dir.join(name);
    regular(&path)?;
    stage(dir, data)?.persist(path)?;
    Ok(())
}

/// Run before opening the registry: it creates config/ even on first use.
/// Rename the whole directory (including tools, locks and pending markers)
/// in one operation. Never merge two profiles or follow a directory link.
pub fn migrate_config(root: &Path) -> Result<()> {
    let dest = config_dir(root)?;
    let legacy = root.join("native");
    let source = config_dir(&legacy)?;
    if !directory(&dest)? && directory(&source)? {
        fs::rename(&source, &dest).context("moving legacy native configuration")?;
        // Absolute paths may still refer to other files under native/.
        let _ = fs::remove_dir(legacy);
    }
    Ok(())
}

fn with_config<T: Default>(root: &Path, read: impl FnOnce(&Path) -> Result<T>) -> Result<T> {
    let dir = config_dir(root)?;
    if !directory(&dir)? {
        return Ok(T::default());
    }
    let _lock = lock(&dir)?;
    read(&dir)
}

/// Missing files have defaults. Never silently reset an unreadable or malformed file.
pub fn load(root: &Path) -> Result<Profile> {
    with_config(root, read_profile)
}

/// Commands need the current settings, devices and schedules, not the run log.
pub fn load_config(root: &Path) -> Result<Profile> {
    with_config(root, read_config)
}

pub fn load_history(root: &Path) -> Result<Vec<HistoryEntry>> {
    with_config(root, read_history)
}

/// Overview only shows the most recent run for the selected device.
pub fn overview(root: &Path) -> Result<Profile> {
    let mut profile = load(root)?;
    let mut devices = HashSet::new();
    profile
        .history
        .retain(|run| devices.insert(run.device_id.clone()));
    Ok(profile)
}

/// Save a complete settings snapshot, not a patch.
pub fn save_settings(root: &Path, settings: &Settings) -> Result<()> {
    validate::settings(settings)?;
    let dir = config_dir(root)?;
    let _lock = lock(&dir)?;
    replace(&dir, SETTINGS, settings)
}

/// Devices, plans and active-plan references change as a unit.
pub fn save_workspace(root: &Path, workspace: &Workspace) -> Result<()> {
    validate::workspace(workspace)?;
    let dir = config_dir(root)?;
    let _lock = lock(&dir)?;
    replace(&dir, WORKSPACE, workspace)
}

/// Save one schedule per device, including scheduler-owned trigger state.
pub fn save_schedules(root: &Path, schedules: &[Schedule]) -> Result<()> {
    validate::schedules(schedules)?;
    let dir = config_dir(root)?;
    let _lock = lock(&dir)?;
    let existing: Vec<Schedule> = read(&dir, SCHEDULES)?;
    validate::schedules(&existing)?;
    let by_device: HashMap<_, _> = existing.iter().map(|s| (&s.device_id, s)).collect();
    let mut next = schedules.to_vec();
    for s in &mut next {
        let mut seen = [false; 7];
        s.weekdays
            .retain(|&day| !std::mem::replace(&mut seen[day as usize], true));
        // A UI draft can predate the scheduler's last write. Never rearm that run.
        if let Some(previous) = by_device.get(&s.device_id)
            && previous.last_triggered_at > s.last_triggered_at
        {
            s.last_triggered_at = previous.last_triggered_at;
            s.last_status.clone_from(&previous.last_status);
            s.last_message.clone_from(&previous.last_message);
        }
    }
    replace(&dir, SCHEDULES, &next)
}

/// Serialize clearing with terminal callbacks from every device.
pub fn clear_history(root: &Path) -> Result<()> {
    let dir = config_dir(root)?;
    let _lock = lock(&dir)?;
    replace(&dir, HISTORY, &Vec::<HistoryEntry>::new())
}

/// Upsert a terminal run by ID, newest first, retaining at most 500 entries.
pub fn record(root: &Path, entry: HistoryEntry) -> Result<()> {
    let dir = config_dir(root)?;
    let _lock = lock(&dir)?;
    let mut entries: Vec<HistoryEntry> = read(&dir, HISTORY)?;
    entries.retain(|run| run.id != entry.id);
    entries.insert(0, entry);
    validate::history(&entries)?;
    entries.truncate(KEEP);
    replace(&dir, HISTORY, &entries)
}

/// Copy only the four known files from Electron userData or its config directory.
/// The source is read-only. A partial source is allowed; an empty one is not.
pub fn import(root: &Path, source: &Path) -> Result<Profile> {
    ensure!(directory(source)?, "missing Electron profile");
    let config = source.join("config");
    let from = if directory(&config)? { &config } else { source };
    let mut found = false;
    for name in [SETTINGS, WORKSPACE, HISTORY, SCHEDULES] {
        found |= regular(&from.join(name))?;
    }
    ensure!(found, "no Electron profile files found");
    let mut profile = read_profile(from)?;
    profile.settings.active_core_id = None;
    profile.settings.adb_path.clear();
    for device in &mut profile.workspace.devices {
        device.adb_path.clear();
    }

    // Do not even create the lock in or under the selected source.
    let existing = directory(root)?;
    let dest = std::path::absolute(root)?;
    let source = source.canonicalize()?;
    let ancestor = dest
        .ancestors()
        .find(|p| p.exists())
        .context("missing profile parent")?
        .canonicalize()?;
    ensure!(
        !ancestor.starts_with(&source) && !(existing && source.starts_with(&ancestor)),
        "native and Electron profiles overlap"
    );
    if existing {
        for item in fs::read_dir(root)? {
            ensure!(item?.file_name() == "config", "native profile is not empty");
        }
    }
    let dir = config_dir(root)?;
    let _lock = lock(&dir)?;
    for item in fs::read_dir(&dir)? {
        let name = item?.file_name();
        // Merely listing cores during bootstrap may have created the registry lock.
        ensure!(
            name == LOCK || name == ".cores.lock",
            "native profile is not empty"
        );
    }

    let files = [
        (SETTINGS, stage(&dir, &profile.settings)?),
        (WORKSPACE, stage(&dir, &profile.workspace)?),
        (HISTORY, stage(&dir, &profile.history)?),
        (SCHEDULES, stage(&dir, &profile.schedules)?),
    ];
    // No reader can see a partial import. On a process crash the marker makes
    // subsequent opens fail closed rather than run a partially imported plan.
    let marker = dir.join(PENDING);
    File::create_new(&marker)?.sync_all()?;
    let mut installed = Vec::new();
    for (name, file) in files {
        let path = dir.join(name);
        if let Err(error) = file.persist_noclobber(&path) {
            for written in installed {
                fs::remove_file(written)?;
            }
            fs::remove_file(marker)?;
            return Err(error.into());
        }
        installed.push(path);
    }
    fs::remove_file(marker)?;
    Ok(profile)
}
