mod core;
mod protocol;

use std::{collections::HashMap, fs::File, io, sync::mpsc, thread};

use anyhow::{Context, Result, bail, ensure};
use core::{Core, Session};
use protocol::{Reply, Request, read_json, write_frame, write_json};

// Duplicate the inherited pipes to non-inheritable file handles *before* loading
// any DLL. Neither native stdout chatter nor an adb subprocess can speak IPC.
fn private_pipes() -> Result<(File, File)> {
    #[cfg(unix)]
    let (input, output, null) = {
        use std::os::fd::AsFd;
        (
            File::from(io::stdin().as_fd().try_clone_to_owned()?),
            File::from(io::stdout().as_fd().try_clone_to_owned()?),
            c"/dev/null",
        )
    };
    #[cfg(windows)]
    let (input, output, null) = {
        use std::os::windows::io::AsHandle;
        (
            File::from(io::stdin().as_handle().try_clone_to_owned()?),
            File::from(io::stdout().as_handle().try_clone_to_owned()?),
            c"NUL",
        )
    };
    // No other threads or library code exist yet. dup2 redirects the CRT's
    // standard descriptors (on Windows this also updates the standard handles).
    unsafe {
        let fd = libc::open(null.as_ptr(), libc::O_RDWR);
        ensure!(fd >= 2, "cannot open null device");
        let stdin = libc::dup2(fd, 0);
        let stdout = libc::dup2(fd, 1);
        libc::close(fd);
        ensure!(stdin >= 0 && stdout >= 0, "cannot redirect host stdio");
    }
    Ok((input, output))
}

fn execute<'a>(
    core: &'a Core,
    sessions: &mut HashMap<String, Session<'a>>,
    request: Request,
) -> Result<Reply> {
    match request {
        Request::Init { .. } => bail!("MaaCore already initialized"),
        Request::Connect {
            id,
            adb,
            address,
            config,
            touch,
        } => {
            // Destroy before reuse: even an old, late Connect cannot reach the new mailbox.
            sessions.remove(&id);
            let session = core.connect(id.clone(), &adb, &address, &config, &touch)?;
            sessions.insert(id, session);
        }
        Request::Start { id, tasks } => {
            let session = sessions.get(&id).context("unknown session")?;
            return Ok(Reply::Tasks(session.start(tasks)?));
        }
        Request::Stop(id) => sessions.get(&id).context("unknown session")?.stop()?,
        Request::Capture(id) => {
            let session = sessions.get_mut(&id).context("unknown session")?;
            return Ok(Reply::Png(session.capture()?));
        }
        Request::Disconnect(id) => {
            sessions.remove(&id);
        }
        Request::Drain => {
            let mut events = Vec::new();
            for session in sessions.values_mut() {
                session.drain(&mut events);
            }
            return Ok(Reply::Events(events));
        }
        Request::Shutdown => sessions.clear(),
    }
    Ok(Reply::Ready)
}

fn main() -> Result<()> {
    let (mut input, mut output) = private_pipes()?;
    let (tx, rx) = mpsc::sync_channel(1);
    // EOF is a parent-death signal, even when the command thread is blocked in native code.
    thread::Builder::new()
        .name("maax-parent".into())
        .spawn(move || {
            while let Ok(request) = read_json::<Request>(&mut input) {
                if tx.send(request).is_err() {
                    return;
                }
            }
            unsafe { libc::_exit(1) }
        })?;

    let Request::Init {
        root,
        user_dir,
        client_type,
    } = rx.recv()?
    else {
        bail!("expected a host initialization request");
    };
    let core = match Core::load(&root, &user_dir, &client_type) {
        Ok(core) => core,
        Err(error) => return write_json(&mut output, &Reply::Error(format!("{error:#}"))),
    };
    write_json(&mut output, &Reply::Ready)?;
    let mut sessions = HashMap::new();
    for request in rx {
        let shutdown = matches!(request, Request::Shutdown);
        let reply = execute(&core, &mut sessions, request)
            .unwrap_or_else(|error| Reply::Error(format!("{error:#}")));
        write_json(&mut output, &reply)?;
        if let Reply::Png(bytes) = reply {
            write_frame(&mut output, &bytes)?;
        }
        if shutdown {
            break;
        }
    }
    Ok(())
}
