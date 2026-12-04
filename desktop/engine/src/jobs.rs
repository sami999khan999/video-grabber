//! The download queue (jobs.py): jobs, the dispatcher, pause/resume/cancel/priority, and running
//! yt-dlp as a separate process whose progress lines are read here.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use command_group::AsyncCommandGroup;
use indexmap::IndexMap;
use parking_lot::Mutex;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::{broadcast, watch};
use tokio_util::sync::CancellationToken;

use crate::politeness::{self, Gate};
use crate::proxy;
use crate::settings::Store;
use crate::util::{foreign, now, write_atomic};
use crate::ytdlp::{self, clean_error, Login, NETWORK_ERROR};
use crate::{config, direct, files, schedule, tools};

/// Paused jobs keep their partial files and pick up where they stopped when resumed
pub const ACTIVE: [&str; 6] = ["queued", "starting", "downloading", "processing", "merging", "paused"];
pub const FINISHED: [&str; 3] = ["done", "error", "cancelled"];

/// Video joins the AAC track when there is one, so most downloads fit in mp4
pub fn preset(format_id: &str) -> Option<&'static str> {
    Some(match format_id {
        "best" => "bv*+ba[ext=m4a]/bv*+ba/b",
        "audio" => "ba[ext=m4a]/ba/b",
        "audio-opus" => "ba[acodec^=opus]/ba",
        // Converted to mp3 afterwards; any audio will do as the source
        "audio-mp3" => "ba/b",
        _ => return None,
    })
}

static EXACT_HEIGHT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^h(\d{2,4})$").unwrap());
static HEIGHT_CAP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\d{3,4})p$").unwrap());

/// What the client sent as a yt-dlp format selector: a preset, an exact height from /api/info/
/// ("h1080"), a height cap for playlists ("720p"), or a raw yt-dlp selector.
pub fn format_selector(format_id: &str) -> String {
    if format_id.is_empty() {
        return preset("best").unwrap().into();
    }
    if let Some(p) = preset(format_id) {
        return p.into();
    }
    if let Some(m) = EXACT_HEIGHT.captures(format_id) {
        let h = &m[1];
        // That height (H.264 first, for compatibility), then the nearest lower one
        return format!(
            "bv*[height={h}][vcodec^=avc1]+ba[ext=m4a]/bv*[height={h}]+ba[ext=m4a]/\
             bv*[height={h}]+ba/b[height={h}]/bv*[height<={h}]+ba/b[height<={h}]/b"
        );
    }
    if let Some(m) = HEIGHT_CAP.captures(format_id) {
        let h = &m[1];
        return format!("bv*[height<={h}]+ba[ext=m4a]/bv*[height<={h}]+ba/b[height<={h}]/b");
    }
    format_id.into()
}

