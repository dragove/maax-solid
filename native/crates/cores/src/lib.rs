//! Blocking MaaCore registry, installation and resource updates.
#![forbid(unsafe_code)]

mod archive;
mod download;
mod paths;
mod resources;
mod stages;

#[cfg(test)]
mod tests;

use anyhow::{Context, Result, ensure};
use paths::{directory, regular, safe_path};
use regex_lite::Regex;
use serde::{Deserialize, Serialize};
use sha1::{Digest, Sha1};
use sha2::Sha256;
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{self, Read},
    path::{Path, PathBuf},
    sync::LazyLock,
};
use tempfile::NamedTempFile;

pub use download::{install, latest, repair};
pub use paths::asset_path;
pub use resources::{check, restore, update};
pub use stages::activity_stages;

const LIBRARY: &str = if cfg!(windows) {
    "MaaCore.dll"
} else {
    "libMaaCore.so"
};

// Core IDs, backup paths and release digests all use zero-padded lowercase hex.
fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;

    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(out, "{byte:02x}").unwrap();
    }
    out
}

fn file_sha256(path: &Path) -> io::Result<String> {
    let mut file = File::open(path)?;
    let mut hash = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => return Ok(hex(&hash.finalize())),
            Ok(n) => hash.update(&buffer[..n]),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

/// A registry row. Derived paths, status and resource stamp are refreshed from disk.
#[derive(Clone, Default, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[non_exhaustive]
pub struct Core {
    pub id: String,
    pub label: String,
    pub version: String,
    pub channel: String,
    pub source: String,
    pub root: PathBuf,
    pub lib_path: PathBuf,
    pub resource_path: PathBuf,
    pub managed: bool,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_stamp: Option<String>,
}

impl Core {
    /// Optional local picker images. Neither task parameters nor callback IDs are paths.
    pub fn avatar(&self, id: &str) -> Option<Vec<u8>> {
        if !(1..=80).contains(&id.len())
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || paths::component(id).is_err()
        {
            return None;
        }
        let path = self
            .resource_path
            .join("template/avatar")
            .join(format!("{id}.png"));
        if !regular(&path) || fs::metadata(&path).ok()?.len() > 512 * 1024 {
            return None;
        }
        let bytes = fs::read(path).ok()?;
        if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") || bytes.get(12..16)? != b"IHDR" {
            return None;
        }
        for offset in [16, 20] {
            let size = u32::from_be_bytes(bytes.get(offset..offset + 4)?.try_into().ok()?);
            if !(1..=1024).contains(&size) {
                return None;
            }
        }
        Some(bytes)
    }

    fn inspect(&mut self) {
        self.lib_path = self.root.join(LIBRARY);
        self.resource_path = self.root.join("resource");
        self.resource_stamp = None;
        self.status = if !self.root.is_absolute() || !regular(&self.lib_path) {
            "missing"
        } else if !regular(&self.resource_path.join("config.json")) {
            "broken"
        } else {
            self.resource_stamp = resources::read_stamp(&self.resource_path);
            "ready"
        }
        .into();
    }
}

fn version_numbers(name: &str) -> Option<[u64; 3]> {
    static VERSION: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"([0-9]+)(?:\.([0-9]+))?(?:\.([0-9]+))?").unwrap());
    let parts = VERSION.captures(name)?;
    let number = |index| {
        parts
            .get(index)
            .map_or(Some(0), |m| m.as_str().parse().ok())
    };
    Some([number(1)?, number(2)?, number(3)?])
}

fn version_from_name(name: &str) -> String {
    static MAA: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"MAA-(v[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.]+)?)-").unwrap());
    if let Some(parts) = MAA.captures(name) {
        return parts[1].into();
    }
    match version_numbers(name) {
        Some([a, b, c]) => format!("v{a}.{b}.{c}"),
        None => name.into(),
    }
}

// Hold the profile lock only for local changes, never across network requests.
struct Registry {
    _lock: File,
    path: PathBuf,
    cores: Vec<Core>,
}

impl Registry {
    fn open(profile: &Path) -> Result<Self> {
        let config = directory(&profile.join("config"))?;
        let lock_path = config.join(".cores.lock");
        safe_path(&lock_path)?;
        let lock = File::options()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(lock_path)?;
        lock.lock()?;
        let path = config.join("cores.json");
        safe_path(&path)?;
        let mut cores: Vec<Core> = if path.try_exists()? {
            ensure!(regular(&path), "Invalid registry file");
            serde_json::from_slice(&fs::read(&path)?).context("Invalid config/cores.json")?
        } else {
            vec![]
        };
        let mut ids = HashSet::new();
        for core in &mut cores {
            ensure!(
                !core.id.is_empty()
                    && ids.insert(core.id.clone())
                    && !core.label.is_empty()
                    && matches!(core.source.as_str(), "import" | "download" | "development")
                    && matches!(core.channel.as_str(), "local" | "stable" | "beta" | "alpha"),
                "Invalid or duplicate MaaCore entry"
            );
            core.inspect();
        }
        Ok(Self {
            _lock: lock,
            path,
            cores,
        })
    }

