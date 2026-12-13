use crate::{
    Core, Registry,
    archive::Format,
    download,
    paths::{directory, private_dir, regular, relative, safe_path},
};
use anyhow::{Context, Result, bail, ensure};
use chrono::NaiveDateTime;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File},
    io,
    path::{Path, PathBuf},
};
use tempfile::{NamedTempFile, TempDir};
use walkdir::WalkDir;

const VERSION: &str = "https://raw.githubusercontent.com/MaaAssistantArknights/MaaResource/main/resource/version.json";
const ARCHIVE: &str =
    "https://codeload.github.com/MaaAssistantArknights/MaaResource/zip/refs/heads/main";

#[derive(Deserialize)]
struct Version {
    last_updated: String,
}

pub(super) fn read_stamp(resource: &Path) -> Option<String> {
    let file = resource.join("version.json");
    if !regular(&file) || file.metadata().ok()?.len() > 1024 * 1024 {
        return None;
    }
    let version: Version = serde_json::from_slice(&fs::read(file).ok()?).ok()?;
    Some(version.last_updated)
}

fn time(stamp: &str) -> Result<NaiveDateTime> {
    NaiveDateTime::parse_from_str(&stamp.trim().replace('T', " "), "%Y-%m-%d %H:%M:%S%.f")
        .context("Invalid MaaResource timestamp")
}

/// Return the remote stamp, even when the local version is already current.
pub fn check(core: &Core) -> Result<String> {
    ensure!(core.status == "ready", "MaaCore is unavailable");
    let version: Version = download::metadata(VERSION)?;
    time(&version.last_updated)?;
    Ok(version.last_updated)
}

/// Apply a newer resource overlay. The caller must first release any running session.
pub fn update(
    profile: &Path,
    core: &Core,
    progress: impl Fn(u64, Option<u64>, bool),
) -> Result<()> {
    let remote = check(core)?;
    let latest = time(&remote)?;
    if read_stamp(&core.root.join("resource"))
        .and_then(|s| time(&s).ok())
        .is_some_and(|local| local >= latest)
    {
        return Ok(());
    }
    let staging = private_dir(&directory(&profile.join("cache"))?, ".download-")?;
    let archive = staging.path().join("resource.zip");
    download::download(ARCHIVE, &archive, None, progress)?;
    apply_archive(profile, core, &archive, latest)
}

fn registered(registry: &Registry, core: &Core) -> Result<PathBuf> {
    let row = registry
        .cores
        .iter()
        .find(|c| c.id == core.id && c.root == core.root && c.status == "ready")
        .context("MaaCore is no longer registered or ready")?;
    Ok(row.resource_path.clone())
}

fn backups(profile: &Path, core: &Core) -> Result<PathBuf> {
    // Electron ids include ':' and cannot be directory names on Windows.
    directory(
        &crate::asset_path(profile, "resource-backups")?
            .join(format!("{:x}", Sha256::digest(&core.id))),
    )
}

fn apply_archive(profile: &Path, core: &Core, archive: &Path, remote: NaiveDateTime) -> Result<()> {
    let staging = private_dir(&directory(&profile.join("cache"))?, ".extract-")?;
    let extracted = staging.path().join("extracted");
    Format::Zip.extract(archive, &extracted)?;
    let staged = extracted.join("MaaResource-main/resource");
    let stamp = read_stamp(&staged).context("Missing MaaResource version.json")?;
    ensure!(
        time(&stamp)? >= remote,
        "Resource archive is older than the advertised version"
    );

    let mut registry = Registry::open(profile)?;
    let target = registered(&registry, core)?;
    let previous = read_stamp(&target);
    if previous
        .as_deref()
        .and_then(|s| time(s).ok())
        .is_some_and(|local| local >= remote)
    {
        return Ok(());
    }

    let root = backups(profile, core)?;
    let older = history(&root)?;
    let mut entries = vec![];
    for entry in WalkDir::new(&staged) {
        let entry = entry?;
        if entry.file_type().is_dir() {
            continue;
        }
        let path = entry
            .path()
            .strip_prefix(&staged)?
            .to_str()
            .context("Invalid resource path")?
            .replace('\\', "/");
        relative(&path)?;
        let before = digest(&target.join(&path))?;
        let after = digest(entry.path())?;
        if before != after {
            entries.push(Change {
                path,
                before,
                after,
            });
        }
    }
    // version.json is the commit indicator for readers outside this process.
    entries.sort_by_key(|entry| entry.path == "version.json");
    let manifest = Manifest {
        sequence: older
            .first()
            .map_or(0, |(_, last)| last.sequence)
            .checked_add(1)
            .context("Invalid backup sequence")?,
        stamp: previous,
        applied_stamp: stamp,
        entries,
    };
    let backup = private_dir(&root, "maax-")?;
    let mut file = NamedTempFile::new_in(&backup)?;
    serde_json::to_writer(&mut file, &manifest)?;
    file.as_file().sync_all()?;
    let path = backup.path().join("manifest.json");
    let _ = transaction(&target, &staged, &manifest.entries, backup, || {
        file.persist_noclobber(path)?;
        refresh(&mut registry, core)
    })?
    .keep();

    // Only remove files identified by an old native backup, never an entire user directory.
    for (path, manifest) in older.into_iter().skip(2) {
        let _ = discard(&path, &manifest, "manifest.json");
    }
    Ok(())
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    sequence: u64,
    stamp: Option<String>,
    applied_stamp: String,
    entries: Vec<Change>,
}

