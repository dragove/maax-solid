//! Short-lived cache of the official stage catalogue, shared by task editors.
use anyhow::Result;
use chrono::NaiveDateTime;
use serde_json::{Value, json};
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

const URL: &str = "https://api.maa.plus/MaaAssistantArknights/api/gui/StageActivityV2.json";
static CACHE: Mutex<Option<(Instant, Value)>> = Mutex::new(None);

pub fn activity_stages(client: &str, now: i64) -> Result<Vec<Value>> {
    let mut cache = CACHE.lock().unwrap();
    if let Some((at, data)) = cache.as_ref()
        && at.elapsed() < Duration::from_secs(600)
    {
        return Ok(open_stages(data, client, now));
    }
    let data = crate::download::metadata(URL)?;
    let stages = open_stages(&data, client, now);
    *cache = Some((Instant::now(), data));
    Ok(stages)
}

fn date(info: &Value, key: &str) -> Option<i64> {
    let offset = info["TimeZone"].as_i64().unwrap_or(8);
    if !(-23..=23).contains(&offset) {
        return None;
    }
    let time = info[key].as_str()?.replace('/', "-").replace('T', " ");
    let local = NaiveDateTime::parse_from_str(&time, "%Y-%m-%d %H:%M:%S%.f").ok()?;
    Some(local.and_utc().timestamp_millis() - offset * 3_600_000)
}

fn open_stages(data: &Value, client: &str, now: i64) -> Vec<Value> {
    let client = if client == "Bilibili" {
        "Official"
    } else {
        client
    };
    let mut stages = Vec::new();
    let Some(stories) = data[client]["sideStoryStage"].as_object() else {
        return stages;
    };
    for story in stories.values() {
        let info = &story["Activity"];
        if date(info, "UtcStartTime").is_some_and(|at| now < at)
            || date(info, "UtcExpireTime").is_some_and(|at| now > at)
        {
            continue;
        }
        let group = info["StageName"]
            .as_str()
            .or_else(|| info["Tip"].as_str())
            .unwrap_or_default();
        for stage in story["Stages"].as_array().into_iter().flatten() {
            let Some(code) = stage["Value"].as_str().filter(|s| !s.is_empty()) else {
                continue;
            };
            let name = stage["Display"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(code);
            let drop = stage["Drop"].as_str().unwrap_or_default();
            let title = [name, group, drop]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" · ");
            stages.push(json!({"title":title, "value":code}));
        }
    }
    stages
}

#[test]
fn matches_client_and_activity_window_in_server_time() {
    let data = json!({"Official":{"sideStoryStage":{"a":{
        "Activity":{"StageName":"Story","UtcStartTime":"2026/01/01 08:00:00","UtcExpireTime":"2026/01/01 09:00:00","TimeZone":8},
        "Stages":[{"Value":"EV-1","Drop":"LMD"},{"Value":null}]
    }}}});
    let start = 1_767_225_600_000;
    assert!(open_stages(&data, "Official", start - 1).is_empty());
    assert_eq!(
        open_stages(&data, "Bilibili", start),
        [json!({"title":"EV-1 · Story · LMD","value":"EV-1"})]
    );
    assert!(open_stages(&data, "Official", start + 3_600_001).is_empty());
    assert!(open_stages(&data, "YoStarEN", start).is_empty());
}
