use std::{fs, path::Path, thread};

use jiff::{civil::date, tz::TimeZone};
use maax_profile::*;
use serde_json::{Value, json};
use tempfile::tempdir;

fn write(dir: &Path, name: &str, value: Value) {
    fs::write(dir.join(name), serde_json::to_vec(&value).unwrap()).unwrap();
}

fn workspace() -> Value {
    json!({
        "devices": [{
            "id": "d", "name": "Device", "address": "emulator-1",
            "adbPath": "/untrusted/device", "config": "General", "clientType": "Official",
            "remark": "", "activePlanId": "p", "createdAt": 100, "vendor": "custom"
        }],
        "plans": [{
            "id": "p", "deviceId": "d", "name": "Daily", "createdAt": 100, "updatedAt": 200,
            "tasks": [{
                "id": "t", "type": "Fight", "name": "", "enabled": true,
                "params": { "stage": "1-7", "custom": [1, true, null] }, "createdAt": 100,
                "extension": { "a": 1 }
            }]
        }],
        "version": 2
    })
}

fn run(id: &str) -> HistoryEntry {
    serde_json::from_value(json!({
        "id": id, "deviceId": "d", "deviceName": "Device", "status": "completed",
        "startedAt": 100, "endedAt": 200, "tasks": [
            { "type": "Fight", "name": "Fight", "status": "completed", "count": 2 }
        ]
    }))
    .unwrap()
}

fn schedule() -> Schedule {
    serde_json::from_value(json!({
        "deviceId": "d", "planId": "p", "enabled": true, "time": "09:00", "weekdays": [1],
        "lastTriggeredAt": 300, "lastStatus": "failed", "lastMessage": "offline"
    }))
    .unwrap()
}

#[test]
fn empty_load_is_read_only_and_native_saves_round_trip() {
    let root = tempdir().unwrap();
    let root = root.path();
    let mut settings = load(root).unwrap().settings;
    assert!(!root.join("config").exists());
    assert_eq!(settings.theme, "dark");
    assert_eq!(settings.locale, "zh-CN");
    assert!(
        settings.confirm_before_download && settings.notify_on_complete && settings.close_to_tray
    );
    settings.active_core_id = Some("local:1".into());
    settings.adb_path = "/native/adb".into();
    save_settings(root, &settings).unwrap();
    save_workspace(root, &serde_json::from_value(workspace()).unwrap()).unwrap();
    save_schedules(root, &[schedule()]).unwrap();
    let p = load(root).unwrap();
    assert_eq!(p.settings.active_core_id.as_deref(), Some("local:1"));
    assert_eq!(p.settings.adb_path, "/native/adb");
    assert_eq!(serde_json::to_value(p.workspace).unwrap(), workspace());
    assert_eq!(p.schedules[0].last_message.as_deref(), Some("offline"));
}

#[test]
fn legacy_config_moves_once_without_rewriting_assets_or_overwriting_files() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    let old = root.join("native");
    migrate_config(root).unwrap();
    assert!(!old.exists());
    record(&old, run("original")).unwrap();
    write(&old.join("config"), "cores.json", json!([{"id":"core"}]));
    fs::create_dir(old.join("cores")).unwrap();
    migrate_config(root).unwrap();
    assert!(root.join("config/cores.json").is_file());
    assert!(old.join("cores").is_dir());
    assert!(!old.join("config").exists());
    record(&old, run("other")).unwrap();
    migrate_config(root).unwrap();
    assert_eq!(load_history(root).unwrap()[0].id, "original");
    assert_eq!(load_history(&old).unwrap()[0].id, "other");
}

#[test]
fn overview_preserves_latest_per_device_and_commands_skip_history() {
    let temp = tempdir().unwrap();
    let root = temp.path();
    record(root, run("old")).unwrap();
    let mut other = run("second");
    other.device_id = "other".into();
    record(root, other).unwrap();
    record(root, run("new")).unwrap();
    let preview = overview(root).unwrap();
    assert_eq!(preview.history.len(), 2);
    assert_eq!(preview.history[0].id, "new");
    assert_eq!(preview.history[1].id, "second");
    assert_eq!(load_history(root).unwrap().len(), 3);
    write(&root.join("config"), "history.json", json!("bad"));
    assert!(load_config(root).unwrap().history.is_empty());
    assert!(overview(root).is_err());
    assert!(load_history(root).is_err());
}