#[derive(Serialize, Deserialize)]
struct Change {
    path: String,
    before: Option<String>,
    after: Option<String>,
}

fn history(root: &Path) -> Result<Vec<(PathBuf, Manifest)>> {
    let mut backups = vec![];
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_name().to_string_lossy().starts_with("maax-") {
            continue;
        }
        let dir = entry.path();
        let path = dir.join("manifest.json");
        safe_path(&path)?;
        if !path.try_exists()? {
            continue;
        }
        let manifest: Manifest = serde_json::from_reader(File::open(&path)?)?;
        time(&manifest.applied_stamp)?;
        for entry in &manifest.entries {
            relative(&entry.path)?;
            ensure!(entry.after.is_some(), "Invalid backup manifest");
        }
        backups.push((dir, manifest));
    }
    backups.sort_by_key(|(_, manifest)| std::cmp::Reverse(manifest.sequence));
    Ok(backups)
}

/// Undo the latest overlay. Refuse to overwrite files edited since that update.
pub fn restore(profile: &Path, core: &Core) -> Result<()> {
    let mut registry = Registry::open(profile)?;
    let target = registered(&registry, core)?;
    let root = backups(profile, core)?;
    let (backup, manifest) = history(&root)?
        .into_iter()
        .next()
        .context("No resource backup")?;
    ensure!(
        read_stamp(&target).as_deref() == Some(&manifest.applied_stamp),
        "Resource version has changed"
    );
    let changes: Vec<_> = manifest
        .entries
        .iter()
        .map(|entry| Change {
            path: entry.path.clone(),
            before: entry.after.clone(),
            after: entry.before.clone(),
        })
        .collect();
    let consumed = backup.join("restored.json");
    safe_path(&consumed)?;
    ensure!(!consumed.try_exists()?, "Conflicting backup marker");
    let undo = private_dir(&root, ".restore-")?;
    transaction(&target, &backup.join("files"), &changes, undo, || {
        ensure!(
            read_stamp(&target) == manifest.stamp,
            "Invalid restored stamp"
        );
        let marker = backup.join("manifest.json");
        fs::rename(&marker, &consumed)?;
        if let Err(error) = refresh(&mut registry, core) {
            fs::rename(&consumed, marker).context("Could not restore backup marker")?;
            return Err(error);
        }
        Ok(())
    })?;
    let _ = discard(&backup, &manifest, "restored.json");
    Ok(())
}

fn refresh(registry: &mut Registry, core: &Core) -> Result<()> {
    let row = registry
        .cores
        .iter_mut()
        .find(|c| c.id == core.id)
        .context("Missing core")?;
    row.inspect();
    ensure!(row.status == "ready", "Resource tree is incomplete");
    registry.save()
}

fn digest(path: &Path) -> Result<Option<String>> {
    safe_path(path)?;
    if !path.try_exists()? {
        return Ok(None);
    }
    ensure!(path.is_file(), "Not a regular file: {}", path.display());
    let mut hash = Sha256::new();
    io::copy(&mut File::open(path)?, &mut hash)?;
    Ok(Some(format!("{:x}", hash.finalize())))
}

