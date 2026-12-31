use super::*;
use flate2::{Compression, write::GzEncoder};
use std::io::Write;
use tempfile::tempdir;
use zip::{ZipWriter, write::SimpleFileOptions};

#[test]
fn digests_keep_the_on_disk_format_across_chunks() -> Result<()> {
    assert_eq!(hex(&[0, 1, 15, 16, 255]), "00010f10ff");
    let dir = tempdir()?;
    let file = dir.path().join("archive");
    fs::write(&file, vec![b'a'; 1_000_000])?;
    assert_eq!(
        file_sha256(&file)?,
        "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0"
    );
    Ok(())
}

#[test]
fn existing_asset_trees_keep_their_absolute_paths() -> Result<()> {
    let dir = tempdir()?;
    let root = dir.path();
    for name in ["cores", "resource-backups", "copilot", "maa"] {
        assert_eq!(asset_path(root, name)?, root.join(name));
        let old = root.join("native").join(name);
        fs::create_dir_all(&old)?;
        assert_eq!(asset_path(root, name)?, old);
        fs::create_dir(root.join(name))?;
        assert_eq!(asset_path(root, name)?, root.join(name));
    }
    Ok(())
}

pub(super) fn fixture(profile: &Path, name: &str) -> Result<Core> {
    let core = profile.join(name);
    fs::create_dir_all(core.join("resource"))?;
    fs::write(core.join(LIBRARY), b"native")?;
    fs::write(core.join("resource/config.json"), "{}")?;
    fs::write(core.join("resource/tasks.json"), "old")?;
    import(profile, &core)
}

pub(super) fn zip(path: &Path, entries: &[(&str, &str)]) -> Result<()> {
    let mut writer = ZipWriter::new(File::create(path)?);
    for (name, data) in entries {
        writer.start_file(name, SimpleFileOptions::default())?;
        writer.write_all(data.as_bytes())?;
    }
    writer.finish()?;
    Ok(())
}

#[test]
fn only_small_local_avatar_images_are_exposed() -> Result<()> {
    let profile = tempdir()?;
    let core = fixture(profile.path(), "core")?;
    let dir = directory(&core.resource_path.join("template/avatar"))?;
    let png = include_bytes!("../../../assets/logo.png");
    fs::write(dir.join("char_1.png"), png)?;
    fs::write(dir.join("bad.png"), b"not an image")?;
    fs::write(dir.parent().unwrap().join("outside.png"), png)?;
    assert_eq!(core.avatar("char_1").as_deref(), Some(png.as_slice()));
    assert!(core.avatar("../outside").is_none());
    assert!(core.avatar("bad").is_none());
    assert!(core.avatar("unknown").is_none());
    Ok(())
}

#[test]
fn directory_registry_refresh_and_remove_without_deletion() -> Result<()> {
    let profile = tempdir()?;
    let dir = profile.path();
    let core = fixture(dir, "MAA-v5.2.0-linux-x86_64")?;
    assert_eq!(core.version, "v5.2.0-linux");
    assert!(!core.managed);
    assert_eq!(core.id.len(), 16);
    assert!(core.id.starts_with("local:"));
    let newer = fixture(dir, "v5.10.1")?;
    fs::write(
        core.resource_path.join("version.json"),
        r#"{"last_updated":"2025-01-01 00:00:00.000"}"#,
    )?;
    let again = import(dir, &core.root)?;
    assert_eq!(again.id, core.id);
    assert_eq!(list(dir)?, vec![newer.clone(), again]);
    let file: serde_json::Value =
        serde_json::from_slice(&fs::read(dir.join("config/cores.json"))?)?;
    assert_eq!(file[1]["resourceStamp"], "2025-01-01 00:00:00.000");
    assert_eq!(file[1]["libPath"], serde_json::to_value(&core.lib_path)?);
    assert!(file[0].get("resourceStamp").is_none());

    fs::remove_file(core.resource_path.join("config.json"))?;
    assert_eq!(list(dir)?[1].status, "broken");
    assert!(list(dir)?[1].resource_stamp.is_none());
    fs::remove_file(&core.lib_path)?;
    assert_eq!(list(dir)?[1].status, "missing");
    remove(dir, &newer.id)?;
    assert!(newer.lib_path.is_file());
    assert_eq!(list(dir)?.len(), 1);
    Ok(())
}

#[test]
fn parallel_imports_and_corrupt_registry() -> Result<()> {
    let profile = tempdir()?;
    std::thread::scope(|scope| {
        for name in ["v1", "v2", "v3"] {
            let dir = profile.path();
            scope.spawn(move || fixture(dir, name).unwrap());
        }
    });
    assert_eq!(list(profile.path())?.len(), 3);
    let file = profile.path().join("config/cores.json");
    fs::write(&file, "not json")?;
    assert!(fixture(profile.path(), "v4").is_err());
    assert_eq!(fs::read_to_string(file)?, "not json");
    Ok(())
}

