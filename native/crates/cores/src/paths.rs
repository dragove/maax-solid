use anyhow::{Result, bail, ensure};
use std::{
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
};

/// Check every existing component, including broken links and Windows junctions.
pub(super) fn safe_path(path: &Path) -> Result<()> {
    let mut current = PathBuf::new();
    for part in path.components() {
        ensure!(
            part != Component::ParentDir,
            "Unsafe path: {}",
            path.display()
        );
        current.push(part);
        if !matches!(part, Component::Normal(_)) {
            continue;
        }
        match fs::symlink_metadata(&current) {
            Ok(meta) => {
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    ensure!(
                        meta.file_attributes() & 0x400 == 0,
                        "Reparse point: {}",
                        current.display()
                    );
                }
                ensure!(
                    meta.is_dir() || meta.is_file(),
                    "Unsafe path: {}",
                    current.display()
                );
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

pub(super) fn regular(path: &Path) -> bool {
    safe_path(path).is_ok() && path.is_file()
}

/// Old profiles store absolute core and assignment paths. Keep existing asset
/// trees in place; a new profile never creates the old intermediate directory.
pub fn asset_path(profile: &Path, name: &str) -> Result<PathBuf> {
    component(name)?;
    let current = profile.join(name);
    safe_path(&current)?;
    if current.try_exists()? {
        return Ok(current);
    }
    let legacy = profile.join("native").join(name);
    safe_path(&legacy)?;
    Ok(if legacy.try_exists()? {
        legacy
    } else {
        current
    })
}

pub(super) fn directory(path: &Path) -> Result<PathBuf> {
    safe_path(path)?;
    fs::create_dir_all(path)?;
    Ok(dunce::canonicalize(path)?)
}

pub(super) fn private_dir(parent: &Path, prefix: &str) -> Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(0o700));
    }
    Ok(builder.prefix(prefix).tempdir_in(parent)?)
}

// Validate the portable subset even when a Windows archive is opened on Linux.
pub(super) fn component(name: &str) -> Result<()> {
    ensure!(
        !name.is_empty()
            && !name.ends_with(['.', ' '])
            && !name.contains(['/', '\\', ':', '<', '>', '"', '|', '?', '*'])
            && !name.chars().any(char::is_control),
        "Unsafe path component: {name:?}"
    );
    let stem = name
        .split('.')
        .next()
        .unwrap()
        .trim_end()
        .to_ascii_uppercase();
    if matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || (stem.starts_with("COM") || stem.starts_with("LPT"))
        && matches!(
            &stem[3..],
            "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
        )
    {
        bail!("Reserved device name: {name}");
    }
    Ok(())
}

pub(super) fn relative(name: &str) -> Result<()> {
    ensure!(
        name.len() <= 4096 && name.split('/').count() <= 128,
        "Path too long"
    );
    for part in name.split('/') {
        component(part)?;
    }
    Ok(())
}
