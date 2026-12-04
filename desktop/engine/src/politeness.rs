//! Polite mode (politeness.py): few downloads per site at once, a random pause between starting
//! them, a pause between yt-dlp's own requests. Sites block on bursts.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use rand::Rng;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

use crate::config;

pub struct Cancelled;

/// Different hostnames of the same service share one budget
pub fn site_of(url: &str) -> String {
    let host = crate::ytdlp::host_of(url);
    if host.parse::<IpAddr>().is_ok() {
        return host;
    }
    let parts: Vec<&str> = host.split('.').collect();
    let site = if parts.len() >= 2 { parts[parts.len() - 2..].join(".") } else { host.clone() };
    match site.as_str() {
        "youtu.be" | "youtube-nocookie.com" | "googlevideo.com" => "youtube.com".into(),
        _ => site,
    }
}

#[derive(Default)]
pub struct Gate {
    slots: Mutex<HashMap<String, Arc<Semaphore>>>,
    next_start: Mutex<HashMap<String, Instant>>,
}

/// Held while the download runs
pub struct Slot(#[allow(dead_code)] Option<OwnedSemaphorePermit>);

impl Gate {
    /// One of the site's slots, starting no sooner than its spacing allows. An `urgent`
    /// (priority) download still waits for a slot but skips the spacing.
    pub async fn slot(
        &self,
        url: &str,
        cancel: &CancellationToken,
        on_wait: impl Fn(&str),
        urgent: impl Fn() -> bool,
    ) -> Result<Slot, Cancelled> {
        let cfg = config::get();
        if !cfg.polite {
            return Ok(Slot(None));
        }
        let site = site_of(url);
        let mut permit = None;
        if cfg.per_site_parallel > 0 {
            let sem = self.slots.lock().entry(site.clone()).or_insert_with(|| Arc::new(Semaphore::new(cfg.per_site_parallel))).clone();
            permit = match sem.clone().try_acquire_owned() {
                Ok(p) => Some(p),
                Err(_) => {
                    on_wait(&format!("Waiting for a free {site} slot"));
                    tokio::select! {
                        p = sem.acquire_owned() => Some(p.map_err(|_| Cancelled)?),
                        _ = cancel.cancelled() => return Err(Cancelled),
                    }
                }
            };
        }
        // Book a start time a few random seconds after the previous start on this site
        let start = {
            let mut next = self.next_start.lock();
            let now = Instant::now();
            let start = next.get(&site).copied().filter(|t| *t > now).unwrap_or(now);
            let (lo, hi) = cfg.start_gap;
            let gap = if hi > lo { rand::rng().random_range(lo..hi) } else { lo.max(0.0) };
            next.insert(site, start + Duration::from_secs_f64(gap));
            start
        };
        if start > Instant::now() {
            on_wait("Pacing requests");
        }
        while Instant::now() < start && !urgent() {
            let nap = start.saturating_duration_since(Instant::now()).min(Duration::from_millis(500));
            tokio::select! {
                _ = tokio::time::sleep(nap) => {}
                _ = cancel.cancelled() => return Err(Cancelled),
            }
        }
        Ok(Slot(permit))
    }
}

/// yt-dlp arguments that slow its own request rate down a little
pub fn polite_args() -> Vec<String> {
    let cfg = config::get();
    if !cfg.polite {
        return vec![];
    }
    vec!["--sleep-requests".into(), cfg.request_sleep.to_string()]
}

/// Wait a while before retrying a refused stream, so the retry isn't another burst
pub async fn retry_pause(cancel: &CancellationToken) -> Result<(), Cancelled> {
    let pause = if config::get().polite { rand::rng().random_range(8.0..20.0) } else { 1.0 };
    tokio::select! {
        _ = tokio::time::sleep(Duration::from_secs_f64(pause)) => Ok(()),
        _ = cancel.cancelled() => Err(Cancelled),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sites() {
        assert_eq!(site_of("https://rr3---sn-x.googlevideo.com/v"), "youtube.com");
        assert_eq!(site_of("https://youtu.be/x"), "youtube.com");
        assert_eq!(site_of("https://www.vimeo.com/1"), "vimeo.com");
        assert_eq!(site_of("http://192.168.1.2:8080/a"), "192.168.1.2");
    }
}
