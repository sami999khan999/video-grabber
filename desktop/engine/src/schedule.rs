//! The scheduler: a daily window when downloads may run, and "Start at…" for single jobs.

use std::collections::HashSet;
use std::sync::Arc;

use chrono::{DateTime, Datelike, Local, NaiveTime, TimeZone, Timelike};

use crate::jobs::{Job, Manager};
use crate::settings::{parse_hhmm, Schedule};

fn time_of(s: &str) -> NaiveTime {
    let (h, m) = parse_hhmm(s).unwrap_or((0, 0));
    NaiveTime::from_hms_opt(h, m, 0).unwrap()
}

/// Is `at` inside the download window?
pub fn in_window(s: &Schedule, at: DateTime<Local>) -> bool {
    let (start, stop) = (time_of(&s.start), time_of(&s.stop));
    let t = at.time().with_second(0).unwrap().with_nanosecond(0).unwrap();
    let today = at.weekday().num_days_from_monday() as u8;
    let yesterday = (today + 6) % 7;
    if start == stop {
        // A full day on the chosen days
        return s.days.contains(&today);
    }
    if start < stop {
        s.days.contains(&today) && t >= start && t < stop
    } else {
        // Past midnight: the window belongs to the day it started on
        (t >= start && s.days.contains(&today)) || (t < stop && s.days.contains(&yesterday))
    }
}

/// When the window opens next (None when no day is chosen)
pub fn next_start(s: &Schedule, from: DateTime<Local>) -> Option<DateTime<Local>> {
    let start = time_of(&s.start);
    (0..8).find_map(|offset| {
        let day = from.date_naive() + chrono::Days::new(offset);
        let at = Local.from_local_datetime(&day.and_time(start)).earliest()?;
        (at > from && s.days.contains(&(at.weekday().num_days_from_monday() as u8))).then_some(at)
    })
}

/// May this queued job start now?
pub fn may_start(s: &Schedule, job: &Job) -> bool {
    if job.priority {
        // The one the user wants first goes regardless
        return true;
    }
    if let Some(at) = job.start_at {
        if crate::util::now() < at {
            return false;
        }
    }
    !(s.enabled && s.scope == "queue") || in_window(s, Local::now())
}

/// The stage a held job shows: "Scheduled for 02:00"
pub fn waiting_stage(s: &Schedule, job: &Job) -> String {
    let now = Local::now();
    let at = match job.start_at {
        Some(t) if crate::util::now() < t => Local.timestamp_opt(t as i64, 0).single(),
        _ => next_start(s, now),
    };
    match at {
        Some(at) if at.date_naive() == now.date_naive() => format!("Scheduled for {}", at.format("%H:%M")),
        Some(at) => format!("Scheduled for {}", at.format("%a %H:%M")),
        None => "Scheduled (no day chosen)".into(),
    }
}

/// Watch the clock: start held jobs when their time comes, pause running ones when the window
/// closes (and resume them when it opens again), and act when the queue runs empty.
pub fn spawn(manager: Arc<Manager>) {
    tokio::spawn(async move {
        let mut was_in = None::<bool>;
        let mut auto_paused: HashSet<String> = HashSet::new();
        let mut was_busy = false;
        let mut settings_rx = manager.settings.subscribe();
        loop {
            tokio::select! {
                _ = tokio::time::sleep(std::time::Duration::from_secs(15)) => {}
                _ = settings_rx.changed() => {}
            }
            let s = manager.settings.get().schedule;
            let windowed = s.enabled && s.scope == "queue";
            let inside = !windowed || in_window(&s, Local::now());
            if windowed {
                match was_in {
                    Some(true) if !inside => {
                        // The window closed: stop what runs, to pick it up next time
                        for id in manager.running_ids() {
                            if manager.get(&id).is_some_and(|j| !j.priority) {
                                manager.pause(&id);
                                auto_paused.insert(id);
                            }
                        }
                    }
                    Some(false) if inside => {
                        for id in auto_paused.drain() {
                            manager.resume(&id);
                        }
                    }
                    _ => {}
                }
            }
            was_in = Some(inside);
            manager.dispatch();

            // The queue ran empty while the window was open
            let busy = !manager.idle();
            if s.enabled && was_busy && !busy && inside && s.on_empty != "nothing" {
                let action = s.on_empty.clone();
                tracing::info!("Queue finished; scheduler action: {action}");
                manager.save_now();
                power_action(&action).await;
            }
            was_busy = busy;
        }
    });
}

async fn power_action(action: &str) {
    let (program, args): (&str, Vec<&str>) = match (action, cfg!(windows)) {
        ("sleep", false) => ("systemctl", vec!["suspend"]),
        ("shutdown", false) => ("systemctl", vec!["poweroff"]),
        ("sleep", true) => ("rundll32.exe", vec!["powrprof.dll,SetSuspendState", "0,1,0"]),
        ("shutdown", true) => ("shutdown", vec!["/s", "/t", "60", "/c", "Video Grabber finished its downloads."]),
        _ => return,
    };
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args);
    crate::util::hide_window(&mut cmd);
    if let Err(e) = cmd.status().await {
        tracing::warn!("Couldn't {action}: {e}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(h: u32, m: u32) -> DateTime<Local> {
        // 2026-12-07 is a Monday
        Local.with_ymd_and_hms(2026, 12, 7, h, m, 0).unwrap()
    }

    #[test]
    fn windows() {
        let mut s = Schedule { enabled: true, start: "02:00".into(), stop: "06:00".into(), ..Default::default() };
        assert!(in_window(&s, at(3, 0)));
        assert!(!in_window(&s, at(6, 0)));
        assert!(!in_window(&s, at(1, 59)));
        s.start = "23:00".into();
        s.stop = "07:00".into();
        assert!(in_window(&s, at(23, 30)));
        assert!(in_window(&s, at(6, 59)));
        assert!(!in_window(&s, at(12, 0)));
        // Monday only: Monday 23:30 is in, Monday 01:00 belongs to Sunday's window
        s.days = vec![0];
        assert!(in_window(&s, at(23, 30)));
        assert!(!in_window(&s, at(1, 0)));
        assert_eq!(next_start(&s, at(12, 0)).unwrap(), at(23, 0));
    }
}
