use crate::{LIBRARY, paths};
use anyhow::{Context, Result, bail, ensure};
use flate2::read::GzDecoder;
use std::{
    cell::Cell,
    fs::{self, File},
    io::{self, BufReader, Read},
    path::{Path, PathBuf},
};
use zip::unstable::read::ZipIterable;

pub(super) const MAX_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const MAX_ENTRIES: usize = 200_000;
const MAX_HEADER: u64 = 1024 * 1024;

// tar buffers GNU long names and PAX metadata before yielding an entry. Limit
// those reads independently of the file payloads, which are streamed to disk.
struct HeaderBudget<'a, R> {
    input: R,
    remaining: &'a Cell<u64>,
}

impl<R: Read> Read for HeaderBudget<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let remaining = self.remaining.get();
        if remaining == 0 {
            return Err(io::Error::other("Oversized TAR metadata"));
        }
        let read = (&mut self.input).take(remaining).read(buf)?;
        self.remaining.set(remaining - read as u64);
        Ok(read)
    }
}

pub(super) enum Format {
    Zip,
    Tar,
}

impl Format {
    pub fn parse(name: &str) -> Result<(Self, &str)> {
        let lower = name.to_ascii_lowercase();
        for (suffix, kind) in [
            (".zip", Self::Zip),
            (".tar.gz", Self::Tar),
            (".tgz", Self::Tar),
        ] {
            if lower.ends_with(suffix) {
                return Ok((kind, &name[..name.len() - suffix.len()]));
            }
        }
        bail!("Unsupported MaaCore archive: {name}")
    }

    // The caller owns a new, private staging area. Never extract over existing files.
    pub fn extract(self, source: &Path, dest: &Path) -> Result<()> {
        fs::create_dir(dest)?;
        let input = || File::open(source).map(BufReader::new);
        let mut remaining = MAX_BYTES;
        ensure!(
            fs::metadata(source)?.len() <= MAX_BYTES,
            "Archive too large"
        );
        match self {
            Self::Zip => {
                let mut zip = ZipIterable::try_new(input()?, Default::default())?
                    .enforce_header_consistency(true);
                ensure!(zip.len() <= MAX_ENTRIES, "Too many ZIP entries");
                let mut files = zip.files_with_reader(input()?, Default::default())?;
                while let Some(file) = files.next() {
                    let file = file?;
                    let mode = file.unix_mode().unwrap_or_default();
                    ensure!(
                        !file.encrypted() && matches!(mode & 0o170000, 0 | 0o100000 | 0o040000),
                        "Unsafe ZIP entry"
                    );
                    let name = file.name()?.into_owned();
                    let dir = file.is_dir();
                    write_entry(dest, &name, dir, file.size(), file, &mut remaining)?;
                }
            }
            Self::Tar => {
                // Bound header/padding and trailing decompression as well as extracted file bytes.
                let stream = GzDecoder::new(input()?).take(MAX_BYTES + 256 * 1024 * 1024);
                let budget = Cell::new(MAX_HEADER);
                let mut tar = tar::Archive::new(HeaderBudget {
                    input: stream,
                    remaining: &budget,
                });
                let mut aliases = Vec::new();
                for (index, entry) in tar.entries()?.enumerate() {
                    ensure!(index < MAX_ENTRIES, "Too many TAR entries");
                    let entry = entry?;
                    let name = String::from_utf8(entry.path_bytes().into_owned())?;
                    let kind = entry.header().entry_type();
                    if kind.is_symlink() {
                        ensure!(
                            aliases.len() < 1024 && entry.size() == 0,
                            "Invalid TAR link"
                        );
                        budget.set(MAX_HEADER);
                        // Linux releases can contain same-directory SONAME aliases. Materialize
                        // them as ordinary files, never filesystem links or extraction parents.
                        let link = entry.link_name_bytes().context("Missing library alias")?;
                        let link = std::str::from_utf8(&link)?.trim_start_matches("./");
                        paths::component(link)?;
                        let name = name.trim_start_matches("./");
                        paths::relative(name)?;
                        let alias = dest.join(name);
                        ensure!(
                            alias.file_name().unwrap().to_string_lossy().contains(".so")
                                && link.contains(".so"),
                            "Unsafe TAR link"
                        );
                        aliases.push((alias.with_file_name(link), alias));
                        continue;
                    }
                    ensure!(kind.is_dir() || kind.is_file(), "Unsafe TAR entry: {name}");
                    ensure!(entry.size() <= remaining, "TAR entry too large");
                    budget.set(entry.size() + MAX_HEADER);
                    write_entry(
                        dest,
                        &name,
                        kind.is_dir(),
                        entry.size(),
                        entry,
                        &mut remaining,
                    )?;
                }
                let mut stream = tar.into_inner().input;
                io::copy(&mut stream, &mut io::sink())?; // Check the gzip trailer.
                ensure!(stream.limit() > 0, "Oversized TAR stream");
                // Resolve chains only through files actually extracted into the private tree.
                for _ in 0..8 {
                    let mut pending = Vec::new();
                    for (source, alias) in aliases {
                        if !source.is_file() {
                            pending.push((source, alias));
                            continue;
                        }
                        write_file(
                            &alias,
                            source.metadata()?.len(),
                            File::open(source)?,
                            &mut remaining,
                        )?;
                    }
                    aliases = pending;
                    if aliases.is_empty() {
                        break;
                    }
                }
                ensure!(aliases.is_empty(), "Unresolved TAR link");
            }
        }
        Ok(())
    }
}

fn write_entry(
    dest: &Path,
    name: &str,
    dir: bool,
    size: u64,
    input: impl Read,
    remaining: &mut u64,
) -> Result<()> {
    let name = name.trim_start_matches("./");
    if dir && size == 0 && matches!(name, "" | ".") {
        return Ok(());
    }
    let name = if dir {
        name.strip_suffix('/').unwrap_or(name)
    } else {
        name
    };
    paths::relative(name)?;
    let path = dest.join(name);
    if dir {
        ensure!(size == 0, "Invalid directory entry");
        fs::create_dir_all(path)?;
        Ok(())
    } else {
        fs::create_dir_all(path.parent().unwrap())?;
        write_file(&path, size, input, remaining)
    }
}

fn write_file(path: &Path, size: u64, input: impl Read, remaining: &mut u64) -> Result<()> {
    ensure!(size <= *remaining, "Archive exceeds 2 GiB expanded");
    let mut output = File::create_new(path)?;
    let written = io::copy(&mut input.take(size + 1), &mut output)?;
    ensure!(written == size, "Invalid archive entry size");
    *remaining -= size;
    Ok(())
}

pub(super) fn core_root(dir: &Path) -> Result<PathBuf> {
    let valid =
        |root: &Path| root.join(LIBRARY).is_file() && root.join("resource/config.json").is_file();
    if valid(dir) {
        return Ok(dir.into());
    }
    let mut root = None;
    for entry in fs::read_dir(dir)? {
        let path = entry?.path();
        if valid(&path) {
            ensure!(root.is_none(), "Ambiguous MaaCore archive");
            root = Some(path);
        }
    }
    root.with_context(|| format!("Archive must contain {LIBRARY} and resource/config.json"))
}
