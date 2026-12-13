//! Repack NSH's desktop directory after adding our separate MaaCore host.
use std::{fs::File, io, path::Path};

use anyhow::{Context, Result, ensure};
use flate2::{Compression, write::GzEncoder};
use tempfile::NamedTempFile;
use walkdir::WalkDir;
use zip::{ZipWriter, write::SimpleFileOptions};

fn package(out: &Path, windows: bool) -> Result<()> {
    let app = out.join("Maax");
    let required: &[&str] = if windows {
        &["Maax.exe", "maax-host.exe"]
    } else {
        &["Maax", "maax-host"]
    };
    for exe in required {
        ensure!(app.join(exe).is_file(), "Missing {exe} in NSH package");
    }
    let mut archive = NamedTempFile::new_in(out)?;
    let name = if windows {
        let mut zip = ZipWriter::new(archive.as_file_mut());
        for entry in WalkDir::new(&app) {
            let entry = entry?;
            if entry.file_type().is_dir() {
                continue;
            }
            ensure!(entry.file_type().is_file(), "Unexpected link in package");
            let name = entry
                .path()
                .strip_prefix(out)?
                .to_str()
                .context("Invalid ZIP path")?;
            zip.start_file(name.replace('\\', "/"), SimpleFileOptions::default())?;
            io::copy(&mut File::open(entry.path())?, &mut zip)?;
        }
        zip.finish()?;
        "Maax.zip"
    } else {
        let mut tar = tar::Builder::new(GzEncoder::new(
            archive.as_file_mut(),
            Compression::default(),
        ));
        tar.follow_symlinks(false);
        tar.append_dir_all("Maax", &app)?;
        tar.into_inner()?.finish()?;
        "Maax.tar.gz"
    };
    archive.as_file().sync_all()?;
    archive.persist(out.join(name))?;
    Ok(())
}

fn main() -> Result<()> {
    package(Path::new(".nsh/out"), cfg!(windows))
}

#[test]
fn both_archives_contain_the_host_and_bundle() -> Result<()> {
    use std::fs;

    let dir = tempfile::tempdir()?;
    let out = dir.path();
    let app = out.join("Maax");
    fs::create_dir_all(app.join("nsh"))?;
    fs::write(app.join("nsh/bundle.nshc"), "bundle")?;
    for windows in [true, false] {
        let ext = if windows { ".exe" } else { "" };
        fs::write(app.join(format!("Maax{ext}")), "runner")?;
        assert!(package(out, windows).is_err());
        let host = format!("Maax/maax-host{ext}");
        fs::write(out.join(&host), "host")?;
        package(out, windows)?;
        let dest = tempfile::tempdir()?;
        if windows {
            zip::ZipArchive::new(File::open(out.join("Maax.zip"))?)?.extract(dest.path())?;
        } else {
            let gzip = flate2::read::GzDecoder::new(File::open(out.join("Maax.tar.gz"))?);
            tar::Archive::new(gzip).unpack(dest.path())?;
        }
        assert_eq!(
            fs::read(dest.path().join(format!("Maax/Maax{ext}")))?,
            b"runner"
        );
        assert_eq!(fs::read(dest.path().join(&host))?, b"host");
        assert_eq!(
            fs::read(dest.path().join("Maax/nsh/bundle.nshc"))?,
            b"bundle"
        );
    }
    Ok(())
}