fn discard(backup: &Path, manifest: &Manifest, marker: &str) -> Result<()> {
    let files = backup.join("files");
    for entry in &manifest.entries {
        if entry.before.is_none() {
            continue;
        }
        let file = files.join(&entry.path);
        ensure!(digest(&file)? == entry.before, "Backup file changed");
        fs::remove_file(&file)?;
        for dir in file.ancestors().skip(1).take_while(|dir| *dir != files) {
            if fs::remove_dir(dir).is_err() {
                break;
            }
        }
    }
    fs::remove_file(backup.join(marker))?;
    let _ = fs::remove_dir(files);
    let _ = fs::remove_dir(backup);
    Ok(())
}

// Both directions use the same journal. Keep it for manual recovery if rollback itself fails.
fn transaction(
    target: &Path,
    source: &Path,
    changes: &[Change],
    undo: TempDir,
    commit: impl FnOnce() -> Result<()>,
) -> Result<TempDir> {
    let files = undo.path().join("files");
    let mut applied = 0;
    let result = (|| {
        for change in changes {
            let current = target.join(&change.path);
            if change.before.is_some() {
                safe_path(&current)?;
                let saved = files.join(&change.path);
                fs::create_dir_all(saved.parent().unwrap())?;
                let mut copy = File::create_new(&saved)?;
                io::copy(&mut File::open(&current)?, &mut copy)?;
                copy.sync_all()?;
                ensure!(
                    digest(&saved)? == change.before,
                    "Resource changed: {}",
                    change.path
                );
            }
            replace(
                &current,
                &source.join(&change.path),
                &change.before,
                &change.after,
            )?;
            applied += 1;
        }
        commit()
    })();
    if let Err(error) = result {
        let mut failed = false;
        for change in changes[..applied].iter().rev() {
            failed |= replace(
                &target.join(&change.path),
                &files.join(&change.path),
                &change.after,
                &change.before,
            )
            .is_err();
        }
        if failed {
            bail!(
                "{error:#}; rollback incomplete, recovery files: {}",
                undo.keep().display()
            );
        }
        return Err(error);
    }
    Ok(undo)
}