fn stage_name(pp: &str) -> String {
    match pp {
        "Merger" => "Merging streams",
        "ExtractAudio" => "Converting to MP3",
        "FixupM3u8" => "Fixing stream",
        "FixupM4a" => "Fixing audio",
        other => other,
    }
    .to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Job {
    pub id: String,
    pub url: String,
    pub format_id: String,
    pub label: String,
    pub title: String,
    pub thumbnail: String,
    pub group: Option<String>,
    pub status: String,
    pub stage: String,
    pub progress: f64,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<f64>,
    pub speed: Option<f64>,
    pub eta: Option<f64>,
    pub stream: String,
    pub filename: Option<String>,
    pub filesize: Option<u64>,
    pub error: Option<String>,
    pub notice: Option<String>,
    pub priority: bool,
    pub created_at: f64,
    pub finished_at: Option<f64>,
    /// "video" (yt-dlp) or "direct" (a plain file, fetched over several connections)
    pub mode: String,
    pub category: String,
    pub filepath: Option<PathBuf>,
    pub workdir: PathBuf,
    /// Held until this time (local epoch seconds) by "Start at…"
    #[serde(default)]
    pub start_at: Option<f64>,
    /// A live stream: recorded until it ends or is stopped ("Stop and save")
    #[serde(default)]
    pub live: bool,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    /// For direct downloads: the name the browser would have used, and the size it announced
    #[serde(default)]
    pub direct_name: Option<String>,
    #[serde(default)]
    pub direct_size: Option<u64>,
    /// A login sent with this download only; never listed, logged or saved
    #[serde(skip)]
    pub cookie_text: Option<String>,
    #[serde(skip)]
    pausing: bool,
    /// A live recording told to stop and keep what it has
    #[serde(skip)]
    stopping: bool,
    #[serde(skip)]
    cancel: CancellationToken,
    #[serde(skip)]
    streams_done: usize,
}

impl Job {
    pub fn to_dict(&self) -> Value {
        json!({
            "id": self.id,
            "url": self.url,
            "format_id": self.format_id,
            "label": self.label,
            "title": self.title,
            "thumbnail": self.thumbnail,
            "group": self.group,
            "status": self.status,
            "stage": self.stage,
            "progress": (self.progress * 10.0).round() / 10.0,
            "downloaded_bytes": self.downloaded_bytes,
            "total_bytes": self.total_bytes,
            "speed": self.speed,
            "eta": self.eta,
            "stream": self.stream,
            "filename": self.filename,
            "filesize": self.filesize,
            "error": self.error,
            "notice": self.notice,
            "priority": self.priority,
            "created_at": self.created_at,
            "finished_at": self.finished_at,
            "mode": self.mode,
            "category": self.category,
            "start_at": self.start_at,
            "live": self.live,
        })
    }

    pub fn is_finished(&self) -> bool {
        FINISHED.contains(&self.status.as_str())
    }

    fn recording(&self) -> bool {
        self.live && self.status == "downloading"
    }

    pub fn cancel_token(&self) -> CancellationToken {
        self.cancel.clone()
    }
}

/// What a client asks for in POST /api/jobs/
#[derive(Debug, Clone, Default)]
pub struct NewJob {
    pub url: String,
    pub format_id: Option<String>,
    pub label: Option<String>,
    pub title: Option<String>,
    pub thumbnail: Option<String>,
    pub group: Option<String>,
    pub headers: Vec<(String, String)>,
    pub cookie_text: Option<String>,
    pub mode: Option<String>,
    pub filename: Option<String>,
    pub size: Option<u64>,
    pub start_at: Option<f64>,
}

/// Something the desktop shell may want to tell the user about
#[derive(Debug, Clone)]
pub enum Event {
    Done(Value),
    Failed(Value),
}

struct State {
    jobs: IndexMap<String, Job>,
    /// Ids of jobs not started yet, in order
    waiting: Vec<String>,
    running: usize,
}

pub struct Manager {
    st: Mutex<State>,
    version: watch::Sender<u64>,
    pub proxy: Arc<proxy::Shared>,
    pub settings: Arc<Store>,
    gate: Gate,
    pub events: broadcast::Sender<Event>,
    jobs_file: PathBuf,
}

pub enum Failure {
    Cancelled,
    Error(String),
}

/// What yt-dlp reported when the file was in place
#[derive(Default)]
struct Finished {
    filepath: Option<PathBuf>,
    height: Option<f64>,
    title: Option<String>,
    thumbnail: Option<String>,
}

impl Manager {
    pub fn new(proxy: Arc<proxy::Shared>, settings: Arc<Store>) -> Arc<Self> {
        let jobs_file = config::get().data_dir.join("jobs.json");
        let mut jobs: IndexMap<String, Job> = IndexMap::new();
        let mut waiting = vec![];
        if let Some(saved) = std::fs::read(&jobs_file).ok().and_then(|b| serde_json::from_slice::<Vec<Job>>(&b).ok()) {
            for mut job in saved {
                // Interrupted by the restart: back in line, yt-dlp continues from the partial files
                if ["queued", "starting", "downloading", "processing", "merging"].contains(&job.status.as_str()) {
                    job.status = "queued".into();
                    job.stage = String::new();
                    job.speed = None;
                    job.eta = None;
                    waiting.push(job.id.clone());
                }
                jobs.insert(job.id.clone(), job);
            }
        }
        let manager = Arc::new(Manager {
            st: Mutex::new(State { jobs, waiting, running: 0 }),
            version: watch::channel(0).0,
            proxy,
            settings,
            gate: Gate::default(),
            events: broadcast::channel(64).0,
            jobs_file,
        });
        manager.clean_orphan_workdirs();
        manager
    }

    /// Start the dispatcher, the saver and the sweeper
    pub fn start(self: &Arc<Self>) {
        self.dispatch();
        let me = self.clone();
        tokio::spawn(async move { me.save_loop().await });
        let me = self.clone();
        tokio::spawn(async move { me.sweep_loop().await });
    }

    // --- state ---------------------------------------------------------------

    fn touch(&self) {
        self.sync_priority();
        self.version.send_modify(|v| *v += 1);
    }

    /// Tell the proxy which job has priority while it runs
    fn sync_priority(&self) {
        let st = self.st.lock();
        let holder = st
            .jobs
            .values()
            .find(|j| j.priority && (j.status == "starting" || j.status == "downloading"))
            .map(|j| j.id.clone());
        drop(st);
        let mut current = self.proxy.priority_job.write();
        if *current != holder {
            *current = holder;
        }
    }

    fn update(&self, id: &str, f: impl FnOnce(&mut Job)) -> bool {
        let found = {
            let mut st = self.st.lock();
            match st.jobs.get_mut(id) {
                Some(job) => {
                    f(job);
                    true
                }
                None => false,
            }
        };
        if found {
            self.touch();
        }
        found
    }

    pub fn snapshot(&self) -> (u64, Vec<Value>) {
        let st = self.st.lock();
        (*self.version.borrow(), st.jobs.values().map(Job::to_dict).collect())
    }

    pub fn subscribe(&self) -> watch::Receiver<u64> {
        self.version.subscribe()
    }

    /// Bytes per second all downloads together pull right now
    pub fn speed(&self) -> f64 {
        self.proxy.meter.rate()
    }

    pub fn get(&self, id: &str) -> Option<Job> {
        self.st.lock().jobs.get(id).cloned()
    }

    pub fn dict(&self, id: &str) -> Option<Value> {
        self.st.lock().jobs.get(id).map(Job::to_dict)
    }

    // --- actions -------------------------------------------------------------

    pub fn create(self: &Arc<Self>, items: Vec<NewJob>) -> Vec<Value> {
        let mut out = vec![];
        {
            let mut st = self.st.lock();
            let settings = self.settings.get();
            for item in items {
                let mode = if item.mode.as_deref() == Some("direct") { "direct" } else { "video" };
                // Also mends Mix jobs queued before feeds turned them into videos (on retry)
                let url = ytdlp::mix_video_url(&item.url).unwrap_or(item.url);
                let format_id = item.format_id.filter(|f| !f.is_empty()).unwrap_or_else(|| "best".into());
                let direct_name = item.filename.map(|n| files::safe_filename(&n));
                let category = if mode == "direct" {
                    files::category_for_name(direct_name.as_deref().unwrap_or_else(|| url.rsplit('/').next().unwrap_or("")))
                } else {
                    files::category_for_format(&format_id)
                };
                let id = format!("{:012x}", rand::random::<u64>() & 0xffff_ffff_ffff);
                let workdir = files::work_root(Path::new(settings.folders.get(category))).join(&id);
                let job = Job {
                    id: id.clone(),
                    url,
                    label: item.label.filter(|l| !l.is_empty()).unwrap_or_else(|| format_id.clone()),
                    format_id,
                    title: item.title.unwrap_or_default(),
                    thumbnail: item.thumbnail.unwrap_or_default(),
                    group: item.group,
                    status: "queued".into(),
                    stage: String::new(),
                    progress: 0.0,
                    downloaded_bytes: 0,
                    total_bytes: item.size.map(|s| s as f64),
                    speed: None,
                    eta: None,
                    stream: String::new(),
                    filename: direct_name.clone(),
                    filesize: None,
                    error: None,
                    notice: None,
                    priority: false,
                    created_at: now(),
                    finished_at: None,
                    mode: mode.into(),
                    category: category.into(),
                    filepath: None,
                    workdir,
                    start_at: item.start_at,
                    live: false,
                    headers: item.headers,
                    direct_name,
                    direct_size: item.size,
                    cookie_text: item.cookie_text,
                    pausing: false,
                    stopping: false,
                    cancel: CancellationToken::new(),
                    streams_done: 0,
                };
                out.push(job.to_dict());
                st.jobs.insert(id.clone(), job);
                st.waiting.push(id);
            }
        }
        self.dispatch();
        self.touch();
        out
    }

    /// Start waiting jobs while there is room, priority ones first; a priority one gets a slot of its own.
    pub fn dispatch(self: &Arc<Self>) {
        let max = config::get().max_parallel;
        let settings = self.settings.get();
        let mut started = vec![];
        {
            let mut st = self.st.lock();
            loop {
                // The scheduler holds some jobs back; they stay in line
                let eligible: Vec<String> = st
                    .waiting
                    .iter()
                    .filter(|id| st.jobs.get(*id).is_some_and(|j| schedule::may_start(&settings.schedule, j)))
                    .cloned()
                    .collect();
                let pick = eligible
                    .iter()
                    .find(|id| st.jobs.get(*id).is_some_and(|j| j.priority))
                    .cloned()
                    .or_else(|| {
                        if max > 0 && st.running >= max {
                            None
                        } else {
                            eligible.first().cloned()
                        }
                    });
                let Some(id) = pick else { break };
                st.waiting.retain(|w| *w != id);
                st.running += 1;
                started.push(id);
            }
        }
        for id in started {
            let me = self.clone();
            tokio::spawn(async move {
                me.run(&id).await;
                me.st.lock().running -= 1;
                me.dispatch();
            });
        }
        self.update_waiting_stages(&settings.schedule);
    }

    /// Jobs the scheduler holds say when they will start
    fn update_waiting_stages(&self, sched: &crate::settings::Schedule) {
        let mut changed = false;
        {
            let mut st = self.st.lock();
            let waiting = st.waiting.clone();
            for id in waiting {
                if let Some(job) = st.jobs.get_mut(&id) {
                    let stage = if schedule::may_start(sched, job) { String::new() } else { schedule::waiting_stage(sched, job) };
                    if job.status == "queued" && job.stage != stage && (job.stage.is_empty() || job.stage.starts_with("Scheduled")) {
                        job.stage = stage;
                        changed = true;
                    }
                }
            }
        }
        if changed {
            self.touch();
        }
    }

    /// Take a job out of the line before it starts; false when it already runs
    fn unqueue(&self, id: &str) -> bool {
        let mut st = self.st.lock();
        let before = st.waiting.len();
        st.waiting.retain(|w| w != id);
        st.waiting.len() != before
    }

    pub fn cancel(self: &Arc<Self>, id: &str) -> Option<Value> {
        let job = self.get(id)?;
        if job.is_finished() {
            return Some(job.to_dict());
        }
        self.update(id, |j| j.pausing = false);
        job.cancel.cancel();
        // A job still waiting in line never starts; a paused one has nothing running to clean up after it
        if self.unqueue(id) || job.status == "paused" {
            let _ = std::fs::remove_dir_all(&job.workdir);
            self.update(id, |j| {
                j.status = "cancelled".into();
                j.stage = String::new();
                j.speed = None;
                j.eta = None;
                j.priority = false;
                j.finished_at = Some(now());
            });
        }
        self.dict(id)
    }

    /// Stop a download but keep what it has so far. Not while it joins or converts the file.
    pub fn pause(self: &Arc<Self>, id: &str) -> Option<Value> {
        let job = self.get(id)?;
        // What a live stream shows meanwhile would be lost, so a recording goes on
        if !["queued", "starting", "downloading"].contains(&job.status.as_str()) || job.recording() {
            return Some(job.to_dict());
        }
        self.update(id, |j| j.pausing = true);
        job.cancel.cancel();
        // Still waiting in line: nothing runs to notice, so it's paused right away
        if self.unqueue(id) {
            self.update(id, |j| {
                j.status = "paused".into();
                j.stage = String::new();
                j.speed = None;
                j.eta = None;
            });
        }
        self.dict(id)
    }

    /// End a live recording and keep what it has.
    pub fn stop_recording(self: &Arc<Self>, id: &str) -> Option<Value> {
        let job = self.get(id)?;
        if job.recording() {
            self.update(id, |j| {
                j.stopping = true;
                j.stage = "Saving the recording".into();
            });
            job.cancel.cancel();
        }
        self.dict(id)
    }

    /// Put a paused download back in line; yt-dlp continues from the partial files.
    pub fn resume(self: &Arc<Self>, id: &str) -> Option<Value> {
        {
            let mut st = self.st.lock();
            let job = st.jobs.get_mut(id)?;
            if job.status != "paused" {
                return Some(job.to_dict());
            }
            job.pausing = false;
            job.cancel = CancellationToken::new();
            // yt-dlp reports streams that are already complete as finished again
            job.streams_done = 0;
            job.status = "queued".into();
            job.stage = String::new();
            st.waiting.push(id.to_string());
        }
        self.touch();
        self.dispatch();
        self.dict(id)
    }

    /// Give one download priority (taking it from any other), or take it away.
    pub fn prioritize(self: &Arc<Self>, id: &str, on: bool) -> Option<Value> {
        {
            let mut st = self.st.lock();
            let finished = st.jobs.get(id)?.is_finished();
            if !finished {
                for other in st.jobs.values_mut() {
                    other.priority = false;
                }
                st.jobs.get_mut(id).unwrap().priority = on;
            }
        }
        self.touch();
        self.dispatch();
        self.dict(id)
    }

    pub fn remove(self: &Arc<Self>, id: &str) -> bool {
        self.remove_many(&[id.to_string()]) == 1
    }

    /// Drop jobs from the list, stopping any that still run. The user's finished files stay;
    /// only the partial files of unfinished jobs go.
    pub fn remove_many(self: &Arc<Self>, ids: &[String]) -> usize {
        let removed: Vec<Job> = {
            let mut st = self.st.lock();
            ids.iter().filter_map(|id| st.jobs.shift_remove(id)).collect()
        };
        if removed.is_empty() {
            return 0;
        }
        let mut leftovers = vec![];
        for job in &removed {
            job.cancel.cancel();
            // A running one deletes its own folder when it notices the cancel
            if self.unqueue(&job.id) || job.is_finished() || job.status == "paused" {
                leftovers.push(job.workdir.clone());
            }
        }
        self.touch();
        if !leftovers.is_empty() {
            tokio::task::spawn_blocking(move || {
                for dir in leftovers {
                    let _ = std::fs::remove_dir_all(dir);
                }
            });
        }
        removed.len()
    }

    pub fn retry(self: &Arc<Self>, id: &str) -> Option<Value> {
        let job = self.get(id)?;
        self.remove(id);
        self.create(vec![NewJob {
            url: job.url,
            format_id: Some(job.format_id),
            label: Some(job.label),
            title: Some(job.title),
            thumbnail: Some(job.thumbnail),
            group: job.group,
            headers: job.headers,
            cookie_text: job.cookie_text,
            mode: Some(job.mode),
            filename: job.direct_name,
            size: job.direct_size,
            start_at: None,
        }])
        .pop()
    }

    pub fn clear(self: &Arc<Self>, everything: bool) -> usize {
        let ids: Vec<String> = {
            let st = self.st.lock();
            st.jobs.values().filter(|j| everything || j.is_finished()).map(|j| j.id.clone()).collect()
        };
        self.remove_many(&ids)
    }

    /// Pause every running or waiting download (tray menu, scheduler stop time)
    pub fn pause_all(self: &Arc<Self>) {
        let ids: Vec<String> = {
            let st = self.st.lock();
            st.jobs.values().filter(|j| ["queued", "starting", "downloading"].contains(&j.status.as_str())).map(|j| j.id.clone()).collect()
        };
        for id in ids {
            self.pause(&id);
        }
    }

    pub fn resume_all(self: &Arc<Self>) {
        let ids: Vec<String> = {
            let st = self.st.lock();
            st.jobs.values().filter(|j| j.status == "paused").map(|j| j.id.clone()).collect()
        };
        for id in ids {
            self.resume(&id);
        }
    }

    /// Running downloads the scheduler should stop now
    pub fn running_ids(&self) -> Vec<String> {
        let st = self.st.lock();
        st.jobs.values().filter(|j| ["starting", "downloading"].contains(&j.status.as_str())).map(|j| j.id.clone()).collect()
    }

    pub fn idle(&self) -> bool {
        let st = self.st.lock();
        st.running == 0 && st.waiting.is_empty()
    }

    // --- download ------------------------------------------------------------

    async fn run(self: &Arc<Self>, id: &str) {
        let Some(job) = self.get(id) else { return };
        if job.cancel.is_cancelled() {
            return;
        }
        let cancel = job.cancel.clone();
        let _ = std::fs::create_dir_all(&job.workdir);
        let (proxy_url, link) = self.proxy.register(id);

        let result: Result<Finished, Failure> = async {
            // Polite mode: wait for one of the site's few slots and its spacing between starts
            let me = self.clone();
            let me2 = self.clone();
            let wait_id = id.to_string();
            let urgent_id = id.to_string();
            let _slot = self
                .gate
                .slot(
                    &job.url,
                    &cancel,
                    move |stage| {
                        me.update(&wait_id, |j| {
                            j.status = "queued".into();
                            j.stage = stage.into();
                        });
                    },
                    move || me2.get(&urgent_id).is_some_and(|j| j.priority),
                )
                .await
                .map_err(|_| Failure::Cancelled)?;
            self.update(id, |j| {
                j.status = "starting".into();
                j.stage = "Resolving".into();
            });
            if job.mode == "direct" {
                return direct::run(self.clone(), id, &cancel, link.clone())
                    .await
                    .map(|path| Finished { filepath: Some(path), ..Default::default() });
            }
            // YouTube now and then refuses a stream with 403, and a connection can drop;
            // a second try, after a pause, usually gets through
            let mut attempt = 1;
            loop {
                match self.download_with_login(&job, &cancel, &proxy_url).await {
                    Ok(done) => return Ok(done),
                    Err(Failure::Error(msg))
                        if attempt == 1
                            && !cancel.is_cancelled()
                            && (msg.contains("HTTP Error 403") || NETWORK_ERROR.is_match(&msg)) =>
                    {
                        tracing::warn!("Job {id}: {}, trying once more", msg.chars().take(120).collect::<String>());
                        self.update(id, |j| {
                            j.status = "starting".into();
                            j.stage = "Retrying shortly".into();
                            j.progress = 0.0;
                            j.streams_done = 0;
                        });
                        politeness::retry_pause(&cancel).await.map_err(|_| Failure::Cancelled)?;
                        attempt += 1;
                    }
                    Err(e) => return Err(e),
                }
            }
        }
        .await;
        self.proxy.unregister(id);
        match result {
            Ok(done) => self.finish(id, done),
            Err(failure) => self.fail(id, failure),
        }
    }

    fn finish(self: &Arc<Self>, id: &str, done: Finished) {
        let Some(job) = self.get(id) else {
            // Removed while it was finishing up: nobody wants the file any more
            if let Some(dir) = self.removed_workdir(id) {
                let _ = std::fs::remove_dir_all(dir);
            }
            return;
        };
        let placed = (|| -> Result<(PathBuf, Option<String>), String> {
            let filepath = match done.filepath.filter(|p| p.is_file()) {
                Some(p) => p,
                None => {
                    // Picture and sound come as two files; without ffmpeg they stay that way
                    if finished_files(&job.workdir, false).len() > 1 && job.mode != "direct" {
                        return Err("The picture and the sound were downloaded, but couldn't be joined: FFmpeg isn't working on this computer. Install or update it, then try again.".into());
                    }
                    largest_file(&job.workdir, false).ok_or("Download finished but no file was produced.")?
                }
            };
            let (stem, ext) = if job.mode == "direct" {
                files::split_name(job.direct_name.as_deref().unwrap_or("download"))
            } else {
                let title = Some(job.title.clone())
                    .filter(|t| !t.is_empty())
                    .or(done.title.clone().filter(|t| !t.is_empty()))
                    .unwrap_or_else(|| "video".into());
                let ext = filepath.extension().map(|e| format!(".{}", e.to_string_lossy())).unwrap_or_default();
                (files::safe_title(&title), ext)
            };
            let folder = PathBuf::from(self.settings.get().folders.get(&job.category));
            let target = files::place(&filepath, &folder, &stem, &ext).map_err(|e| format!("Couldn't move the file to {}: {e}", folder.display()))?;
            let _ = std::fs::remove_dir_all(&job.workdir);
            let mut notice = None;
            if let (Some(wanted), Some(got)) = (EXACT_HEIGHT.captures(&job.format_id), done.height) {
                let wanted: f64 = wanted[1].parse().unwrap_or(0.0);
                if got > 0.0 && got < wanted {
                    notice = Some(format!(
                        "Got {}p instead of {}p: the site only offered up to {}p for this download. Try again later for the full quality.",
                        got as i64, wanted as i64, got as i64
                    ));
                }
            }
            Ok((target, notice))
        })();
        match placed {
            Ok((target, notice)) => {
                let size = std::fs::metadata(&target).map(|m| m.len()).ok();
                self.update(id, |j| {
                    if j.title.is_empty() {
                        j.title = done.title.clone().filter(|t| !t.is_empty()).unwrap_or_else(|| {
                            target.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "video".into())
                        });
                    }
                    if j.thumbnail.is_empty() {
                        j.thumbnail = done.thumbnail.clone().unwrap_or_default();
                    }
                    j.status = "done".into();
                    j.stage = "Ready".into();
                    j.progress = 100.0;
                    j.filename = target.file_name().map(|n| n.to_string_lossy().into_owned());
                    j.filepath = Some(target.clone());
                    j.filesize = size;
                    j.downloaded_bytes = size.unwrap_or(j.downloaded_bytes);
                    j.speed = None;
                    j.eta = None;
                    j.notice = notice;
                    j.priority = false;
                    j.pausing = false;
                    j.finished_at = Some(now());
                    // The login was only needed to fetch the file
                    j.cookie_text = None;
                });
                tracing::info!("Job {id}: done -> {}", target.display());
                if let Some(d) = self.dict(id) {
                    let _ = self.events.send(Event::Done(d));
                }
                // Removed while it was finishing up: nobody asked for the file any more
                if self.get(id).is_none() {
                    let _ = std::fs::remove_file(&target);
                }
            }
            Err(msg) => self.fail(id, Failure::Error(msg)),
        }
    }

    fn fail(self: &Arc<Self>, id: &str, failure: Failure) {
        let Some(job) = self.get(id) else {
            // Removed: its partial files go too
            if let Some(dir) = self.removed_workdir(id) {
                let _ = std::fs::remove_dir_all(dir);
            }
            return;
        };
        if job.pausing {
            // Keep the partial files: a resume continues from them
            self.update(id, |j| {
                j.status = "paused".into();
                j.stage = String::new();
                j.speed = None;
                j.eta = None;
            });
            tracing::info!("Job {id}: paused");
            return;
        }
        let _ = std::fs::remove_dir_all(&job.workdir);
        if (job.cancel.is_cancelled() && !job.stopping) || matches!(failure, Failure::Cancelled) {
            self.update(id, |j| {
                j.status = "cancelled".into();
                j.stage = String::new();
                j.speed = None;
                j.eta = None;
                j.priority = false;
                j.finished_at = Some(now());
            });
        } else {
            let Failure::Error(msg) = failure else { unreachable!() };
            tracing::warn!("Job {id}: failed: {msg}");
            self.update(id, |j| {
                j.status = "error".into();
                j.stage = String::new();
                j.error = Some(clean_error(&msg));
                j.speed = None;
                j.eta = None;
                j.priority = false;
                j.finished_at = Some(now());
            });
            if let Some(d) = self.dict(id) {
                let _ = self.events.send(Event::Failed(d));
            }
        }
    }

    fn removed_workdir(&self, id: &str) -> Option<PathBuf> {
        let settings = self.settings.get();
        files::CATEGORIES
            .iter()
            .map(|c| files::work_root(Path::new(settings.folders.get(c))).join(id))
            .find(|p| p.exists())
    }

    /// Anonymous first; with the login if the site insists (ytdlp.py extract)
    async fn download_with_login(self: &Arc<Self>, job: &Job, cancel: &CancellationToken, proxy_url: &str) -> Result<Finished, Failure> {
        let login = Login::for_request(job.cookie_text.as_deref()).map_err(Failure::Error)?;
        match self.download_once(job, cancel, proxy_url, None).await {
            Err(Failure::Error(msg)) => match &login {
                Some(login) if login.worth_retry(&msg) && !cancel.is_cancelled() => {
                    self.update(&job.id, |j| j.streams_done = 0);
                    self.download_once(job, cancel, proxy_url, Some(login.path())).await
                }
                _ => Err(Failure::Error(msg)),
            },
            other => other,
        }
    }

    async fn download_once(self: &Arc<Self>, job: &Job, cancel: &CancellationToken, proxy_url: &str, cookies: Option<&Path>) -> Result<Finished, Failure> {
        let cfg = config::get();
        // A recording cut off before (a lost connection, a restart) can't be continued: keep it as it is
        if self.get(&job.id).is_some_and(|j| j.live) {
            if let Some(path) = save_recording(job).await {
                return Ok(Finished { filepath: Some(path), ..Default::default() });
            }
        }
        let (program, mut args) = ytdlp::base_args(cookies, &job.headers).map_err(Failure::Error)?;
        // Cut to 80 bytes: some sites' ids are hundreds long, more than a file name may be
        let outtmpl = job.workdir.join("%(id).80B.%(ext)s");
        args.extend(
            [
                "--newline",
                "--progress",
                "--no-simulate",
                "--no-mtime",
                "--no-playlist",
                "--progress-delta",
                "0.25",
                "--progress-template",
                "download:VGP %(progress.{status,downloaded_bytes,total_bytes,total_bytes_estimate,fragment_index,fragment_count,speed,eta,filename})j\t%(info.{id,format_id,vcodec,title,thumbnail})j",
                "--progress-template",
                "postprocess:VGPP %(progress.{status,postprocessor})j",
                "--print",
                "before_dl:VGINFO %(.{is_live,title,thumbnail})j",
                "--print",
                "after_move:VGDONE %(.{filepath,height,title,thumbnail})j",
                "--merge-output-format",
                "mp4/mkv",
                "--no-resize-buffer",
            ]
            .map(String::from),
        );
        args.extend(["-o".into(), outtmpl.to_string_lossy().into_owned()]);
        args.extend(["-f".into(), format_selector(&job.format_id)]);
        args.extend(["-N".into(), cfg.fragment_parallel.to_string()]);
        args.extend(["--buffer-size".into(), format!("{}K", cfg.read_kb)]);
        if cfg.http_chunk_mb > 0.0 {
            args.extend(["--http-chunk-size".into(), format!("{}", (cfg.http_chunk_mb * 1024.0 * 1024.0) as u64)]);
        }
        if job.format_id == "audio-mp3" {
            args.extend(["-x", "--audio-format", "mp3", "--audio-quality", "192K"].map(String::from));
        }
        if cfg!(windows) {
            // Nothing can ask ffmpeg to close the file there; in pieces, a recording plays anyway
            args.extend(["--downloader-args", "ffmpeg_o:-movflags +frag_keyframe+empty_moov"].map(String::from));
        }
        args.extend(politeness::polite_args());
        args.extend(["--proxy".into(), proxy_url.to_string()]);
        args.push("--".into());
        args.push(job.url.clone());

        tracing::info!("Job {}: downloading {} as {}", job.id, job.url, job.format_id);
        let unpacked = ytdlp::Unpacked::new().map_err(|e| Failure::Error(format!("Couldn't start yt-dlp: {e}")))?;
        let mut child = ytdlp::command(&program, &args, &unpacked)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .group_spawn()
            .map_err(|e| Failure::Error(format!("Couldn't start yt-dlp: {e}")))?;
        let stdout = child.inner().stdout.take().unwrap();
        let stderr = child.inner().stderr.take().unwrap();
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<(bool, String)>();
        for (is_err, reader) in [(false, Box::new(stdout) as Box<dyn tokio::io::AsyncRead + Unpin + Send>), (true, Box::new(stderr))] {
            let tx = tx.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(reader).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    if tx.send((is_err, line)).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);

        let mut finished = Finished::default();
        let mut errors: Vec<String> = vec![];
        let mut tail: Vec<String> = vec![];
        let mut live = false;
        let mut tick = tokio::time::interval(Duration::from_secs(1));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                line = rx.recv() => {
                    let Some((is_err, line)) = line else { break };
                    if let Some(rest) = line.strip_prefix("VGP ") {
                        self.on_progress(&job.id, rest);
                    } else if let Some(rest) = line.strip_prefix("VGPP ") {
                        self.on_postprocess(&job.id, rest);
                    } else if let Some(rest) = line.strip_prefix("VGINFO ") {
                        let info: Value = serde_json::from_str(rest).unwrap_or_default();
                        live = info["is_live"] == true;
                        if live {
                            self.on_live(&job.id, &info);
                        }
                    } else if let Some(rest) = line.strip_prefix("VGDONE ") {
                        if let Ok(v) = serde_json::from_str::<Value>(rest) {
                            finished.filepath = v["filepath"].as_str().map(PathBuf::from);
                            finished.height = v["height"].as_f64();
                            finished.title = v["title"].as_str().map(String::from);
                            finished.thumbnail = v["thumbnail"].as_str().map(String::from);
                        }
                    } else if line.starts_with("ERROR:") {
                        errors.push(line);
                    } else if is_err && !line.trim().is_empty() {
                        tail.push(line);
                        if tail.len() > 20 { tail.remove(0); }
                    }
                }
                // yt-dlp leaves live streams to ffmpeg and says nothing about how far they are
                _ = tick.tick(), if live => {
                    let size = largest_file(&job.workdir, true).and_then(|p| p.metadata().ok()).map_or(0, |m| m.len());
                    self.update(&job.id, |j| {
                        j.speed = Some(size.saturating_sub(j.downloaded_bytes) as f64);
                        j.downloaded_bytes = size;
                    });
                }
                _ = cancel.cancelled() => {
                    let keep = self.get(&job.id).is_some_and(|j| j.stopping);
                    #[cfg(unix)]
                    if keep {
                        // Lets ffmpeg close the file properly
                        use command_group::{Signal, UnixChildExt};
                        let _ = child.signal(Signal::SIGINT);
                        let _ = tokio::time::timeout(Duration::from_secs(8), child.wait()).await;
                    }
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    if keep {
                        return match save_recording(job).await {
                            Some(path) => Ok(Finished { filepath: Some(path), ..Default::default() }),
                            None => Err(Failure::Error("Nothing was recorded yet.".into())),
                        };
                    }
                    return Err(Failure::Cancelled);
                }
            }
        }
        let status = child.wait().await.map_err(|e| Failure::Error(e.to_string()))?;
        if cancel.is_cancelled() {
            return Err(Failure::Cancelled);
        }
        if !status.success() {
            if live {
                // The stream broke off: what came in until then is worth keeping
                if let Some(path) = save_recording(job).await {
                    return Ok(Finished { filepath: Some(path), ..Default::default() });
                }
            }
            let msg = errors.last().cloned().unwrap_or_else(|| ytdlp::error_from_stderr(&tail.join("\n"), status.code()));
            return Err(Failure::Error(msg));
        }
        Ok(finished)
    }

    fn on_progress(&self, id: &str, rest: &str) {
        let (p, info) = rest.split_once('\t').unwrap_or((rest, "{}"));
        let (Ok(p), Ok(info)) = (serde_json::from_str::<Value>(p), serde_json::from_str::<Value>(info)) else { return };
        let get = |v: &Value, k: &str| v.get(k).and_then(Value::as_f64);
        let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).filter(|s| *s != "NA").map(String::from);
        let streams = stream_count(&info, text(&p, "filename").as_deref());
        let limit = self.proxy.limit_kbps.read().to_owned();
        let held = self.proxy.priority_job.read().as_deref().is_some_and(|p| p != id);
        let measured = self.proxy_rate(id);
        self.update(id, |j| {
            if j.title.is_empty() {
                if let Some(t) = text(&info, "title") {
                    j.title = t;
                }
            }
            if j.thumbnail.is_empty() {
                if let Some(t) = text(&info, "thumbnail") {
                    j.thumbnail = t;
                }
            }
            match p.get("status").and_then(Value::as_str) {
                Some("downloading") => {
                    let total = get(&p, "total_bytes").filter(|t| *t > 0.0).or(get(&p, "total_bytes_estimate").filter(|t| *t > 0.0));
                    let done = get(&p, "downloaded_bytes").unwrap_or(0.0);
                    let fraction = match (total, get(&p, "fragment_count").filter(|c| *c > 0.0)) {
                        (Some(total), _) => (done / total).min(1.0),
                        (None, Some(count)) => get(&p, "fragment_index").unwrap_or(0.0) / count,
                        _ => 0.0,
                    };
                    let index = j.streams_done.min(streams - 1);
                    let (mut speed, mut eta) = (get(&p, "speed"), get(&p, "eta"));
                    if limit > 0.0 || held {
                        // What actually arrived over the last few seconds, pauses included
                        speed = measured;
                        if let (Some(s), Some(t)) = (speed, total) {
                            if s > 0.0 && t > done {
                                eta = Some((t - done) / s);
                            }
                        }
                    }
                    let kind = if streams > 1 {
                        if text(&info, "vcodec").unwrap_or_else(|| "none".into()) != "none" { "Video" } else { "Audio" }
                    } else {
                        ""
                    };
                    j.status = "downloading".into();
                    j.stage = if kind.is_empty() { "Downloading".into() } else { format!("{kind} stream") };
                    j.progress = ((index as f64 + fraction) / streams as f64 * 100.0).min(99.0);
                    j.downloaded_bytes = done as u64;
                    j.total_bytes = total;
                    j.speed = speed;
                    j.eta = eta;
                    j.stream = if streams > 1 { format!("{}/{}", index + 1, streams) } else { String::new() };
                }
                Some("finished") => j.streams_done += 1,
                _ => {}
            }
        });
    }

    /// A live stream started recording
    fn on_live(&self, id: &str, info: &Value) {
        self.update(id, |j| {
            let text = |key: &str| info[key].as_str().unwrap_or("").to_string();
            if j.title.is_empty() {
                j.title = text("title");
            }
            if j.thumbnail.is_empty() {
                j.thumbnail = text("thumbnail");
            }
            j.live = true;
            j.status = "downloading".into();
            j.stage = "Recording".into();
            j.total_bytes = None;
            j.downloaded_bytes = 0;
            j.eta = None;
        });
    }

    fn proxy_rate(&self, id: &str) -> Option<f64> {
        self.proxy.link_rate(id)
    }

    fn on_postprocess(&self, id: &str, rest: &str) {
        let Ok(p) = serde_json::from_str::<Value>(rest) else { return };
        if p.get("status").and_then(Value::as_str) != Some("started") {
            return;
        }
        let name = p.get("postprocessor").and_then(Value::as_str).unwrap_or("").to_string();
        if name == "MoveFiles" {
            return;
        }
        self.update(id, |j| {
            j.status = if name == "Merger" { "merging" } else { "processing" }.into();
            j.stage = stage_name(&name);
            j.speed = None;
            j.eta = None;
        });
    }

    /// Progress of a direct download (direct.rs)
    pub fn direct_progress(&self, id: &str, done: u64, total: Option<u64>, speed: Option<f64>, connections: usize) {
        self.update(id, |j| {
            j.status = "downloading".into();
            j.stage = if connections > 1 { format!("{connections} connections") } else { "Downloading".into() };
            j.downloaded_bytes = done;
            j.total_bytes = total.map(|t| t as f64);
            j.progress = total.filter(|t| *t > 0).map_or(0.0, |t| (done as f64 / t as f64 * 100.0).min(99.0));
            j.speed = speed;
            j.eta = match (speed, total) {
                (Some(s), Some(t)) if s > 0.0 && t > done => Some((t - done) as f64 / s),
                _ => None,
            };
        });
    }

    /// Learn a direct download's name from the server, when the browser didn't give one
    pub fn set_direct_name(&self, id: &str, name: String) {
        self.update(id, |j| {
            if j.direct_name.is_none() {
                j.category = files::category_for_name(&name).into();
                j.filename = Some(name.clone());
                j.direct_name = Some(name);
            }
        });
    }

    // --- persistence and cleanup ---------------------------------------------

    fn save(&self) {
        let jobs: Vec<Job> = self.st.lock().jobs.values().cloned().collect();
        if let Ok(data) = serde_json::to_vec(&jobs) {
            if let Err(e) = write_atomic(&self.jobs_file, &data) {
                tracing::warn!("Couldn't save the job list: {e}");
            }
        }
    }

    async fn save_loop(self: Arc<Self>) {
        let mut rx = self.subscribe();
        loop {
            if rx.changed().await.is_err() {
                return;
            }
            // At most once a second; progress moves often
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
            rx.borrow_and_update();
            let me = self.clone();
            let _ = tokio::task::spawn_blocking(move || me.save()).await;
        }
    }

    pub fn save_now(&self) {
        self.save();
    }

    async fn sweep_loop(self: Arc<Self>) {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(300)).await;
            let ttl = config::get().job_ttl_secs;
            if ttl <= 0.0 {
                continue;
            }
            let cutoff = now() - ttl;
            let expired: Vec<String> = {
                let st = self.st.lock();
                st.jobs.values().filter(|j| j.is_finished() && j.finished_at.is_some_and(|t| t < cutoff)).map(|j| j.id.clone()).collect()
            };
            if !expired.is_empty() {
                // Only off the list: the files are the user's
                self.remove_many(&expired);
            }
        }
    }

    /// Work folders no job points at any more (removed while the app was closed, a crash)
    fn clean_orphan_workdirs(&self) {
        let settings = self.settings.get();
        let known: HashMap<PathBuf, ()> = self.st.lock().jobs.values().map(|j| (j.workdir.clone(), ())).collect();
        for c in files::CATEGORIES {
            let root = files::work_root(Path::new(settings.folders.get(c)));
            let Ok(entries) = std::fs::read_dir(&root) else { continue };
            for entry in entries.flatten() {
                if !known.contains_key(&entry.path()) {
                    let _ = std::fs::remove_dir_all(entry.path());
                }
            }
            let _ = std::fs::remove_dir(&root);
        }
    }
}

