//! Loaded only by the helper binary. All handle operations run on its command
//! thread; MaaCore may invoke the callback on any thread, including during Drop.
use std::{
    ffi::{CStr, CString, c_char, c_void},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::{self, Receiver, Sender},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use libloading::Library;
use serde_json::Value;

use crate::protocol::{Event, MAX_PNG};

type Handle = *mut c_void;
type Str = *const c_char;
type Callback = unsafe extern "C" fn(i32, Str, *mut c_void);

pub struct Core {
    _library: Library,
    client: CString,
    create: unsafe extern "C" fn(Callback, *mut c_void) -> Handle,
    destroy: unsafe extern "C" fn(Handle),
    option: unsafe extern "C" fn(Handle, i32, Str) -> u8,
    connect: unsafe extern "C" fn(Handle, Str, Str, Str, u8) -> i32,
    append: unsafe extern "C" fn(Handle, Str, Str) -> i32,
    start: unsafe extern "C" fn(Handle) -> u8,
    stop: unsafe extern "C" fn(Handle) -> u8,
    connected: unsafe extern "C" fn(Handle) -> u8,
    capture: unsafe extern "C" fn(Handle, u8) -> i32,
    image: unsafe extern "C" fn(Handle, *mut u8, u64) -> u64,
}

fn directory(path: &Path) -> Result<CString> {
    Ok(CString::new(
        path.to_str().context("MaaCore requires UTF-8 paths")?,
    )?)
}

impl Core {
    pub fn load(root: &Path, user_dir: &Path, client: &str) -> Result<Self> {
        let name = if cfg!(windows) {
            "MaaCore.dll"
        } else {
            "libMaaCore.so"
        };
        ensure!(
            root.is_absolute() && root.join("resource/config.json").is_file(),
            "missing resource/config.json under {}",
            root.display()
        );
        let overlay = match client {
            "Official" | "Bilibili" => None,
            "YoStarEN" | "YoStarJP" | "YoStarKR" | "txwy" => {
                Some(root.join("resource/global").join(client))
            }
            _ => bail!("unknown client type: {client}"),
        };
        std::fs::create_dir_all(user_dir)?;
        let path = root.join(name);
        // SAFETY: MaaCore's C ABI. The library stays loaded until all borrowing
        // sessions have destroyed their handles and joined their callback threads.
        unsafe {
            let lib = Library::new(&path).with_context(|| format!("loading {}", path.display()))?;
            let set_user = lib.get::<unsafe extern "C" fn(Str) -> u8>("AsstSetUserDir")?;
            let load = lib.get::<unsafe extern "C" fn(Str) -> u8>("AsstLoadResource")?;
            ensure!(
                set_user(directory(user_dir)?.as_ptr()) == 1,
                "AsstSetUserDir failed: {}",
                user_dir.display()
            );
            for dir in std::iter::once(root).chain(overlay.as_deref()) {
                ensure!(
                    load(directory(dir)?.as_ptr()) == 1,
                    "AsstLoadResource failed: {}",
                    dir.display()
                );
            }
            Ok(Self {
                client: CString::new(client)?,
                create: *lib.get("AsstCreateEx")?,
                destroy: *lib.get("AsstDestroy")?,
                option: *lib.get("AsstSetInstanceOption")?,
                connect: *lib.get("AsstAsyncConnect")?,
                append: *lib.get("AsstAppendTask")?,
                start: *lib.get("AsstStart")?,
                stop: *lib.get("AsstStop")?,
                connected: *lib.get("AsstConnected")?,
                capture: *lib.get("AsstAsyncScreencap")?,
                image: *lib.get("AsstGetImage")?,
                _library: lib,
            })
        }
    }

    pub fn connect(
        &self,
        id: String,
        adb: &str,
        address: &str,
        config: &str,
        touch: &str,
    ) -> Result<Session<'_>> {
        let adb = CString::new(adb)?;
        let address = CString::new(address)?;
        let config = CString::new(if config.is_empty() { "General" } else { config })?;
        let touch = CString::new(touch)?;
        // Reserve capacity per callback, not a 20,000-slot ring for every
        // idle device. Counts include callbacks already waiting in pending.
        let (sender, receiver) = mpsc::channel();
        let context = Arc::new(Callbacks {
            sender,
            count: AtomicUsize::new(0),
            bytes: AtomicUsize::new(0),
            overflow: AtomicBool::new(false),
        });
        // The shared allocation is stable until AsstDestroy returns.
        let handle = unsafe { (self.create)(enqueue, Arc::as_ptr(&context).cast_mut().cast()) };
        ensure!(!handle.is_null(), "AsstCreateEx returned null");
        let mut session = Session {
            core: self,
            handle,
            id,
            context,
            receiver,
            pending: Vec::new(),
            pending_bytes: 0,
        };
        let call = unsafe {
            ensure!(
                (self.option)(handle, 2, touch.as_ptr()) == 1,
                "MaaCore rejected touch mode"
            );
            ensure!(
                (self.option)(handle, 6, self.client.as_ptr()) == 1,
                "MaaCore rejected client type"
            );
            (self.connect)(handle, adb.as_ptr(), address.as_ptr(), config.as_ptr(), 0)
        };
        session.wait_for("Connect", call, Duration::from_secs(60))?;
        Ok(session)
    }
}

