use std::collections::{HashMap, HashSet};

use anyhow::{Result, ensure};

use crate::{HistoryEntry, Schedule, Settings, Task, Workspace, schedule_time};

fn present(value: &str) -> bool {
    !value.trim().is_empty() && !value.contains('\0')
}

fn client(value: &str) -> bool {
    matches!(
        value,
        "Official" | "Bilibili" | "txwy" | "YoStarEN" | "YoStarJP" | "YoStarKR"
    )
}

fn task_type(value: &str) -> bool {
    matches!(
        value,
        "StartUp"
            | "Fight"
            | "Recruit"
            | "Infrast"
            | "Mall"
            | "Award"
            | "Roguelike"
            | "Reclamation"
            | "Copilot"
            | "SSSCopilot"
            | "ParadoxCopilot"
            | "Depot"
            | "OperBox"
            | "Custom"
            | "SingleStep"
            | "VideoRecognition"
            | "CloseDown"
    )
}

fn timestamp(ms: i64) -> bool {
    // Stay within the range of JavaScript Date.
    (0..=8_640_000_000_000_000).contains(&ms)
}

pub fn settings(value: &Settings) -> Result<()> {
    ensure!(
        matches!(value.theme.as_str(), "dark" | "light" | "system"),
        "invalid theme"
    );
    ensure!(
        matches!(value.locale.as_str(), "zh-CN" | "en-US"),
        "invalid locale"
    );
    ensure!(client(&value.client_type), "invalid clientType");
    ensure!(
        matches!(value.touch_mode.as_str(), "maatouch" | "minitouch" | "adb"),
        "invalid touchMode"
    );
    ensure!(
        value.active_core_id.as_deref().is_none_or(present),
        "invalid activeCoreId"
    );
    ensure!(
        !value.adb_path.contains('\0') && !value.connection_config.contains('\0'),
        "invalid connection settings"
    );
    Ok(())
}

pub fn validate_task(t: &Task) -> Result<()> {
    ensure!(
        present(&t.id) && task_type(&t.r#type) && t.params.is_object() && timestamp(t.created_at),
        "invalid task: {}",
        t.id
    );
    Ok(())
}

pub fn workspace(value: &Workspace) -> Result<()> {
    let mut devices = HashSet::new();
    for d in &value.devices {
        ensure!(
            present(&d.id) && devices.insert(&d.id),
            "invalid or duplicate device id"
        );
        ensure!(
            present(&d.name)
                && present(&d.address)
                && !d.address.starts_with('-')
                && client(&d.client_type)
                && !d.adb_path.contains('\0')
                && !d.config.contains('\0'),
            "invalid device: {}",
            d.id
        );
        ensure!(
            timestamp(d.created_at) && d.last_connected_at.is_none_or(timestamp),
            "invalid device timestamp"
        );
    }
    let mut plans = HashMap::new();
    for p in &value.plans {
        ensure!(
            present(&p.id) && plans.insert(&p.id, &p.device_id).is_none(),
            "invalid or duplicate plan id"
        );
        ensure!(
            devices.contains(&p.device_id) && present(&p.name),
            "invalid plan: {}",
            p.id
        );
        ensure!(
            timestamp(p.created_at) && timestamp(p.updated_at),
            "invalid plan timestamp"
        );
        let mut tasks = HashSet::new();
        for t in &p.tasks {
            validate_task(t)?;
            ensure!(tasks.insert(&t.id), "duplicate task id");
        }
    }
    for d in &value.devices {
        if let Some(id) = &d.active_plan_id {
            ensure!(
                plans.get(id).copied() == Some(&d.id),
                "invalid active plan for device: {}",
                d.id
            );
        }
    }
    Ok(())
}

pub fn history(entries: &[HistoryEntry]) -> Result<()> {
    let mut runs = HashSet::new();
    for entry in entries {
        ensure!(
            present(&entry.id) && runs.insert(&entry.id),
            "invalid or duplicate run id"
        );
        ensure!(
            present(&entry.device_id) && entry.plan_id.as_deref().is_none_or(present),
            "invalid run device or plan id"
        );
        ensure!(
            matches!(entry.status.as_str(), "completed" | "stopped" | "failed"),
            "non-terminal run status"
        );
        ensure!(
            timestamp(entry.started_at)
                && timestamp(entry.ended_at)
                && entry.started_at <= entry.ended_at,
            "invalid run timestamps"
        );
        for t in &entry.tasks {
            ensure!(
                task_type(&t.r#type)
                    && matches!(
                        t.status.as_str(),
                        "pending" | "running" | "completed" | "stopped" | "failed"
                    ),
                "invalid history task"
            );
            ensure!(
                t.started_at.is_none_or(timestamp) && t.ended_at.is_none_or(timestamp),
                "invalid history task timestamp"
            );
        }
    }
    Ok(())
}

pub fn schedules(entries: &[Schedule]) -> Result<()> {
    let mut devices = HashSet::new();
    for s in entries {
        ensure!(
            present(&s.device_id) && devices.insert(&s.device_id),
            "invalid or duplicate schedule device id"
        );
        ensure!(
            s.plan_id.as_deref().is_none_or(present),
            "invalid schedule plan id"
        );
        ensure!(
            schedule_time(&s.time).is_some(),
            "expected schedule time HH:mm"
        );
        ensure!(
            !s.weekdays.is_empty() && s.weekdays.iter().all(|&day| day <= 6),
            "expected schedule weekdays 0–6"
        );
        ensure!(
            s.last_triggered_at.is_none_or(timestamp),
            "invalid lastTriggeredAt"
        );
        ensure!(
            matches!(
                s.last_status.as_deref(),
                None | Some("started" | "skipped" | "failed")
            ),
            "invalid lastStatus"
        );
    }
    Ok(())
}
