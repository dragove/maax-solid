use crate::{
    Core, Registry,
    archive::{self, Format, MAX_BYTES},
    paths::{self, directory, safe_path},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::{
    env::consts::{ARCH, OS},
    fs::{self, File},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    time::Duration,
};
use ureq::Agent;

const RELEASE: &str = "https://api.maa.plus/MaaAssistantArknights/api/version/stable.json";

fn get(url: &str, seconds: u64) -> Result<impl Read> {
    let agent = Agent::config_builder()
        .https_only(true)
        .user_agent("Maax")
        .max_redirects(5)
        .timeout_global(Some(Duration::from_secs(seconds)))
        .timeout_connect(Some(Duration::from_secs(30)))
        .timeout_per_read(Some(Duration::from_secs(120)))
        .build()
        .new_agent();
    let response = agent.get(url).call().context("Download request failed")?;
    ensure!(
        response.status() == 200,
        "Unexpected status: {}",
        response.status()
    );
    Ok(response.into_body().into_reader())
}

pub(super) fn metadata<T: DeserializeOwned>(url: &str) -> Result<T> {
    let mut bytes = vec![];
    let mut body = get(url, 30)?.take(4 * 1024 * 1024);
    body.read_to_end(&mut bytes)?;
    ensure!(body.limit() > 0, "Metadata too large");
    Ok(serde_json::from_slice(&bytes)?)
}

pub(super) fn download(
    url: &str,
    path: &Path,
    expected: Option<u64>,
    progress: impl Fn(u64, Option<u64>, bool),
) -> Result<()> {
    let timeout = if expected.is_some() { 3600 } else { 600 };
    let mut file = File::create_new(path)?;
    transfer(get(url, timeout)?, &mut file, expected, progress)
}

fn transfer(
    mut body: impl Read,
    file: &mut impl Write,
    expected: Option<u64>,
    progress: impl Fn(u64, Option<u64>, bool),
) -> Result<()> {
    let limit = expected.unwrap_or(MAX_BYTES);
    ensure!((1..=MAX_BYTES).contains(&limit), "Invalid archive size");
    let mut bytes = 0;
    let mut buffer = [0; 64 * 1024];
    progress(0, expected, false);
    loop {
        let n = match body.read(&mut buffer) {
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if n == 0 {
            break;
        }
        bytes += n as u64;
        ensure!(bytes <= limit, "Archive exceeds expected size");
        file.write_all(&buffer[..n])?;
        progress(bytes, expected, false);
    }
    ensure!(
        (1..=limit).contains(&bytes) && expected.is_none_or(|n| n == bytes),
        "Unexpected download size: {bytes}"
    );
    progress(bytes, expected, true);
    Ok(())
}

#[derive(Deserialize)]
struct Release {
    version: String,
    details: Details,
}

#[derive(Deserialize)]
struct Details {
    assets: Vec<Asset>,
}

#[derive(Deserialize)]
struct Asset {
    name: String,
    size: u64,
    browser_download_url: String,
    digest: Option<String>,
}

fn select(release: Release, os: &str, arch: &str) -> Result<(String, Asset)> {
    let suffix = match (os, arch) {
        ("linux", "x86_64") => "-linux-x86_64",
        ("linux", "aarch64") => "-linux-aarch64",
        ("windows", "x86_64") => "-win-x64",
        ("windows", "aarch64") => "-win-arm64",
        _ => anyhow::bail!("Unsupported MaaCore platform: {os}/{arch}"),
    };
    let version = release.version;
    paths::component(&version)?;
    ensure!(
        version.as_bytes()[0].is_ascii_alphanumeric()
            && version
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)),
        "Invalid release version"
    );
    let asset = release
        .details
        .assets
        .into_iter()
        .find(|asset| {
            !asset.name.contains("Component")
                && Format::parse(&asset.name).is_ok_and(|(_, name)| name.ends_with(suffix))
        })
        .with_context(|| format!("No full MaaCore release for {suffix}"))?;
    paths::component(&asset.name)?;
    ensure!(
        asset.browser_download_url.starts_with(
            "https://github.com/MaaAssistantArknights/MaaAssistantArknights/releases/download/"
        ),
        "Unexpected MaaCore asset origin"
    );
    Ok((version, asset))
}

/// Latest stable release with a full archive for the current platform.
pub fn latest() -> Result<String> {
    Ok(select(metadata(RELEASE)?, OS, ARCH)?.0)
}

/// Install the stable release side by side, without switching or deleting an existing core.
pub fn install(profile: &Path, progress: impl Fn(u64, Option<u64>, bool)) -> Result<Core> {
    let (version, asset) = select(metadata(RELEASE)?, OS, ARCH)?;
    install_asset(profile, &version, &asset, |url, path, size| {
        download(url, path, size, progress)
    })
}

