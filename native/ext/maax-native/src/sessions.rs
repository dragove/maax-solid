//! One isolated host per device. Never hold the registry lock across a host RPC:
//! a slow ADB handshake must not stall another device's queue or callback drain.
use anyhow::{Context, Result, ensure};
use maax_engine::{Event, Host};
use maax_profile::{self as profile, Device, HistoryEntry, HistoryTask, Task, now};
use serde::Serialize;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex},
};
use uuid::Uuid;

struct Session {
    host: Host,
    run: Option<Run>,
}

type Slot = Arc<Mutex<Option<Session>>>;
static SESSIONS: LazyLock<Mutex<HashMap<String, Slot>>> = LazyLock::new(Default::default);

pub fn while_disconnected<T>(action: impl FnOnce() -> Result<T>) -> Result<T> {
    let sessions = SESSIONS.lock().unwrap();
    ensure!(
        sessions.is_empty(),
        "Disconnect devices before changing MaaCore"
    );
    action()
}

fn executable() -> Result<PathBuf> {
    if cfg!(debug_assertions)
        && let Some(path) = std::env::var_os("MAAX_HOST")
    {
        return Ok(path.into());
    }
    Ok(std::env::current_exe()?
        .with_file_name(format!("maax-host{}", std::env::consts::EXE_SUFFIX)))
}

fn spawn(root: &Path, id: &str) -> Result<Session> {
    let data = profile::load_config(root)?;
    let core = crate::selected_core(root, &data.settings)?;
    let device = data
        .workspace
        .devices
        .iter()
        .find(|d| d.id == id)
        .context("Unknown device")?;
    let settings = data.settings;
    let adb = if device.adb_path.is_empty() {
        &settings.adb_path
    } else {
        &device.adb_path
    };
    let config = if device.config.is_empty() {
        &settings.connection_config
    } else {
        &device.config
    };
    // IDs can come from imported JSON, not necessarily from our UUID generator.
    let key = Uuid::new_v5(&Uuid::NAMESPACE_OID, format!("{}:{id}", core.id).as_bytes());
    let mut host = Host::spawn(
        &executable()?,
        &core.root,
        &maax_cores::asset_path(root, "maa")?.join(key.to_string()),
        &device.client_type,
    )?;
    host.connect(id, adb, &device.address, config, &settings.touch_mode)?;
    Ok(Session { host, run: None })
}

pub fn connect(root: &Path, id: String) -> Result<()> {
    let slot = Slot::default();
    let mut guard = slot.lock().unwrap();
    {
        let mut sessions = SESSIONS
            .try_lock()
            .map_err(|_| anyhow::anyhow!("MaaCore is busy"))?;
        ensure!(!sessions.contains_key(&id), "Already connected");
        sessions.insert(id.clone(), slot.clone());
    }
    match spawn(root, &id) {
        Ok(session) => {
            *guard = Some(session);
            Ok(())
        }
        Err(err) => {
            SESSIONS.lock().unwrap().remove(&id);
            Err(err)
        }
    }
}

fn slot(id: &str) -> Result<Slot> {
    SESSIONS
        .lock()
        .unwrap()
        .get(id)
        .cloned()
        .context("Device disconnected")
}

pub fn disconnect(id: &str) -> Result<()> {
    let slot = slot(id)?;
    let mut guard = slot.lock().unwrap();
    let session = guard.as_ref().context("Device disconnected")?;
    ensure!(session.run.is_none(), "Stop the current run first");
    drop(guard.take());
    SESSIONS.lock().unwrap().remove(id);
    Ok(())
}

pub fn capture(id: &str) -> Result<Vec<u8>> {
    slot(id)?
        .lock()
        .unwrap()
        .as_mut()
        .context("Device disconnected")?
        .host
        .capture(id)
}

struct Run {
    entry: HistoryEntry,
    ids: Vec<i32>,
    config_ids: Vec<String>,
}