#[test]
fn clearing_only_removes_run_history() {
    let dir = tempdir().unwrap();
    let root = dir.path();
    save_schedules(root, &[schedule()]).unwrap();
    record(root, run("old")).unwrap();
    clear_history(root).unwrap();
    let p = load(root).unwrap();
    assert!(p.history.is_empty());
    assert_eq!(p.schedules.len(), 1);
    record(root, run("new")).unwrap();
    assert_eq!(load(root).unwrap().history[0].id, "new");
}

#[test]
fn import_is_read_only_sanitized_and_one_time() {
    let source = tempdir().unwrap();
    let from = source.path().join("config");
    fs::create_dir(&from).unwrap();
    let settings = json!({"theme":"light","activeCoreId":"unsafe","adbPath":"/untrusted/global","future":true});
    write(&from, "settings.json", settings.clone());
    write(&from, "workspace.json", workspace());
    write(&from, "history.json", json!([run("r")]));
    write(&from, "schedules.json", json!([schedule()]));
    write(&from, "cores.json", json!({"ignored":true}));
    let dest = tempdir().unwrap();
    let root = dest.path();
    let config = root.join("config");
    fs::create_dir(&config).unwrap();
    fs::File::create(config.join(".cores.lock")).unwrap();
    let imported = import(root, source.path()).unwrap();
    let saved = serde_json::to_value(load(root).unwrap()).unwrap();
    assert_eq!(saved, serde_json::to_value(imported).unwrap());
    assert_eq!(saved["settings"]["theme"], "light");
    assert_eq!(saved["settings"]["locale"], "zh-CN");
    assert_eq!(saved["settings"]["future"], true);
    assert!(saved["settings"].get("activeCoreId").is_none());
    assert_eq!(saved["settings"]["adbPath"], "");
    assert_eq!(saved["workspace"]["devices"][0]["adbPath"], "");
    assert_eq!(saved["history"][0]["tasks"][0]["count"], 2);
    assert_eq!(saved["schedules"][0]["lastStatus"], "failed");
    assert!(!config.join("cores.json").exists());
    assert!(import(root, &from).is_err());
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(from.join("settings.json")).unwrap()).unwrap(),
        settings
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&fs::read(from.join("workspace.json")).unwrap()).unwrap(),
        workspace()
    );
    assert_eq!(fs::read_dir(from).unwrap().count(), 5);
}

#[test]
fn import_rejects_missing_bad_overlapping_and_nonempty_profiles() {
    let source = tempdir().unwrap();
    let root = tempdir().unwrap();
    let root = root.path();
    let from = source.path().join("config");
    fs::create_dir(&from).unwrap();
    assert!(import(root, &from).is_err());
    write(&from, "settings.json", json!({"locale":"en-US"}));
    write(&from, "schedules.json", json!([{"time":"09:00"}]));
    assert!(import(root, &from).is_err());
    assert!(!root.join("config").exists());
    fs::remove_file(from.join("schedules.json")).unwrap();
    assert!(import(source.path(), &from).is_err());
    assert!(import(&from.join("nested"), &from).is_err());
    assert_eq!(fs::read_dir(&from).unwrap().count(), 1);
    save_settings(root, &Settings::default()).unwrap();
    assert!(import(root, &from).is_err());
    assert_eq!(load(root).unwrap().settings.locale, "zh-CN");
    let fresh = root.join("other");
    assert_eq!(import(&fresh, &from).unwrap().settings.locale, "en-US");
}

#[test]
fn malformed_data_never_resets_an_existing_file() {
    let root = tempdir().unwrap();
    let root = root.path();
    let mut p = load(root).unwrap();
    save_settings(root, &p.settings).unwrap();
    p.settings.theme = "purple".into();
    assert!(save_settings(root, &p.settings).is_err());
    assert_eq!(load(root).unwrap().settings.theme, "dark");
    let mut w: Workspace = serde_json::from_value(workspace()).unwrap();
    w.plans[0].tasks[0].params = json!([]);
    assert!(save_workspace(root, &w).is_err());
    w.plans[0].tasks[0].params = json!({});
    w.devices[0].active_plan_id = Some("unknown".into());
    assert!(save_workspace(root, &w).is_err());
    let mut invalid = run("active");
    invalid.status = "running".into();
    assert!(record(root, invalid).is_err());
    let file = root.join("config/history.json");
    fs::write(&file, "{broken").unwrap();
    assert!(load(root).is_err());
    assert!(record(root, run("new")).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "{broken");
}