fn stage(
    staging: &Path,
    asset: &Asset,
    fetch: impl FnOnce(&str, &Path, Option<u64>) -> Result<()>,
) -> Result<PathBuf> {
    let archive = staging.join("download");
    fetch(&asset.browser_download_url, &archive, Some(asset.size))?;
    if let Some(digest) = &asset.digest {
        let mut hash = Sha256::new();
        io::copy(&mut File::open(&archive)?, &mut hash)?;
        ensure!(
            format!("sha256:{:x}", hash.finalize()) == *digest,
            "MaaCore digest mismatch"
        );
    }
    let extracted = staging.join("extracted");
    Format::parse(&asset.name)?
        .0
        .extract(&archive, &extracted)?;
    archive::core_root(&extracted)
}

fn install_asset(
    profile: &Path,
    version: &str,
    asset: &Asset,
    fetch: impl FnOnce(&str, &Path, Option<u64>) -> Result<()>,
) -> Result<Core> {
    let cores = directory(&paths::asset_path(profile, "cores")?)?;
    let target = cores.join(version);
    safe_path(&target)?;
    if let Some(core) = crate::list(profile)?.into_iter().find(|c| {
        c.version == version && c.managed && c.source == "download" && c.status == "ready"
    }) {
        return Ok(core);
    }
    // Do not grant repair rights to an unregistered directory just because its name matches.
    ensure!(
        !target.try_exists()?,
        "Installation target already exists; repair or import it instead"
    );
    let staging = paths::private_dir(&cores, ".staging-")?;
    let root = stage(staging.path(), asset, fetch)?;
    let mut registry = Registry::open(profile)?;
    safe_path(&target)?;
    ensure!(!target.try_exists()?, "Installation target already exists");
    fs::rename(&root, &target)?;
    match registry.register(&target, true, Some(version)) {
        Ok(core) => Ok(core),
        Err(error) => {
            fs::rename(target, root).context("Could not roll back failed installation")?;
            Err(error)
        }
    }
}

/// Only replace a download in this profile, never a local import or a relocated tree.
pub fn repair(profile: &Path, id: &str, progress: impl Fn(u64, Option<u64>, bool)) -> Result<()> {
    let (version, asset) = select(metadata(RELEASE)?, OS, ARCH)?;
    repair_asset(profile, id, &version, &asset, |url, path, size| {
        download(url, path, size, progress)
    })
}