impl Run {
    fn new(
        device: &Device,
        plan_id: Option<String>,
        plan_name: Option<String>,
        tasks: &[Task],
    ) -> Self {
        Self {
            ids: Vec::new(),
            config_ids: tasks.iter().map(|task| task.id.clone()).collect(),
            entry: HistoryEntry {
                id: Uuid::new_v4().to_string(),
                device_id: device.id.clone(),
                device_name: device.name.clone(),
                plan_id,
                plan_name,
                started_at: now(),
                status: "running".into(),
                tasks: tasks
                    .iter()
                    .map(|task| HistoryTask {
                        r#type: task.r#type.clone(),
                        name: if task.name.is_empty() {
                            &task.r#type
                        } else {
                            &task.name
                        }
                        .clone(),
                        status: "pending".into(),
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            },
        }
    }

    fn finish(&mut self, status: &str) {
        if self.entry.status != "running" {
            return;
        }
        self.entry.status = status.into();
        self.entry.ended_at = now().max(self.entry.started_at);
        for task in &mut self.entry.tasks {
            if matches!(task.status.as_str(), "pending" | "running") {
                task.status = if status == "failed" {
                    "failed"
                } else {
                    "stopped"
                }
                .into();
                task.ended_at = Some(self.entry.ended_at);
            }
        }
    }

    fn callback(&mut self, event: &Event) {
        if self.entry.status != "running" {
            return;
        }
        match event.msg {
            3 => self.finish(if self.entry.tasks.iter().any(|t| t.status == "failed") {
                "failed"
            } else {
                "completed"
            }),
            10004 => self.finish("stopped"),
            10000..=10002 => {
                let Some(id) = event.details["taskid"].as_i64() else {
                    return;
                };
                let Some(index) = self.ids.iter().position(|&n| i64::from(n) == id) else {
                    return;
                };
                let task = &mut self.entry.tasks[index];
                if task.ended_at.is_some() {
                    return;
                }
                if event.msg == 10001 {
                    task.status = "running".into();
                    task.started_at = Some(now());
                } else {
                    task.status = if event.msg == 10000 {
                        "failed"
                    } else {
                        "completed"
                    }
                    .into();
                    task.ended_at = Some(now());
                }
            }
            _ => {}
        }
    }
}

impl Session {
    // Keep the terminal snapshot for retry if persisting it failed.
    fn record(&mut self, root: &Path) -> Result<Option<HistoryEntry>> {
        if let Some(run) = &self.run
            && run.entry.status != "running"
        {
            profile::record(root, run.entry.clone())?;
            return Ok(self.run.take().map(|r| r.entry));
        }
        Ok(None)
    }
}

pub fn start(root: &Path, id: &str, plan_id: Option<String>, tasks: Vec<Task>) -> Result<()> {
    let slot = slot(id)?;
    let mut guard = slot.lock().unwrap();
    let session = guard.as_mut().context("Device disconnected")?;
    ensure!(session.run.is_none(), "Already running");
    ensure!(
        !tasks.is_empty() && tasks.iter().all(|t| t.enabled),
        "No valid tasks"
    );
    for task in &tasks {
        profile::validate_task(task)?;
    }
    let data = profile::load_config(root)?;
    let device = data
        .workspace
        .devices
        .iter()
        .find(|d| d.id == id)
        .context("Unknown device")?;
    let name = plan_id
        .as_ref()
        .map(|pid| {
            data.workspace
                .plans
                .iter()
                .find(|p| p.id == *pid && p.device_id == id)
                .map(|p| p.name.clone())
                .context("Unknown plan")
        })
        .transpose()?;
    let mut run = Run::new(device, plan_id, name, &tasks);
    let batch: Vec<_> = tasks.into_iter().map(|t| (t.r#type, t.params)).collect();
    match session.host.start(id, &batch) {
        Ok(ids) => {
            run.ids = ids;
            session.run = Some(run);
            Ok(())
        }
        Err(err) => {
            run.finish("failed");
            session.run = Some(run);
            session.record(root)?;
            Err(err)
        }
    }
}

pub fn stop(root: &Path, id: &str) -> Result<Option<HistoryEntry>> {
    let slot = slot(id)?;
    let mut guard = slot.lock().unwrap();
    let session = guard.as_mut().context("Device disconnected")?;
    if let Some(run) = &mut session.run {
        session.host.stop(id)?;
        run.finish("stopped");
    }
    session.record(root)
}

// Serialize events directly into the bridge response. Building a JSON value
// first would duplicate the entire payload, including recognition results.
#[derive(Default, Serialize)]
pub struct EventBatch {
    events: Vec<Event>,
    #[serde(skip_serializing_if = "Option::is_none")]
    statuses: Option<HashMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    finished: Option<HistoryEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

pub fn poll(root: &Path, id: &str) -> Result<EventBatch> {
    let slot = slot(id)?;
    let mut guard = slot.lock().unwrap();
    let session = guard.as_mut().context("Device disconnected")?;
    let events = match session.host.drain() {
        Ok(events) => events,
        Err(err) => {
            if let Some(run) = &mut session.run {
                run.finish("failed");
            }
            session.record(root)?;
            drop(guard.take());
            SESSIONS.lock().unwrap().remove(id);
            return Ok(EventBatch {
                error: Some(format!("{err:#}")),
                ..Default::default()
            });
        }
    };
    if let Some(run) = &mut session.run {
        for event in &events {
            run.callback(event);
        }
    }
    let statuses = session
        .run
        .as_ref()
        .filter(|_| events.iter().any(|e| matches!(e.msg, 10000..=10002)))
        .map(|run| {
            run.config_ids
                .iter()
                .zip(&run.entry.tasks)
                .map(|(id, task)| (id.clone(), task.status.clone()))
                .collect()
        });
    Ok(EventBatch {
        events,
        statuses,
        finished: session.record(root)?,
        error: None,
    })
}

pub fn shutdown(root: &Path) -> Result<()> {
    let slots: Vec<_> = SESSIONS.lock().unwrap().drain().collect();
    let mut result = Ok(());
    for (id, slot) in slots {
        if let Some(mut session) = slot.lock().unwrap().take()
            && let Some(run) = &mut session.run
        {
            run.finish(if session.host.stop(&id).is_ok() {
                "stopped"
            } else {
                "failed"
            });
            result = result.and(session.record(root).map(|_| ()));
        }
    }
    maax_engine::release_adb_server();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn chain_error_wins_and_late_events_cannot_change_a_finished_run() {
        let task = Task {
            r#type: "Fight".into(),
            ..Default::default()
        };
        let mut run = Run::new(&Device::default(), None, None, &[task.clone(), task]);
        run.ids = vec![8, 4];
        let mut event = Event::default();
        event.details = json!({"taskid":4});
        for msg in [10001, 10000, 3, 10002, 10004, 3] {
            event.msg = msg;
            run.callback(&event);
        }
        assert_eq!(run.entry.status, "failed");
        assert!(run.entry.tasks[0].started_at.is_none());
        assert!(run.entry.tasks[1].started_at.is_some());
        assert!(
            run.entry
                .tasks
                .iter()
                .all(|t| t.status == "failed" && t.ended_at.is_some())
        );
    }
}