#[test]
fn nested_zip_archive_is_private_and_managed() -> Result<()> {
    let profile = tempdir()?;
    let source = profile.path().join("v5.1.0.ZIP");
    zip(
        &source,
        &[
            (&format!("core/{LIBRARY}"), "native"),
            ("core/resource/config.json", "{}"),
        ],
    )?;
    let core = import(profile.path(), &source)?;
    assert!(core.managed);
    assert_eq!(core.version, "v5.1.0");
    assert_eq!(core.source, "import");
    assert!(
        core.root
            .starts_with(dunce::canonicalize(profile.path())?.join("cores"))
    );
    assert_eq!(fs::read(&core.lib_path)?, b"native");
    remove(profile.path(), &core.id)?;
    assert!(core.lib_path.is_file());
    assert!(source.exists());
    Ok(())
}

#[test]
fn rejects_zip_traversal_duplicates_and_links_without_partial_installs() -> Result<()> {
    let profile = tempdir()?;
    let source = profile.path().join("v1.zip");
    for name in [
        "../escape",
        "/absolute",
        "C:/win",
        "a/../../b",
        r"dir\file",
        "CON.txt",
        "abc:ads",
        "./resource/config.json",
    ] {
        zip(
            &source,
            &[
                (LIBRARY, "native"),
                ("resource/config.json", "{}"),
                (name, "bad"),
            ],
        )?;
        assert!(import(profile.path(), &source).is_err(), "{name}");
    }
    let mut writer = ZipWriter::new(File::create(&source)?);
    writer.add_symlink("link", "../escape", SimpleFileOptions::default())?;
    writer.finish()?;
    assert!(
        archive::Format::Zip
            .extract(&source, &profile.path().join("test"))
            .is_err()
    );
    assert_eq!(fs::read_dir(profile.path().join("cores"))?.count(), 0);
    assert!(list(profile.path())?.is_empty());
    Ok(())
}

fn tar(path: &Path, link: &str) -> Result<()> {
    let mut tar = tar::Builder::new(GzEncoder::new(File::create(path)?, Compression::fast()));
    for name in [LIBRARY, "resource/config.json", "libdep.so.1"] {
        let mut header = tar::Header::new_gnu();
        header.set_mode(0o644);
        header.set_size(2);
        header.set_cksum();
        tar.append_data(&mut header, name, &b"{}"[..])?;
    }
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::Symlink);
    header.set_size(0);
    header.set_mode(0o777);
    tar.append_link(&mut header, "libdep.so", link)?;
    tar.into_inner()?.finish()?;
    Ok(())
}

#[test]
fn limits_tar_metadata_before_buffering_extended_headers() -> Result<()> {
    let profile = tempdir()?;
    let source = profile.path().join("bomb.tgz");
    let mut tar = tar::Builder::new(GzEncoder::new(File::create(&source)?, Compression::fast()));
    let mut header = tar::Header::new_gnu();
    header.set_entry_type(tar::EntryType::GNULongName);
    header.set_size(2 * 1024 * 1024);
    header.set_cksum();
    tar.append(
        &header,
        std::io::Read::take(std::io::repeat(1), 2 * 1024 * 1024),
    )?;
    tar.into_inner()?.finish()?;
    let result = import(profile.path(), &source);
    assert!(format!("{:#}", result.unwrap_err()).contains("Oversized TAR metadata"));
    Ok(())
}

#[test]
fn tar_materializes_only_local_library_aliases_and_checks_gzip_crc() -> Result<()> {
    let profile = tempdir()?;
    let source = profile.path().join("core.tar.gz");
    tar(&source, "../libdep.so.1")?;
    assert!(import(profile.path(), &source).is_err());
    tar(&source, "libdep.so.1")?;
    let core = import(profile.path(), &source)?;
    let dep = core.root.join("libdep.so");
    assert!(!dep.is_symlink());
    assert_eq!(fs::read(&dep)?, b"{}");
    let mut bytes = fs::read(&source)?;
    let end = bytes.len();
    bytes[end - 8] ^= 1;
    fs::write(&source, bytes)?;
    assert!(import(profile.path(), &source).is_err());
    assert_eq!(list(profile.path())?, vec![core]);
    Ok(())
}

#[cfg(unix)]
#[test]
fn links_cannot_redirect_registry_or_core_writes() -> Result<()> {
    use std::os::unix::fs::symlink;
    let profile = tempdir()?;
    let other = tempdir()?;
    let core = fixture(profile.path(), "real")?;
    let link = profile.path().join("fake");
    symlink(&core.root, &link)?;
    assert!(import(profile.path(), &link).is_err());
    let config = profile.path().join("config/cores.json");
    fs::remove_file(&config)?;
    let outside = other.path().join("file");
    fs::write(&outside, "[]")?;
    symlink(&outside, &config)?;
    assert!(import(profile.path(), &core.root).is_err());
    assert_eq!(fs::read_to_string(outside)?, "[]");
    symlink(other.path(), profile.path().join("cores"))?;
    let archive = profile.path().join("v1.zip");
    zip(
        &archive,
        &[(LIBRARY, "native"), ("resource/config.json", "{}")],
    )?;
    assert!(import(profile.path(), &archive).is_err());
    assert_eq!(fs::read_dir(other.path())?.count(), 1);
    Ok(())
}
