use std::{
    collections::HashSet,
    env,
    io::{self, Read},
    net::{Ipv4Addr, TcpStream},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Mutex, OnceLock, mpsc},
    thread,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};

const PORTS: [u16; 12] = [
    16384, 16416, 16448, 16480, 16512, 7555, 5555, 5557, 62001, 62025, 62026, 21503,
];

fn env_path(key: &str) -> Option<PathBuf> {
    env::var_os(key)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

#[cfg(windows)]
fn emulator_paths(paths: &mut Vec<PathBuf>) {
    let roots = [
        env_path("ProgramFiles").unwrap_or_else(|| PathBuf::from(r"C:\Program Files")),
        env_path("ProgramFiles(x86)").unwrap_or_else(|| PathBuf::from(r"C:\Program Files (x86)")),
    ];
    for root in &roots {
        let mumu = root.join("Netease/MuMu");
        let mut installs = vec![mumu.clone()];
        for relative in [
            "configs/install_config.json",
            "configs/main/install_config.json",
        ] {
            if let Ok(bytes) = std::fs::read(mumu.join(relative))
                && let Ok(json) = serde_json::from_slice::<serde_json::Value>(&bytes)
                && let Some(dir) = json["product"]["install_dir"].as_str()
                && Path::new(dir.trim()).is_absolute()
            {
                installs.push(dir.trim().into());
            }
        }
        for dir in installs {
            paths.push(dir.join("nx_main/adb.exe"));
            if let Ok(versions) = std::fs::read_dir(dir.join("nx_device")) {
                for version in versions.flatten() {
                    paths.push(version.path().join("shell/adb.exe"));
                }
            }
        }
        paths.push(root.join("Netease/MuMuPlayer-12.0/shell/adb.exe"));
        paths.push(root.join("MuMuPlayer-12.0/shell/adb.exe"));
    }
    if let Some(ld) = env_path("LDPLAYER_HOME") {
        paths.push(ld.join("adb.exe"));
    }
    for name in [
        "LDPlayer/LDPlayer9/adb.exe",
        "LDPlayer/LDPlayer4.0/adb.exe",
        "Nox/bin/adb.exe",
        "BlueStacks_nxt/HD-Adb.exe",
        "BlueStacks/HD-Adb.exe",
    ] {
        paths.extend(roots.iter().map(|root| root.join(name)));
    }
}

fn resolve(configured: &str) -> PathBuf {
    if !configured.trim().is_empty() {
        return configured.trim().into();
    }
    let exe = if cfg!(windows) { "adb.exe" } else { "adb" };
    #[cfg(windows)]
    let home = env_path("LOCALAPPDATA")
        .or_else(|| env_path("USERPROFILE").map(|p| p.join("AppData/Local")));
    #[cfg(not(windows))]
    let home = env_path("HOME");
    let sdk = [
        env_path("ANDROID_HOME"),
        env_path("ANDROID_SDK_ROOT"),
        home.map(|p| p.join("Android/Sdk")),
    ];
    let mut paths: Vec<_> = sdk
        .into_iter()
        .flatten()
        .map(|p| p.join("platform-tools").join(exe))
        .collect();
    #[cfg(windows)]
    emulator_paths(&mut paths);
    #[cfg(not(windows))]
    paths.extend([
        PathBuf::from("/usr/bin/adb"),
        PathBuf::from("/usr/local/bin/adb"),
    ]);
    paths.extend(env::split_paths(&env::var_os("PATH").unwrap_or_default()).map(|p| p.join(exe)));
    paths
        .into_iter()
        .find(|p| p.is_absolute() && p.is_file())
        .unwrap_or_else(|| exe.into())
}

fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(
        &(Ipv4Addr::LOCALHOST, port).into(),
        Duration::from_millis(300),
    )
    .is_ok()
}

// Only claim a local daemon if this client actually reported starting it. An
// already running server, a remote server or an ambiguous failure is not ours.
static SERVER: Mutex<Option<PathBuf>> = Mutex::new(None);
static PREEXISTING: OnceLock<bool> = OnceLock::new();

fn preexisting_server() -> bool {
    if env::var_os("ADB_SERVER_SOCKET").is_some()
        || env::var_os("ANDROID_ADB_SERVER_ADDRESS").is_some()
    {
        return true;
    }
    let port = env::var("ANDROID_ADB_SERVER_PORT")
        .or_else(|_| env::var("ADB_SERVER_PORT"))
        .ok()
        .and_then(|value| value.parse().ok())
        .unwrap_or(5037);
    port_open(port)
}

/// Call once at application shutdown, after dropping all hosts, not on device disconnect.
pub fn release_adb_server() {
    let path = SERVER.lock().unwrap().take();
    if let Some(path) = path {
        let _ = run(&path, &["kill-server"], Duration::from_secs(5));
    }
}