const MAX_EVENTS: usize = 20_000;
const MAX_BYTES: usize = 32 * 1024 * 1024;

struct Raw(i32, Vec<u8>);

struct Callbacks {
    sender: Sender<Raw>,
    count: AtomicUsize,
    bytes: AtomicUsize,
    overflow: AtomicBool,
}

// SAFETY: MaaCore supplies a borrowed, nul-terminated payload and the user
// pointer passed to AsstCreateEx. Do not parse, log, block or call MaaCore here.
unsafe extern "C" fn enqueue(msg: i32, json: Str, arg: *mut c_void) {
    let callbacks = unsafe { &*arg.cast::<Callbacks>() };
    let bytes = if json.is_null() {
        &[][..]
    } else {
        unsafe { CStr::from_ptr(json) }.to_bytes()
    };
    if callbacks.overflow.load(Ordering::Acquire) {
        return;
    }
    if bytes.len() > MAX_BYTES
        || callbacks.count.fetch_add(1, Ordering::Relaxed) >= MAX_EVENTS
        || callbacks.bytes.fetch_add(bytes.len(), Ordering::Relaxed) > MAX_BYTES - bytes.len()
        || callbacks.sender.send(Raw(msg, bytes.to_vec())).is_err()
    {
        callbacks.overflow.store(true, Ordering::Release);
    }
}

pub struct Session<'a> {
    core: &'a Core,
    handle: Handle,
    id: String,
    context: Arc<Callbacks>,
    receiver: Receiver<Raw>,
    pending: Vec<Event>,
    pending_bytes: usize,
}

impl Drop for Session<'_> {
    fn drop(&mut self) {
        // Unlike a JS trampoline, enqueue runs directly on the native thread
        // and never waits for this thread, even if the mailbox is full.
        unsafe { (self.core.destroy)(self.handle) }
    }
}

