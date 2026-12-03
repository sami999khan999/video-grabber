//! The total speed limit and the speed meter (limits.py).

use std::collections::VecDeque;
use std::time::{Duration, Instant};

use parking_lot::Mutex;

/// A limited download may run this far ahead before it has to wait, so it doesn't stutter
const BURST_SECONDS: f64 = 0.5;
/// Seconds the total speed shown on the page is averaged over
pub const METER_WINDOW: f64 = 3.0;

/// One budget shared by every connection: each chunk books its share of the time the limit
/// allows, and the reader that booked past now waits (GCRA).
pub struct Limiter {
    due: Mutex<Option<Instant>>,
}

impl Default for Limiter {
    fn default() -> Self {
        Self::new()
    }
}

impl Limiter {
    pub const fn new() -> Self {
        Limiter { due: Mutex::new(None) }
    }

    /// How long the caller should wait after receiving `nbytes` under `kbps` (0: no limit).
    pub fn delay(&self, nbytes: usize, kbps: f64) -> Duration {
        if kbps <= 0.0 || nbytes == 0 {
            return Duration::ZERO;
        }
        let now = Instant::now();
        let mut due = self.due.lock();
        let floor = now.checked_sub(Duration::from_secs_f64(BURST_SECONDS)).unwrap_or(now);
        let start = match *due {
            Some(d) if d > floor => d,
            _ => floor,
        };
        let next = start + Duration::from_secs_f64(nbytes as f64 / (kbps * 1024.0));
        *due = Some(next);
        next.saturating_duration_since(now)
    }

    /// Forget what was booked, so a new limit applies at once instead of after the old backlog
    pub fn reset(&self) {
        *self.due.lock() = None;
    }
}

/// What actually arrives, in bytes per second, over a sliding window.
pub struct Throughput {
    window: f64,
    samples: Mutex<VecDeque<(Instant, usize)>>,
}

impl Throughput {
    pub const fn new(window: f64) -> Self {
        Throughput { window, samples: Mutex::new(VecDeque::new()) }
    }

    pub fn add(&self, nbytes: usize) {
        let now = Instant::now();
        let mut samples = self.samples.lock();
        // Merge readings within 50 ms, so a fast download doesn't keep thousands of them
        match samples.back_mut() {
            Some((at, n)) if now.duration_since(*at).as_secs_f64() < 0.05 => *n += nbytes,
            _ => samples.push_back((now, nbytes)),
        }
        Self::prune(&mut samples, now, self.window);
    }

    fn prune(samples: &mut VecDeque<(Instant, usize)>, now: Instant, window: f64) {
        while samples.front().is_some_and(|(at, _)| now.duration_since(*at).as_secs_f64() > window) {
            samples.pop_front();
        }
    }

    pub fn rate(&self) -> f64 {
        let now = Instant::now();
        let mut samples = self.samples.lock();
        Self::prune(&mut samples, now, self.window);
        let Some((first, _)) = samples.front() else { return 0.0 };
        let total: usize = samples.iter().map(|(_, n)| n).sum();
        // Just started: average over the time there has been, not the whole window
        total as f64 / now.duration_since(*first).as_secs_f64().min(self.window).max(1.0)
    }

    /// Something arrived lately
    pub fn active(&self) -> bool {
        self.rate() > 0.0
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limiter_books_time() {
        let l = Limiter::new();
        // The burst allowance absorbs the first half second
        assert_eq!(l.delay(512 * 1024, 1024.0), Duration::ZERO);
        let d = l.delay(1024 * 1024, 1024.0);
        assert!(d > Duration::from_millis(900) && d <= Duration::from_millis(1000), "{d:?}");
        assert_eq!(l.delay(1024, 0.0), Duration::ZERO);
        l.reset();
        assert_eq!(l.delay(1, 1024.0), Duration::ZERO);
    }

    #[test]
    fn meter_averages() {
        let m = Throughput::new(3.0);
        m.add(1000);
        m.add(1000);
        assert_eq!(m.rate(), 2000.0);
    }
}