/// How many streams this download fetches. Parts to be merged are named <id>.f<format>.<ext>,
/// so a part named like that is one of two.
fn stream_count(info: &Value, filename: Option<&str>) -> usize {
    if let Some(formats) = info.get("requested_formats").and_then(Value::as_array) {
        if !formats.is_empty() {
            return formats.len();
        }
    }
    let name = filename.map(|f| f.rsplit(['/', '\\']).next().unwrap_or(f)).unwrap_or("");
    let fid = info.get("format_id").and_then(Value::as_str).filter(|s| *s != "NA");
    match fid {
        Some(fid) if name.contains(&format!(".f{fid}.")) => 2,
        _ => 1,
    }
}

/// Turn what a live stream left behind into a normal file
async fn save_recording(job: &Job) -> Option<PathBuf> {
    let part = largest_file(&job.workdir, true).filter(|p| p.metadata().is_ok_and(|m| m.len() > 0))?;
    let mut ffmpeg = tools::paths().ffmpeg?;
    if ffmpeg.is_dir() {
        ffmpeg.push(format!("ffmpeg{}", std::env::consts::EXE_SUFFIX));
    }
    let kinds: &[(&str, &[&str])] = match job.format_id.as_str() {
        "audio-mp3" => &[("mp3", &["-vn", "-b:a", "192k"])],
        f if f.starts_with("audio") => &[("m4a", &["-vn", "-c", "copy"]), ("mka", &["-vn", "-c", "copy"])],
        _ => &[("mp4", &["-c", "copy", "-movflags", "+faststart"]), ("mkv", &["-c", "copy"])],
    };
    for (ext, args) in kinds {
        let out = job.workdir.join(format!("recording.{ext}"));
        let mut cmd = tokio::process::Command::new(&ffmpeg);
        cmd.args(["-v", "error", "-y", "-i"]).arg(&part).args(*args).arg(&out);
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
        foreign(&mut cmd);
        if cmd.status().await.is_ok_and(|s| s.success()) && out.metadata().is_ok_and(|m| m.len() > 0) {
            return Some(out);
        }
        let _ = std::fs::remove_file(&out);
    }
    None
}