fn replace(
    target: &Path,
    source: &Path,
    before: &Option<String>,
    after: &Option<String>,
) -> Result<()> {
    ensure!(
        &digest(target)? == before,
        "Resource changed: {}",
        target.display()
    );
    if after.is_none() {
        fs::remove_file(target)?;
        return Ok(());
    }
    safe_path(source)?;
    let mut temp = NamedTempFile::new_in(directory(target.parent().unwrap())?)?;
    io::copy(&mut File::open(source)?, &mut temp)?;
    temp.as_file().sync_all()?;
    ensure!(
        &digest(temp.path())? == after,
        "Damaged resource: {}",
        source.display()
    );
    safe_path(target)?;
    if before.is_some() {
        temp.persist(target)?;
    } else {
        temp.persist_noclobber(target)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        list,
        tests::{fixture, zip},
    };
    use tempfile::tempdir;

    fn stamp(day: usize) -> String {
        format!("2025-01-{day:02} 12:34:56.123")
    }

    fn apply(profile: &Path, core: &Core, day: usize) -> Result<()> {
        let source = profile.join("update.zip");
        let version = serde_json::json!({"last_updated":stamp(day)}).to_string();
        zip(
            &source,
            &[
                ("MaaResource-main/resource/tasks.json", &day.to_string()),
                ("MaaResource-main/resource/nested/new.json", "added"),
                ("MaaResource-main/resource/version.json", &version),
                ("MaaResource-main/unrelated", "unrelated"),
            ],
        )?;
        apply_archive(profile, core, &source, time(&stamp(day))?)
    }

    #[test]
    fn update_and_restore_overlay_without_touching_other_files() -> Result<()> {
        let profile = tempdir()?;
        let dir = profile.path();
        let core = fixture(dir, "local")?;
        let resources = &core.resource_path;
        fs::write(resources.join("models"), "retain")?;
        apply(dir, &core, 1)?;
        apply(dir, &core, 1)?;
        assert_eq!(history(&backups(dir, &core)?)?.len(), 1);
        assert_eq!(list(dir)?[0].resource_stamp, Some(stamp(1)));
        assert_eq!(fs::read(resources.join("tasks.json"))?, b"1");
        assert!(resources.join("nested/new.json").is_file());
        assert!(!resources.join("unrelated").exists());
        assert!(apply_archive(dir, &core, &dir.join("update.zip"), time(&stamp(2))?).is_err());
        restore(dir, &core)?;
        assert_eq!(fs::read(resources.join("tasks.json"))?, b"old");
        assert_eq!(fs::read(resources.join("models"))?, b"retain");
        assert!(!resources.join("nested/new.json").exists());
        assert!(!resources.join("version.json").exists());
        assert!(list(dir)?[0].resource_stamp.is_none());
        assert!(restore(dir, &core).is_err());
        Ok(())
    }

    #[test]
    fn only_three_most_recent_backups_are_retained() -> Result<()> {
        let profile = tempdir()?;
        let dir = profile.path();
        let core = fixture(dir, "core")?;
        for day in 1..=4 {
            apply(dir, &core, day)?;
        }
        for day in (1..=3).rev() {
            restore(dir, &core)?;
            assert_eq!(list(dir)?[0].resource_stamp, Some(stamp(day)));
        }
        assert!(restore(dir, &core).is_err());
        Ok(())
    }

    #[test]
    fn restore_preserves_user_edits_and_rolls_back_partial_work() -> Result<()> {
        let profile = tempdir()?;
        let dir = profile.path();
        let core = fixture(dir, "core")?;
        apply(dir, &core, 1)?;
        let current = core.resource_path.join("nested/new.json");
        fs::write(&current, "edits")?;
        assert!(restore(dir, &core).is_err());
        assert_eq!(fs::read(&current)?, b"edits");
        fs::write(&current, "added")?;
        let (backup, _) = history(&backups(dir, &core)?)?.remove(0);
        fs::write(backup.join("files/tasks.json"), "damaged")?;
        assert!(restore(dir, &core).is_err());
        assert_eq!(fs::read(core.resource_path.join("tasks.json"))?, b"1");
        assert_eq!(fs::read(&current)?, b"added");
        assert_eq!(read_stamp(&core.resource_path), Some(stamp(1)));
        Ok(())
    }

    #[test]
    fn failed_commit_undoes_additions_and_replacements() -> Result<()> {
        let target = tempdir()?;
        let source = tempdir()?;
        fs::write(target.path().join("existing"), "old")?;
        let mut changes = vec![];
        for path in ["existing", "new"] {
            let file = source.path().join(path);
            fs::write(&file, "new")?;
            changes.push(Change {
                path: path.into(),
                before: digest(&target.path().join(path))?,
                after: digest(&file)?,
            });
        }
        let result = transaction(target.path(), source.path(), &changes, tempdir()?, || {
            bail!("commit failed")
        });
        assert_eq!(result.unwrap_err().to_string(), "commit failed");
        assert_eq!(fs::read(target.path().join("existing"))?, b"old");
        assert!(!target.path().join("new").exists());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn symlink_and_traversal_in_target_or_backup_are_rejected() -> Result<()> {
        use std::os::unix::fs::symlink;
        let profile = tempdir()?;
        let dir = profile.path();
        let core = fixture(dir, "core")?;
        let other = tempdir()?;
        let link = core.resource_path.join("nested");
        symlink(other.path(), &link)?;
        assert!(apply(dir, &core, 1).is_err());
        assert!(!other.path().join("new.json").exists());
        fs::remove_file(link)?;
        apply(dir, &core, 1)?;
        let (backup, mut manifest) = history(&backups(dir, &core)?)?.remove(0);
        let tasks = backup.join("files/tasks.json");
        fs::remove_file(&tasks)?;
        symlink(core.resource_path.join("tasks.json"), tasks)?;
        assert!(restore(dir, &core).is_err());
        manifest.entries[0].path = "../escape".into();
        fs::write(backup.join("manifest.json"), serde_json::to_vec(&manifest)?)?;
        assert!(restore(dir, &core).is_err());
        assert_eq!(fs::read(core.resource_path.join("tasks.json"))?, b"1");
        Ok(())
    }
}