    fn save(&self) -> Result<()> {
        let mut tmp = NamedTempFile::new_in(self.path.parent().unwrap())?;
        serde_json::to_writer_pretty(&mut tmp, &self.cores)?;
        tmp.as_file().sync_all()?;
        tmp.persist(&self.path)?;
        Ok(())
    }

    fn register(&mut self, root: &Path, managed: bool, release: Option<&str>) -> Result<Core> {
        safe_path(root)?;
        let root = dunce::canonicalize(root)?;
        let label = root
            .file_name()
            .and_then(|n| n.to_str())
            .context("Invalid core directory name")?;
        let hash = Sha1::digest(root.to_str().context("Invalid core path")?);
        let mut core = self
            .cores
            .iter()
            .find(|c| c.root == root)
            .cloned()
            .unwrap_or_else(|| Core {
                id: format!("local:{}", hex(&hash[..5])),
                label: label.into(),
                version: release
                    .map(String::from)
                    .unwrap_or_else(|| version_from_name(label)),
                channel: "local".into(),
                source: if release.is_some() {
                    "download"
                } else {
                    "import"
                }
                .into(),
                root: root.clone(),
                managed,
                ..Core::default()
            });
        core.inspect();
        ensure!(
            core.status == "ready",
            "MaaCore requires {LIBRARY} and resource/config.json"
        );
        self.cores.retain(|c| c.root != root);
        ensure!(
            !self.cores.iter().any(|c| c.id == core.id),
            "Duplicate core id"
        );
        self.cores.push(core.clone());
        self.cores.sort_by(|a, b| {
            version_numbers(&b.version)
                .cmp(&version_numbers(&a.version))
                .then_with(|| b.version.cmp(&a.version))
        });
        self.save()?;
        Ok(core)
    }
}

/// Revalidate the profile's registered cores without loading any native code.
pub fn list(profile: &Path) -> Result<Vec<Core>> {
    Ok(Registry::open(profile)?.cores)
}

/// Register a directory in place, or unpack a local archive into a new managed directory.
pub fn import(profile: &Path, source: &Path) -> Result<Core> {
    ensure!(!source.as_os_str().is_empty(), "Empty core path");
    safe_path(source)?;
    if source.is_dir() {
        return Registry::open(profile)?.register(source, false, None);
    }
    ensure!(regular(source), "Expected a MaaCore directory or archive");
    let name = source
        .file_name()
        .and_then(|n| n.to_str())
        .context("Invalid archive name")?;
    let (format, label) = archive::Format::parse(name)?;
    paths::component(label)?;
    let cores = directory(&asset_path(profile, "cores")?)?;
    let staging = paths::private_dir(&cores, ".staging-")?;
    let extracted = staging.path().join("extracted");
    format.extract(source, &extracted)?;
    let root = archive::core_root(&extracted)?;
    let workspace = paths::private_dir(&cores, "import-")?;
    let target = workspace.path().join(label);
    fs::rename(root, &target)?;
    let core = Registry::open(profile)?.register(&target, true, None)?;
    let _ = workspace.keep();
    Ok(core)
}

/// Move a downloaded tree without changing its identity, settings or backup history.
pub fn relocate(profile: &Path, id: &str, parent: &Path) -> Result<()> {
    safe_path(parent)?;
    let parent = dunce::canonicalize(parent)?;
    let mut registry = Registry::open(profile)?;
    let index = registry
        .cores
        .iter()
        .position(|c| c.id == id)
        .context("Unknown core")?;
    let core = &registry.cores[index];
    ensure!(
        core.managed && core.source == "download" && core.status == "ready",
        "Not a ready download"
    );
    paths::component(&core.version)?;
    let source = &core.root;
    ensure!(
        source.ends_with(&core.version)
            && parent.is_dir()
            && !parent.starts_with(source)
            && !registry
                .cores
                .iter()
                .any(|c| c.id != id && c.root.starts_with(source)),
        "Invalid move"
    );
    let target = parent.join(&core.version);
    if &target == source {
        return Ok(());
    }
    safe_path(&target)?;
    ensure!(
        !target.try_exists()? && !registry.cores.iter().any(|c| c.root == target),
        "Destination already exists"
    );
    // Keep rollback atomic; never recursively remove an external directory.
    fs::rename(source, &target).context("Choose a writable directory on the same filesystem")?;
    let source = std::mem::replace(&mut registry.cores[index].root, target.clone());
    let commit = (|| {
        let row = &mut registry.cores[index];
        row.inspect();
        ensure!(row.status == "ready", "Invalid installation after move");
        registry.save()
    })();
    if commit.is_err() {
        fs::rename(&target, source)
            .with_context(|| format!("Restore the installation from {}", target.display()))?;
    }
    commit
}

/// Forget only the registry entry. The installation and backups are never uninstalled.
pub fn remove(profile: &Path, id: &str) -> Result<()> {
    let mut registry = Registry::open(profile)?;
    registry.cores.retain(|c| c.id != id);
    registry.save()
}