fn repair_asset(
    profile: &Path,
    id: &str,
    version: &str,
    asset: &Asset,
    fetch: impl FnOnce(&str, &Path, Option<u64>) -> Result<()>,
) -> Result<()> {
    let cores = directory(&paths::asset_path(profile, "cores")?)?;
    let target = cores.join(version);
    let eligible = |registry: &Registry| -> Result<()> {
        safe_path(&target)?;
        ensure!(
            registry.cores.iter().any(|c| c.id == id
                && c.managed
                && c.source == "download"
                && c.version == version
                && c.root == target),
            "Only the current stable download in the native cores directory can be repaired"
        );
        ensure!(
            !target.try_exists()? || target.is_dir(),
            "Invalid repair target"
        );
        ensure!(
            !registry
                .cores
                .iter()
                .any(|c| c.id != id && c.root.starts_with(&target)),
            "Another registered installation is inside the repair target"
        );
        Ok(())
    };
    eligible(&Registry::open(profile)?)?;
    let staging = paths::private_dir(&cores, ".repair-")?;
    let root = stage(staging.path(), asset, fetch)?;
    let registry = Registry::open(profile)?;
    eligible(&registry)?;
    let backup = staging.path().join("original");
    let existed = target.try_exists()?;
    if existed {
        fs::rename(&target, &backup)?;
    }
    // The path and ID are unchanged. Registry::open re-reads status and stamp on every load.
    if let Err(install_error) = fs::rename(root, &target) {
        if !existed || fs::rename(&backup, &target).is_ok() {
            return Err(install_error.into());
        }
        // Never drop the only copy of the old installation on a failed rollback.
        let _ = staging.keep();
        return Err(install_error)
            .with_context(|| format!("Restore the original from {}", backup.display()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{LIBRARY, tests::zip};
    use tempfile::tempdir;

    fn asset(name: &str) -> Asset {
        Asset {
            name: name.into(),
            size: 100,
            browser_download_url: format!(
                "https://github.com/MaaAssistantArknights/MaaAssistantArknights/releases/download/v1/{name}"
            ),
            digest: None,
        }
    }

    #[test]
    fn selects_full_archives_for_all_supported_targets() -> Result<()> {
        let release = || Release {
            version: "v1".into(),
            details: Details {
                assets: [
                    "Component-win-x64.zip",
                    "core-win-x64.zip",
                    "core-win-arm64.zip",
                    "core-linux-x86_64.tar.gz",
                    "core-linux-aarch64.tar.gz",
                ]
                .map(asset)
                .into(),
            },
        };
        for (os, arch, name) in [
            ("windows", "x86_64", "core-win-x64.zip"),
            ("windows", "aarch64", "core-win-arm64.zip"),
            ("linux", "x86_64", "core-linux-x86_64.tar.gz"),
            ("linux", "aarch64", "core-linux-aarch64.tar.gz"),
        ] {
            assert_eq!(select(release(), os, arch)?.1.name, name);
        }
        assert!(select(release(), "linux", "x86").is_err());
        assert!(
            select(
                Release {
                    version: "..".into(),
                    ..release()
                },
                "linux",
                "x86_64"
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn progress_finishes_only_after_a_complete_download() -> Result<()> {
        let last = std::cell::Cell::new(None);
        let report = |n, total, done| last.set(Some((n, total, done)));
        let mut file = Vec::new();
        for size in [Some(2), Some(4)] {
            assert!(transfer(&b"abc"[..], &mut io::sink(), size, report).is_err());
            assert!(!last.get().unwrap().2);
        }
        transfer(&b"abc"[..], &mut file, None, report)?;
        assert_eq!(file, b"abc");
        assert_eq!(last.get(), Some((3, None, true)));
        Ok(())
    }

    #[test]
    fn rejects_a_mismatched_release_digest() -> Result<()> {
        let profile = tempdir()?;
        let mut asset = asset("core.zip");
        asset.digest = Some("sha256:invalid".into());
        let result = install_asset(profile.path(), "v1", &asset, |_, path, _| {
            zip(path, &[(LIBRARY, "native"), ("resource/config.json", "{}")])
        });
        assert_eq!(result.unwrap_err().to_string(), "MaaCore digest mismatch");
        assert_eq!(fs::read_dir(profile.path().join("cores"))?.count(), 0);
        Ok(())
    }

    #[test]
    fn repair_is_staged_and_relocation_preserves_registration() -> Result<()> {
        let dir = tempdir()?;
        let profile = dir.path();
        let asset = asset("maa.zip");
        let fetch = |_: &str, path: &Path, _: Option<u64>| {
            zip(path, &[(LIBRARY, "native"), ("resource/config.json", "{}")])
        };
        let core = install_asset(profile, "v1", &asset, fetch)?;
        let repair = || repair_asset(profile, &core.id, "v1", &asset, fetch);
        fs::remove_file(&core.lib_path)?;
        assert!(
            repair_asset(profile, &core.id, "v1", &asset, |_, path, _| {
                zip(path, &[(LIBRARY, "incomplete")])
            })
            .is_err()
        );
        assert!(core.resource_path.join("config.json").is_file());
        assert!(!core.lib_path.exists());
        repair()?;
        assert_eq!(crate::list(profile)?, std::slice::from_ref(&core));

        let other = directory(&profile.join("other"))?;
        let target = other.join("v1");
        fs::create_dir(&target)?;
        assert!(crate::relocate(profile, &core.id, &other).is_err());
        assert!(core.lib_path.is_file());
        fs::remove_dir(&target)?;
        crate::relocate(profile, &core.id, &other)?;
        assert!(!core.root.exists());
        let moved = install_asset(profile, "v1", &asset, |_, _, _| panic!())?;
        assert_eq!(moved.id, core.id);
        assert_eq!(moved.root, target);
        assert!(moved.lib_path.is_file());
        assert!(repair().is_err());
        assert!(crate::relocate(profile, &core.id, &moved.resource_path).is_err());
        assert_eq!(crate::list(profile)?, [moved]);
        Ok(())
    }

    #[test]
    fn staged_install_is_idempotent_and_does_not_clean_foreign_files() -> Result<()> {
        let profile = tempdir()?;
        let asset = asset("maa.zip");
        let install = |version: &str| {
            install_asset(profile.path(), version, &asset, |_, path, _| {
                zip(path, &[(LIBRARY, "native"), ("resource/config.json", "{}")])
            })
        };
        let core = install("v1")?;
        assert!(core.managed);
        assert_eq!(core.source, "download");
        assert_eq!(
            install_asset(profile.path(), "v1", &asset, |_, _, _| panic!())?,
            core
        );
        let partial = profile.path().join("cores/v2");
        fs::create_dir(&partial)?;
        fs::write(partial.join("user-file"), "keep")?;
        assert!(install("v2").is_err());
        assert!(partial.join("user-file").exists());
        assert!(
            install_asset(profile.path(), "v3", &asset, |_, path, _| Ok(fs::write(
                path, "bad"
            )?))
            .is_err()
        );
        assert_eq!(fs::read_dir(profile.path().join("cores"))?.count(), 2);
        Ok(())
    }
}