fn run(path: &Path, args: &[&str], timeout: Duration) -> Result<(bool, String)> {
    let (reader, writer) = io::pipe()?;
    let (tx, rx) = mpsc::channel();
    // Drain concurrently: neither a full pipe nor a detached descendant keeping
    // the write end open can extend the command's deadline.
    thread::Builder::new()
        .name("maax-adb-output".into())
        .spawn(move || {
            let mut bytes = Vec::new();
            let result = reader
                .take(1_048_577)
                .read_to_end(&mut bytes)
                .map(|_| bytes);
            let _ = tx.send(result);
        })?;
    let mut child = crate::command(path)
        .args(args)
        .stdin(Stdio::null())
        .stdout(writer.try_clone()?)
        .stderr(writer)
        .spawn()
        .with_context(|| format!("cannot execute ADB: {}", path.display()))?;
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(10)),
            result => {
                let _ = child.kill();
                let _ = child.wait();
                result?;
                bail!(
                    "adb {} timed out after {}s",
                    args.join(" "),
                    timeout.as_secs()
                );
            }
        }
    };
    let bytes = rx
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .context("timed out reading ADB output")??;
    ensure!(bytes.len() <= 1_048_576, "ADB output too large");
    Ok((
        status.success(),
        String::from_utf8_lossy(&bytes).into_owned(),
    ))
}

fn adb(path: &Path, args: &[&str], seconds: u64) -> Result<(bool, String)> {
    let preexisting = *PREEXISTING.get_or_init(preexisting_server);
    let (ok, output) = run(path, args, Duration::from_secs(seconds))?;
    if !preexisting
        && output
            .lines()
            .any(|line| line.starts_with("* daemon started successfully"))
    {
        SERVER
            .lock()
            .unwrap()
            .get_or_insert_with(|| path.to_owned());
    }
    let lines = output
        .lines()
        .filter(|line| !line.starts_with('*'))
        .collect::<Vec<_>>()
        .join("\n");
    Ok((ok, lines))
}

pub fn probe(configured: &str, address: &str) -> Result<String> {
    // MaaCore will also substitute this serial into its own command templates.
    ensure!(
        !address.is_empty()
            && !address.starts_with('-')
            && address
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-_:[]".contains(&c)),
        "invalid ADB address"
    );
    let path = resolve(configured);
    let (_, connect) = adb(&path, &["connect", address], 8)?;
    if !connect.lines().any(|line| {
        let line = line.to_ascii_lowercase();
        line.starts_with("connected to ") || line.starts_with("already connected to ")
    }) {
        // A refused connect is expected for an existing USB/emulator transport.
        let (ok, state) = adb(&path, &["-s", address, "get-state"], 5)?;
        ensure!(
            ok && state.trim() == "device",
            "cannot connect to {address}: {}",
            connect
                .lines()
                .chain(state.lines())
                .find(|s| !s.is_empty())
                .unwrap_or("device unavailable")
        );
    }
    path.into_os_string()
        .into_string()
        .map_err(|_| anyhow::anyhow!("ADB path is not UTF-8"))
}

pub fn connection_config(serial: &str) -> &'static str {
    match serial
        .strip_prefix("127.0.0.1:")
        .and_then(|p| p.parse::<u16>().ok())
    {
        Some(7555) => "MuMuEmulator12",
        Some(port @ 16384..=16704) if (port - 16384) % 32 == 0 => "MuMuEmulator12",
        Some(62001 | 62025 | 62026) => "Nox",
        _ => "General",
    }
}

fn priority(serial: &str) -> u8 {
    if connection_config(serial) == "MuMuEmulator12" {
        0
    } else if serial.starts_with("127.0.0.1:") {
        1
    } else if serial.starts_with("emulator-") {
        2
    } else {
        3
    }
}

fn list(path: &Path) -> Result<Vec<String>> {
    let (ok, output) = adb(path, &["devices", "-l"], 10)?;
    ensure!(ok, "adb devices failed: {output}");
    Ok(output
        .lines()
        .filter_map(|line| {
            let mut columns = line.split_whitespace();
            let address = columns.next()?;
            (columns.next()? == "device").then(|| address.to_owned())
        })
        .collect())
}

/// List usable ADB endpoints, preferring MuMu's TCP transport over duplicate
/// emulator serials. Unknown Android ids remain distinct.
pub fn discover(adb_path: &str) -> Result<Vec<String>> {
    let path = resolve(adb_path);
    let mut devices = list(&path)?;
    let mut refresh = false;
    for port in PORTS {
        let address = format!("127.0.0.1:{port}");
        if !devices.contains(&address) && port_open(port) {
            let _ = adb(&path, &["connect", &address], 4);
            refresh = true;
        }
    }
    if refresh && let Ok(updated) = list(&path) {
        devices = updated;
    }
    devices.sort_by_key(|address| priority(address));
    let mut seen = HashSet::new();
    devices.retain(|address| {
        let result = adb(
            &path,
            &[
                "-s",
                address,
                "shell",
                "settings",
                "get",
                "secure",
                "android_id",
            ],
            4,
        );
        let id = match &result {
            Ok((true, text)) if !matches!(text.trim(), "" | "null") => text.trim(),
            _ => address,
        };
        seen.insert(id.to_owned())
    });
    Ok(devices)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn hung_adb_is_killed_and_reaped() {
        let started = Instant::now();
        let error = run(
            Path::new("/bin/sh"),
            &["-c", "exec sleep 60"],
            Duration::from_millis(50),
        )
        .unwrap_err();
        assert!(error.to_string().contains("timed out"));
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