/// The biggest file there; `unfinished` counts the ones still being written too
fn largest_file(dir: &Path, unfinished: bool) -> Option<PathBuf> {
    finished_files(dir, unfinished).into_iter().max_by_key(|p| std::fs::metadata(p).map(|m| m.len()).unwrap_or(0))
}

fn finished_files(dir: &Path, unfinished: bool) -> Vec<PathBuf> {
    std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_file())
        .filter(|p| {
            let name = p.to_string_lossy();
            !((name.ends_with(".part") && !unfinished) || name.ends_with(".ytdl") || name.contains(".part-Frag") || name.ends_with(".vgpart.json"))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selectors() {
        assert_eq!(format_selector(""), "bv*+ba[ext=m4a]/bv*+ba/b");
        assert_eq!(format_selector("audio-mp3"), "ba/b");
        assert_eq!(
            format_selector("h1080"),
            "bv*[height=1080][vcodec^=avc1]+ba[ext=m4a]/bv*[height=1080]+ba[ext=m4a]/bv*[height=1080]+ba/b[height=1080]/bv*[height<=1080]+ba/b[height<=1080]/b"
        );
        assert_eq!(format_selector("720p"), "bv*[height<=720]+ba[ext=m4a]/bv*[height<=720]+ba/b[height<=720]/b");
        assert_eq!(format_selector("137+140"), "137+140");
    }

    #[test]
    fn streams() {
        let info = json!({"id": "abc", "format_id": "137"});
        assert_eq!(stream_count(&info, Some("/x/abc.f137.mp4.part")), 2);
        assert_eq!(stream_count(&info, Some("/x/abc.mp4")), 1);
        assert_eq!(stream_count(&json!({"id": "NA", "format_id": "NA"}), Some("NA.fNA.mp4")), 1);
    }
}