impl Session<'_> {
    fn queue(&mut self, Raw(msg, raw): Raw) -> &Value {
        // Never let a lost run completion look like a healthy, running device.
        if self.pending.len() >= MAX_EVENTS || self.context.overflow.load(Ordering::Acquire) {
            std::process::exit(2);
        }
        self.pending_bytes += raw.len();
        let details = serde_json::from_slice::<Value>(&raw)
            .ok()
            .filter(Value::is_object)
            .unwrap_or_else(|| Value::Object(Default::default()));
        self.pending.push(Event {
            id: self.id.clone(),
            msg,
            details,
        });
        &self.pending.last().unwrap().details
    }

    pub fn drain(&mut self, events: &mut Vec<Event>) {
        while let Ok(raw) = self.receiver.try_recv() {
            self.queue(raw);
        }
        let count = self.pending.len();
        events.append(&mut self.pending);
        if self.context.overflow.load(Ordering::Acquire) {
            std::process::exit(2);
        }
        self.context
            .bytes
            .fetch_sub(std::mem::take(&mut self.pending_bytes), Ordering::Relaxed);
        self.context.count.fetch_sub(count, Ordering::Relaxed);
    }

    fn wait_for(&mut self, what: &str, call: i32, timeout: Duration) -> Result<()> {
        ensure!(call > 0, "AsstAsync{what} failed to return a call id");
        let end = Instant::now() + timeout;
        loop {
            let remaining = end.saturating_duration_since(Instant::now());
            ensure!(!remaining.is_zero(), "MaaCore {what} timed out");
            let raw = self
                .receiver
                .recv_timeout(remaining)
                .with_context(|| format!("MaaCore {what} timed out"))?;
            let msg = raw.0;
            let payload = self.queue(raw);
            if what == "Connect" && msg == 2 && payload["what"] == "ConnectFailed" {
                bail!(
                    "{}",
                    payload["why"]
                        .as_str()
                        .unwrap_or("MaaCore connection failed")
                );
            }
            // Some versions omit the id on Connect. Each handle connects only
            // once; screenshots always need the exact id, never a cached image.
            if msg != 4
                || payload["what"] != what
                || !(payload["async_call_id"] == call
                    || (what == "Connect" && payload.get("async_call_id").is_none()))
            {
                continue;
            }
            let details = &payload["details"];
            ensure!(
                details["ret"] == true,
                "MaaCore {what} failed: {}",
                details["error"].as_str().unwrap_or("no details")
            );
            return Ok(());
        }
    }

    pub fn start(&self, tasks: Vec<(String, Value)>) -> Result<Vec<i32>> {
        ensure!(!tasks.is_empty(), "empty task queue");
        let tasks = tasks
            .into_iter()
            .map(|(kind, params)| {
                ensure!(params.is_object(), "expected a parameter object for {kind}");
                Ok((
                    CString::new(kind)?,
                    CString::new(serde_json::to_vec(&params)?)?,
                ))
            })
            .collect::<Result<Vec<_>>>()?;
        let mut ids = Vec::with_capacity(tasks.len());
        for (kind, params) in tasks {
            let id = unsafe { (self.core.append)(self.handle, kind.as_ptr(), params.as_ptr()) };
            if id <= 0 {
                if !ids.is_empty() {
                    self.rollback();
                }
                bail!("MaaCore rejected task {}", kind.to_string_lossy());
            }
            ids.push(id);
        }
        if unsafe { (self.core.start)(self.handle) } != 1 {
            self.rollback();
            bail!("AsstStart failed");
        }
        Ok(ids)
    }

    fn rollback(&self) {
        // A poisoned queue cannot be reused: a subsequent start might run it twice.
        if self.stop().is_err() {
            std::process::exit(3);
        }
    }

    pub fn stop(&self) -> Result<()> {
        ensure!(
            unsafe { (self.core.stop)(self.handle) } == 1,
            "AsstStop failed"
        );
        Ok(())
    }

    pub fn capture(&mut self) -> Result<Vec<u8>> {
        ensure!(
            unsafe { (self.core.connected)(self.handle) } == 1,
            "device is not connected"
        );
        let call = unsafe { (self.core.capture)(self.handle, 0) };
        self.wait_for("Screencap", call, Duration::from_secs(25))?;
        for size in [MAX_PNG / 2, MAX_PNG] {
            let mut png = vec![0; size];
            let written = unsafe { (self.core.image)(self.handle, png.as_mut_ptr(), size as u64) };
            if written == u64::MAX {
                continue;
            }
            ensure!(
                (24..=size as u64).contains(&written),
                "invalid screenshot length"
            );
            png.truncate(written as usize);
            ensure!(
                png.starts_with(b"\x89PNG\r\n\x1a\n")
                    && &png[12..16] == b"IHDR"
                    && png[16..20] != [0; 4]
                    && png[20..24] != [0; 4],
                "invalid PNG screenshot"
            );
            return Ok(png);
        }
        bail!("screenshot exceeds the 16 MiB capture buffer")
    }
}
