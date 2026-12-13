//! Native profile persistence, independent of NSH and of Electron's user data.
#![forbid(unsafe_code)]

mod model;
mod storage;
mod validate;

pub use model::*;
pub use storage::{
    clear_history, import, load, load_config, load_history, migrate_config, overview, record,
    save_schedules, save_settings, save_workspace,
};
pub use validate::validate_task;

use jiff::{Timestamp, civil::Time, tz::TimeZone};

/// Current Unix time in milliseconds, like Date.now().
pub fn now() -> i64 {
    Timestamp::now().as_millisecond()
}

/// UTC stamp shared by exported file names and their contents.
pub fn export_timestamp() -> String {
    format!("{:.3}", Timestamp::now())
}

fn schedule_time(value: &str) -> Option<Time> {
    let [h, hh, b':', m, mm] = *value.as_bytes() else {
        return None;
    };
    if ![h, hh, m, mm].iter().all(u8::is_ascii_digit) {
        return None;
    }
    value.parse().ok()
}

/// Test today's local occurrence only. A failed or skipped attempt counts as a trigger.
pub fn due(schedule: &Schedule, now: i64) -> bool {
    if !schedule.enabled {
        return false;
    }
    let (Some(time), Ok(instant)) = (
        schedule_time(&schedule.time),
        Timestamp::from_millisecond(now),
    ) else {
        return false;
    };
    let zone = TimeZone::system();
    let today = zone.to_datetime(instant).date();
    if !schedule
        .weekdays
        .contains(&(today.weekday().to_sunday_zero_offset() as u8))
    {
        return false;
    }
    // Jiff's compatible disambiguation, like Date.setHours, chooses the first
    // instant of a fold and shifts a nonexistent wall time forward by the gap.
    let Ok(at) = zone.to_timestamp(today.to_datetime(time)) else {
        return false;
    };
    let start = at.as_millisecond();
    (0..=7_200_000).contains(&(now - start))
        && schedule.last_triggered_at.is_none_or(|last| last < start)
}