#[test]
fn concurrent_completions_are_upserted_and_bounded() {
    let root = tempdir().unwrap();
    let root = root.path();
    let entries: Vec<_> = (0..500).map(|i| run(&i.to_string())).collect();
    fs::create_dir(root.join("config")).unwrap();
    write(&root.join("config"), "history.json", json!(entries));
    thread::scope(|scope| {
        for id in ["a", "b", "a", "c"] {
            scope.spawn(move || record(root, run(id)).unwrap());
        }
    });
    let mut changed = run("a");
    changed.device_name = "renamed".into();
    record(root, changed).unwrap();
    let entries = load(root).unwrap().history;
    assert_eq!(entries.len(), 500);
    assert_eq!(entries[0].device_name, "renamed");
    for id in ["a", "b", "c"] {
        assert_eq!(entries.iter().filter(|e| e.id == id).count(), 1);
    }
    assert_eq!(entries[499].id, "496");
}

#[test]
fn due_is_local_inclusive_and_never_catches_up_across_midnight() {
    let monday = date(2026, 1, 12);
    let local = |h, m| {
        TimeZone::system()
            .to_timestamp(monday.at(h, m, 0, 0))
            .unwrap()
            .as_millisecond()
    };
    let start = local(9, 0);
    let mut s = schedule();
    assert!(!due(&s, start - 1));
    assert!(due(&s, start));
    assert!(due(&s, start + 7_200_000));
    assert!(!due(&s, start + 7_200_001));
    s.last_triggered_at = Some(start);
    assert!(!due(&s, start + 1));
    s.last_triggered_at = None;
    s.enabled = false;
    assert!(!due(&s, start));
    s.enabled = true;
    s.weekdays = vec![0];
    assert!(!due(&s, start));
    s.weekdays = vec![0, 1];
    s.time = "23:30".into();
    assert!(!due(&s, local(0, 15)));
    assert!(!due(&s, i64::MAX));
}

#[test]
fn a_stale_schedule_edit_cannot_rearm_a_triggered_run() {
    let root = tempdir().unwrap();
    save_schedules(root.path(), &[schedule()]).unwrap();
    let mut stale = schedule();
    stale.weekdays = vec![1, 3, 1];
    stale.last_triggered_at = None;
    stale.last_status = None;
    stale.last_message = None;
    save_schedules(root.path(), &[stale]).unwrap();
    let saved = load(root.path()).unwrap().schedules.remove(0);
    assert_eq!(saved.weekdays, vec![1, 3]);
    assert_eq!(saved.last_triggered_at, Some(300));
    assert_eq!(saved.last_status.as_deref(), Some("failed"));
    assert_eq!(saved.last_message.as_deref(), Some("offline"));
}

#[test]
fn interrupted_import_cannot_be_loaded_or_overwritten() {
    let root = tempdir().unwrap();
    let dir = root.path().join("config");
    fs::create_dir(&dir).unwrap();
    fs::File::create(dir.join(".profile-import")).unwrap();
    write(&dir, "settings.json", json!({"theme":"light"}));
    assert!(load(root.path()).is_err());
    assert!(save_settings(root.path(), &Settings::default()).is_err());
    assert!(record(root.path(), run("irrelevant")).is_err());
}

#[test]
fn invalid_schedule_fields_are_rejected_before_persistence() {
    let root = tempdir().unwrap();
    for time in ["", "9:00", "24:00", "09:60", "01:2x", "00:00:00"] {
        let mut s = schedule();
        s.time = time.into();
        assert!(save_schedules(root.path(), &[s]).is_err(), "{time}");
    }
    for days in [vec![], vec![7]] {
        let mut s = schedule();
        s.weekdays = days;
        assert!(save_schedules(root.path(), &[s]).is_err());
    }
    assert!(save_schedules(root.path(), &[schedule(), schedule()]).is_err());
    assert!(load(root.path()).unwrap().schedules.is_empty());
}

#[cfg(unix)]
#[test]
fn links_cannot_redirect_import_or_persistence() {
    use std::os::unix::fs::symlink;
    let root = tempdir().unwrap();
    let outside = tempdir().unwrap();
    write(outside.path(), "settings.json", json!({"theme":"light"}));
    let legacy = root.path().join("native");
    fs::create_dir(&legacy).unwrap();
    symlink(outside.path(), legacy.join("config")).unwrap();
    assert!(migrate_config(root.path()).is_err());
    assert!(!root.path().join("config").exists());
    symlink(outside.path(), root.path().join("config")).unwrap();
    assert!(migrate_config(root.path()).is_err());
    assert!(save_settings(root.path(), &Settings::default()).is_err());
    assert!(load(root.path()).is_err());
    let from = tempdir().unwrap();
    symlink(
        outside.path().join("settings.json"),
        from.path().join("settings.json"),
    )
    .unwrap();
    assert!(import(&root.path().join("other"), from.path()).is_err());
}
