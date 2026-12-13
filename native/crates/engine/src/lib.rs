//! Blocking client for one isolated core and client type. After a transport error
//! discard this host, reconnect its devices on a new host and never replay a run.
mod adb;
mod protocol;

use std::{
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, Sender},
    thread,
    time::Duration,
};

use anyhow::{Context, Result, bail, ensure};
use protocol::{MAX_PNG, Reply, Request, read_frame, read_json, write_json};
use serde_json::Value;

pub use adb::{connection_config, discover, release_adb_server};
pub use protocol::Event;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

/// One command at a time. A timeout invalidates the entire transport, so
/// neither a late response nor a partially queued run can ever be reused.
pub struct Host {
    child: Child,
    requests: Sender<Request>,
    replies: Receiver<Result<Reply>>,
    closed: bool,
}

fn command(path: &Path) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new(path);
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        cmd
    }
    #[cfg(not(windows))]
    Command::new(path)
}

impl Host {
    pub fn spawn(
        executable: &Path,
        root: &Path,
        user_dir: &Path,
        client_type: &str,
    ) -> Result<Self> {
        let root = std::path::absolute(root)?;
        let mut cmd = command(executable);
        #[cfg(windows)]
        {
            // Scope DLL resolution to this child. Never change the app's own search path.
            let path = std::env::var_os("PATH").unwrap_or_default();
            cmd.env(
                "PATH",
                std::env::join_paths(
                    std::iter::once(root.clone()).chain(std::env::split_paths(&path)),
                )?,
            );
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .with_context(|| format!("launch maax-host: {}", executable.display()))?;
        let mut input = child.stdin.take().unwrap();
        let mut output = child.stdout.take().unwrap();
        let (requests, incoming) = mpsc::channel();
        let (responses, replies) = mpsc::channel();
        let mut host = Self {
            child,
            requests,
            replies,
            closed: false,
        };

        // Cover blocked writes as well as reads with the caller's deadline.
        thread::Builder::new()
            .name("maax-host-ipc".into())
            .spawn(move || {
                for request in incoming {
                    let response = (|| -> Result<Reply> {
                        write_json(&mut input, &request)?;
                        let mut reply = read_json(&mut output)?;
                        if let Reply::Png(bytes) = &mut reply {
                            *bytes = read_frame(&mut output, MAX_PNG)?;
                        }
                        Ok(reply)
                    })();
                    let failed = response.is_err();
                    if responses.send(response).is_err() || failed {
                        break;
                    }
                }
            })?;
        host.ready(
            Request::Init {
                root,
                user_dir: std::path::absolute(user_dir)?,
                client_type: client_type.into(),
            },
            Duration::from_secs(120),
        )?;
        Ok(host)
    }

    fn request(&mut self, request: Request, timeout: Duration) -> Result<Reply> {
        ensure!(!self.closed, "MaaCore host is no longer running");
        let exchange = || {
            self.requests
                .send(request)
                .context("host transport closed")?;
            self.replies
                .recv_timeout(timeout)
                .context("waiting for host reply")?
        };
        match exchange() {
            Ok(Reply::Error(message)) => bail!("{message}"),
            Ok(reply) => Ok(reply),
            Err(error) => {
                let status = self.child.try_wait().ok().flatten();
                self.terminate();
                if let Some(status) = status {
                    bail!("MaaCore host exited ({status}): {error:#}");
                }
                bail!("MaaCore host failed: {error:#}");
            }
        }
    }

    fn ready(&mut self, request: Request, timeout: Duration) -> Result<()> {
        ensure!(
            matches!(self.request(request, timeout)?, Reply::Ready),
            "invalid host reply"
        );
        Ok(())
    }

    /// Resolve and probe ADB before asking MaaCore to start its uncancellable connection.
    pub fn connect(
        &mut self,
        id: &str,
        adb: &str,
        address: &str,
        config: &str,
        touch: &str,
    ) -> Result<()> {
        ensure!(!self.closed, "MaaCore host is no longer running");
        let path = adb::probe(adb, address)?;
        self.ready(
            Request::Connect {
                id: id.into(),
                adb: path,
                address: address.into(),
                config: config.into(),
                touch: touch.into(),
            },
            Duration::from_secs(65),
        )
    }

    /// Submit a complete queue. Returns native task ids in input order.
    pub fn start(&mut self, id: &str, tasks: &[(String, Value)]) -> Result<Vec<i32>> {
        match self.request(
            Request::Start {
                id: id.into(),
                tasks: tasks.to_vec(),
            },
            REQUEST_TIMEOUT,
        )? {
            Reply::Tasks(ids) => Ok(ids),
            _ => bail!("invalid start reply"),
        }
    }

    pub fn stop(&mut self, id: &str) -> Result<()> {
        self.ready(Request::Stop(id.into()), REQUEST_TIMEOUT)
    }

    pub fn capture(&mut self, id: &str) -> Result<Vec<u8>> {
        match self.request(Request::Capture(id.into()), REQUEST_TIMEOUT)? {
            Reply::Png(bytes) => Ok(bytes),
            _ => bail!("invalid capture reply"),
        }
    }

    pub fn disconnect(&mut self, id: &str) -> Result<()> {
        self.ready(Request::Disconnect(id.into()), REQUEST_TIMEOUT)
    }

    /// Poll regularly, including while idle. A failed poll means the host is lost.
    pub fn drain(&mut self) -> Result<Vec<Event>> {
        match self.request(Request::Drain, REQUEST_TIMEOUT)? {
            Reply::Events(events) => Ok(events),
            _ => bail!("invalid callback reply"),
        }
    }

    fn terminate(&mut self) {
        self.closed = true;
        let _ = self.child.kill();
        // Reap before returning: Windows holds the DLL lock until process exit.
        let _ = self.child.wait();
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        if !self.closed {
            let _ = self.ready(Request::Shutdown, Duration::from_secs(5));
            if !self.closed {
                self.terminate();
            }
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn timeout_reaps_the_process_and_invalidates_the_host() {
        let (requests, _rx) = mpsc::channel();
        let (_tx, replies) = mpsc::channel();
        let mut host = Host {
            child: Command::new("sleep").arg("60").spawn().unwrap(),
            requests,
            replies,
            closed: false,
        };
        assert!(
            host.request(Request::Drain, Duration::from_millis(30))
                .is_err()
        );
        assert!(host.child.try_wait().unwrap().is_some());
        assert!(host.drain().is_err());
    }
}
