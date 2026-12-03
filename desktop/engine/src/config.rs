//! Knobs read once at start. The environment variables are the same ones the Docker image
//! reads (`backend/apps/downloader/*.py`), with desktop defaults where the two differ.

use std::path::PathBuf;
use std::sync::OnceLock;

fn env_f64(name: &str, default: f64) -> f64 {
    std::env::var(name).ok().and_then(|v| v.trim().parse::<f64>().ok()).unwrap_or(default)
}

fn env_flag(name: &str, default: bool) -> bool {
    match std::env::var(name) {
        Ok(v) => v != "0",
        Err(_) => default,
    }
}

#[derive(Debug, Clone)]
pub struct Config {
    /// Settings, cookies, the job list and the managed tools live here
    pub data_dir: PathBuf,
    pub port: u16,
    /// 0 starts every download at once
    pub max_parallel: usize,
    /// While one download has priority, every other one is held to this speed
    pub background_kbps: f64,
    pub fragment_parallel: usize,
    pub http_chunk_mb: f64,
    pub read_kb: usize,
    /// Finished jobs drop off the list after this long; the files stay. 0 keeps them
    pub job_ttl_secs: f64,
    pub info_cache_secs: f64,
    pub polite: bool,
    pub per_site_parallel: usize,
    pub start_gap: (f64, f64),
    pub request_sleep: f64,
    pub force_ipv4: bool,
    pub default_speed_limit: u64,
    /// A cookies.txt to fall back on when none was uploaded
    pub cookies_file: Option<PathBuf>,
}

impl Config {
    pub fn from_env() -> Self {
        let data_dir = std::env::var_os("VG_DATA_DIR")
            .or_else(|| std::env::var_os("DATA_DIR"))
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                dirs::data_dir().unwrap_or_else(std::env::temp_dir).join("video-grabber")
            });
        Config {
            data_dir,
            port: env_f64("VG_PORT", 7845.0) as u16,
            max_parallel: env_f64("MAX_PARALLEL_DOWNLOADS", 4.0).max(0.0) as usize,
            background_kbps: env_f64("BACKGROUND_KBPS", 256.0),
            fragment_parallel: env_f64("FRAGMENT_PARALLEL", 8.0).max(1.0) as usize,
            http_chunk_mb: env_f64("HTTP_CHUNK_MB", 10.0),
            read_kb: env_f64("READ_KB", 128.0).max(16.0) as usize,
            // Docker keeps 6 hours (the files go with the jobs there); here the files are the
            // user's, and the list is their history
            job_ttl_secs: env_f64("JOB_TTL_HOURS", 24.0 * 30.0) * 3600.0,
            info_cache_secs: env_f64("INFO_CACHE_MINUTES", 10.0) * 60.0,
            polite: env_flag("POLITE_MODE", true),
            per_site_parallel: env_f64("PER_SITE_PARALLEL", 0.0).max(0.0) as usize,
            start_gap: (env_f64("START_GAP_MIN", 1.0), env_f64("START_GAP_MAX", 3.0)),
            request_sleep: env_f64("REQUEST_SLEEP", 1.0),
            force_ipv4: env_flag("FORCE_IPV4", true),
            default_speed_limit: env_f64("SPEED_LIMIT_KBPS", 0.0).max(0.0) as u64,
            cookies_file: std::env::var_os("COOKIES_FILE")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from),
        }
    }

    pub fn tools_dir(&self) -> PathBuf {
        self.data_dir.join("tools")
    }
}

static CONFIG: OnceLock<Config> = OnceLock::new();

/// Set the configuration before anything reads it (the first call wins).
pub fn init(config: Config) -> &'static Config {
    CONFIG.get_or_init(|| config)
}

pub fn get() -> &'static Config {
    CONFIG.get_or_init(Config::from_env)
}
