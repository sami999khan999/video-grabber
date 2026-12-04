//! Looking a link up: formats for a video, entries for a playlist (services.py).

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use regex::Regex;
use serde_json::{json, Map, Value};

use crate::{config, direct};
use crate::util::first_max_by;
use crate::ytdlp::{self, is_youtube_host, mix_video_url, playing_playlist};

/// Mixes and YouTube's feeds never end; they come this many at a time ("Load more")
pub const ENDLESS_LIST_LENGTH: u64 = 100;

type CacheKey = (String, u64);
static CACHE: Mutex<Option<HashMap<CacheKey, (Instant, Value)>>> = Mutex::new(None);

/// Title, thumbnail, duration and formats of a video, or a playlist's entries (a page of them
/// from entry `start` for endless lists, with `next_start` set while there may be more).
pub async fn extract_video_info(
    url: &str,
    headers: &[(String, String)],
    cookie_text: Option<&str>,
    start: u64,
) -> Result<Value, String> {
    if cookie_text.is_some() {
        // Someone's login was used: the answer is theirs, so it isn't cached
        return extract_uncached(url, headers, cookie_text, start).await;
    }
    let ttl = config::get().info_cache_secs;
    let key = (url.to_string(), start);
    if let Some((at, value)) = CACHE.lock().get_or_insert_with(HashMap::new).get(&key) {
        if at.elapsed().as_secs_f64() < ttl {
            return Ok(value.clone());
        }
    }
    let result = extract_uncached(url, headers, None, start).await?;
    let mut guard = CACHE.lock();
    let cache = guard.get_or_insert_with(HashMap::new);
    // Keep the cache small: drop expired entries, then the oldest
    cache.retain(|_, (at, _)| at.elapsed().as_secs_f64() < ttl);
    if cache.len() >= 200 {
        if let Some(oldest) = cache.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) {
            cache.remove(&oldest);
        }
    }
    cache.insert(key, (Instant::now(), result.clone()));
    Ok(result)
}

async fn extract_uncached(url: &str, headers: &[(String, String)], cookie_text: Option<&str>, start: u64) -> Result<Value, String> {
    tracing::info!("Extracting info for URL: {url}{}", if start > 1 { format!(" from entry {start}") } else { String::new() });
    // A video played inside a playlist or Mix brings the whole list, that video marked
    let playing = playing_playlist(url);
    let endless = (playing.is_some() && url.contains("list=RD")) || ytdlp::is_youtube_feed(url);
    let mut args: Vec<String> = vec!["-J".into(), "--flat-playlist".into()];
    args.push(if playing.is_some() { "--yes-playlist" } else { "--no-playlist" }.into());
    if endless {
        args.extend(["--playlist-start".into(), start.to_string()]);
        args.extend(["--playlist-end".into(), (start + ENDLESS_LIST_LENGTH - 1).to_string()]);
    }
    let mut info = ytdlp::extract_info(url, headers, cookie_text, &args).await?;
    // DASH, Smooth Streaming and HDS streams come without their length, which the sizes are worked out from
    let silent = |f: &Value| matches!(str_of(f, "protocol"), Some("http_dash_segments" | "ism" | "f4m"));
    if truthy(info.get("duration")).is_none()
        && info["is_live"] != true
        && str_of(&info, "extractor_key") == Some("Generic")
        && info["formats"].as_array().is_some_and(|f| f.iter().any(silent))
    {
        let length = tokio::time::timeout(Duration::from_secs(8), stream_length(url, headers, cookie_text)).await;
        if let Ok(Some(length)) = length {
            info["duration"] = json!(length);
        }
    }
    let mut out = build_for(&info, url, start)?;
    let is_hls = str_of(&info, "extractor_key") == Some("Generic")
        && info["formats"].as_array().is_some_and(|f| f.iter().any(|f| str_of(f, "protocol").is_some_and(|p| p.starts_with("m3u8"))));
    // A stream in one quality doesn't say its bitrate
    if out["kind"] == "video" && out["formats"][0]["filesize"].is_null() && is_hls {
        let sampled = tokio::time::timeout(Duration::from_secs(8), sample_size(url, headers, cookie_text)).await;
        if let Ok(Some(size)) = sampled {
            out["formats"][0]["filesize"] = json!(size);
        }
    }
    Ok(out)
}

async fn stream_length(url: &str, headers: &[(String, String)], cookie_text: Option<&str>) -> Option<f64> {
    let get = direct::client().ok()?.get(url).headers(direct::headers_for(headers, cookie_text, url));
    let manifest = get.send().await.ok()?.error_for_status().ok()?.bytes().await.ok()?;
    manifest_length(&manifest)
}

/// How long a stream says it is, in seconds
fn manifest_length(manifest: &[u8]) -> Option<f64> {
    static DASH: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"mediaPresentationDuration="P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?""#).unwrap());
    static SMOOTH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<SmoothStreamingMedia[^>]*").unwrap());
    static SMOOTH_LENGTH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\sDuration="(\d+)""#).unwrap());
    static SMOOTH_SCALE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"\sTimeScale="(\d+)""#).unwrap());
    static HDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"<duration>\s*([\d.]+)\s*</duration>").unwrap());
    // Smooth Streaming ones are often UTF-16; what's looked for is plain ASCII
    let bytes: Vec<u8> = manifest.iter().copied().filter(|b| *b != 0).collect();
    let text = String::from_utf8_lossy(&bytes);
    let number = |c: &regex::Captures, i: usize| c.get(i).and_then(|m| m.as_str().parse::<f64>().ok());
    let length = if let Some(c) = DASH.captures(&text) {
        [86400.0, 3600.0, 60.0, 1.0].iter().enumerate().map(|(i, unit)| number(&c, i + 1).unwrap_or(0.0) * unit).sum()
    } else if let Some(root) = SMOOTH.find(&text) {
        let scale = SMOOTH_SCALE.captures(root.as_str()).and_then(|c| number(&c, 1)).filter(|s| *s > 0.0);
        number(&SMOOTH_LENGTH.captures(root.as_str())?, 1)? / scale.unwrap_or(10_000_000.0)
    } else {
        number(&HDS.captures(&text)?, 1)?
    };
    (length > 0.0).then_some(length)
}

/// Roughly how big a stream is: the size of a few pieces, times how many there are
async fn sample_size(url: &str, headers: &[(String, String)], cookie_text: Option<&str>) -> Option<u64> {
    let client = direct::client().ok()?;
    let get = |u: &str| client.get(u).headers(direct::headers_for(headers, cookie_text, u)).send();
    let playlist = get(url).await.ok()?.error_for_status().ok()?.text().await.ok()?;
    // Live ones have no end, and a list of streams has no pieces
    if !playlist.contains("#EXT-X-ENDLIST") || playlist.contains("#EXT-X-STREAM-INF") {
        return None;
    }
    let base = url::Url::parse(url).ok()?;
    let mut pieces: Vec<String> = vec![];
    for line in playlist.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')) {
        let piece = base.join(line).ok()?.to_string();
        // Pieces can be parts of one file
        if pieces.last() != Some(&piece) {
            pieces.push(piece);
        }
    }
    const SAMPLES: usize = 6;
    let step = pieces.len().div_ceil(SAMPLES).max(1);
    // Only the headers are waited for; dropping the answer stops the rest
    let sizes = futures_util::future::join_all(pieces.iter().skip(step / 2).step_by(step).map(|p| async move {
        get(p).await.ok()?.error_for_status().ok()?.content_length()
    }))
    .await;
    let sizes: Vec<u64> = sizes.into_iter().flatten().collect();
    (!sizes.is_empty()).then(|| sizes.iter().sum::<u64>() / sizes.len() as u64 * pieces.len() as u64)
}

/// What /api/info/ answers for a -J answer to `url` (the same rules as the lookup itself)
pub fn build_for(info: &Value, url: &str, start: u64) -> Result<Value, String> {
    let playing = playing_playlist(url);
    let endless = (playing.is_some() && url.contains("list=RD")) || ytdlp::is_youtube_feed(url);
    build(info, url, start, playing, endless)
}

/// Turn yt-dlp's -J answer into what /api/info/ returns.
pub fn build(info: &Value, url: &str, start: u64, playing: Option<String>, endless: bool) -> Result<Value, String> {
    if info.get("_type").and_then(Value::as_str) == Some("playlist") || info.get("entries").is_some_and(|e| !e.is_null()) {
        // A later page that comes back empty is simply the end of the list
        let mut result = playlist_info(info, url, start > 1)?;
        if let Some(current) = playing {
            result.insert("current".into(), json!(current));
        }
        // A full page means there may be more (counted before repeats were dropped)
        let count = info.get("entries").and_then(Value::as_array).map_or(0, Vec::len) as u64;
        let full = endless && count >= ENDLESS_LIST_LENGTH;
        result.insert("next_start".into(), if full { json!(start + ENDLESS_LIST_LENGTH) } else { Value::Null });
        return Ok(Value::Object(result));
    }

    let empty = vec![];
    let formats: &Vec<Value> = info.get("formats").and_then(Value::as_array).unwrap_or(&empty);
    let duration = num(info.get("duration")).unwrap_or(0.0);
    let audio_only: Vec<&Value> = formats.iter().filter(|f| has_audio(f) && !has_video(f)).collect();

    // Audio track that gets merged into video downloads (AAC preferred, like the job selectors)
    let m4a_audio: Vec<&Value> = audio_only.iter().copied().filter(|f| str_of(f, "ext") == Some("m4a")).collect();
    let abr = |f: &&Value| num(f.get("abr")).unwrap_or(0.0);
    let merge_audio = first_max_by(if m4a_audio.is_empty() { audio_only.clone() } else { m4a_audio.clone() }, abr);
    let merge_audio_size = merge_audio.and_then(|a| estimate_size(a, duration)).unwrap_or(0);

    // One choice per resolution: a choice is "this height", not a format id
    let mut by_height: Vec<(i64, Vec<&Value>)> = vec![];
    for f in formats {
        let Some(height) = num(f.get("height")).filter(|h| *h != 0.0) else { continue };
        if !has_video(f) {
            continue;
        }
        let height = height as i64;
        match by_height.iter_mut().find(|(h, _)| *h == height) {
            Some((_, group)) => group.push(f),
            None => by_height.push((height, vec![f])),
        }
    }

    let mut videos: Vec<Map<String, Value>> = vec![];
    for (height, group) in &by_height {
        // Describe the file this choice will most likely produce
        let picked = likely_pick(group);
        let fps = num(picked.get("fps")).unwrap_or(0.0);
        let hdr = str_of(picked, "dynamic_range").unwrap_or("SDR") != "SDR";
        let mut size = estimate_size(picked, duration);
        if let Some(s) = size.as_mut() {
            if *s != 0 && !has_audio(picked) {
                *s += merge_audio_size;
            }
        }
        let width = num(picked.get("width")).filter(|w| *w != 0.0).map_or(*height, |w| w as i64);
        let short_side = (*height).min(width);
        let note: Vec<String> = [
            match short_side {
                2160 => "4K".to_string(),
                1440 => "2K".to_string(),
                4320 => "8K".to_string(),
                _ => String::new(),
            },
            if fps >= 50.0 { format!("{}fps", fps as i64) } else { String::new() },
            if hdr { "HDR".to_string() } else { String::new() },
        ]
        .into_iter()
        .filter(|s| !s.is_empty())
        .collect();
        let mut v = Map::new();
        v.insert("format_id".into(), json!(format!("h{height}")));
        v.insert("quality".into(), json!(format!("{short_side}p")));
        v.insert("note".into(), json!(note.join(" · ")));
        v.insert("ext".into(), json!(output_ext(picked, merge_audio)));
        v.insert("height".into(), json!(height));
        v.insert("filesize".into(), json!(size));
        v.insert("type".into(), json!("video"));
        videos.push(v);
    }
    videos.sort_by_key(|v| -v["height"].as_i64().unwrap_or(0));

    let best = if let Some(top) = videos.first() {
        let mut best = top.clone();
        best.insert("format_id".into(), json!("best"));
        best.insert("quality".into(), json!("Best quality"));
        best.insert("note".into(), top["quality"].clone());
        best.insert("height".into(), json!(99999));
        Some(best)
    } else if let Some(last) = formats.last() {
        let mut best = Map::new();
        best.insert("format_id".into(), json!("best"));
        best.insert("quality".into(), json!("Best quality"));
        best.insert("note".into(), json!(""));
        best.insert("ext".into(), json!(str_of(last, "ext").unwrap_or("")));
        best.insert("height".into(), json!(99999));
        best.insert("filesize".into(), json!(estimate_size(last, duration)));
        best.insert("type".into(), json!("video"));
        Some(best)
    } else {
        None
    };

    let mut audios: Vec<Value> = vec![];
    if let Some(top) = first_max_by(m4a_audio.iter().copied(), abr) {
        audios.push(audio_choice("audio", "m4a", "AAC · original", top, duration));
    }
    let opus: Vec<&Value> = audio_only.iter().copied().filter(|f| str_of(f, "acodec").unwrap_or("").starts_with("opus")).collect();
    if let Some(top) = first_max_by(opus, abr) {
        audios.push(audio_choice("audio-opus", str_of(top, "ext").filter(|e| !e.is_empty()).unwrap_or("webm"), "Opus · original", top, duration));
    }
    if audios.is_empty() {
        if let Some(top) = first_max_by(audio_only.iter().copied(), abr) {
            audios.push(audio_choice("audio", str_of(top, "ext").unwrap_or(""), "original", top, duration));
        }
    }
    // MP3 works everywhere: converted from the best audio (or from the video's sound)
    if !formats.is_empty() {
        audios.push(json!({
            "format_id": "audio-mp3",
            "quality": "MP3",
            "note": "192 kbps · converted",
            "ext": "mp3",
            "height": 0,
            "filesize": if duration != 0.0 { json!((192_000.0 / 8.0 * duration) as i64) } else { Value::Null },
            "type": "audio",
        }));
    }

    let thumbnail = truthy(info.get("thumbnail"))
        .or_else(|| info.get("thumbnails").and_then(Value::as_array).and_then(|t| t.last()).and_then(|t| t.get("url")).cloned());

    let mut all: Vec<Value> = best.into_iter().map(Value::Object).collect();
    all.extend(videos.into_iter().map(Value::Object));
    all.extend(audios);
    let mut out = json!({
        "kind": "video",
        "title": info.get("title").cloned().unwrap_or(json!("")),
        "thumbnail": thumbnail.filter(|t| !t.is_null()).unwrap_or(json!("")),
        "duration": truthy(info.get("duration")).unwrap_or(json!(0)),
        "uploader": info.get("uploader").cloned().unwrap_or(json!("")),
        "webpage_url": url,
        "formats": all,
    });
    if info.get("is_live") == Some(&json!(true)) {
        out["live"] = json!(true);
    }
    Ok(out)
}

fn num(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64)
}

fn str_of<'a>(f: &'a Value, key: &str) -> Option<&'a str> {
    f.get(key).and_then(Value::as_str)
}

/// Python truthiness of a JSON value: None for null, false, 0, "" and empty containers
fn truthy(v: Option<&Value>) -> Option<Value> {
    let v = v?;
    let keep = match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64() != Some(0.0),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    };
    keep.then(|| v.clone())
}

fn has_video(f: &Value) -> bool {
    str_of(f, "vcodec").filter(|s| !s.is_empty()).unwrap_or("none") != "none"
}

fn has_audio(f: &Value) -> bool {
    str_of(f, "acodec").filter(|s| !s.is_empty()).unwrap_or("none") != "none"
}

/// The format the job selector would most likely take at this height: H.264 first, then bitrate.
fn likely_pick<'a>(group: &[&'a Value]) -> &'a Value {
    first_max_by(group.iter().copied(), |f| {
        (
            str_of(f, "vcodec").unwrap_or("").starts_with("avc1"),
            num(f.get("fps")).unwrap_or(0.0),
            num(f.get("tbr")).unwrap_or(0.0),
        )
    })
    .expect("a height group is never empty")
}

/// mp4 when the streams fit in it, mkv otherwise (the rule yt-dlp applies when merging).
fn output_ext(video: &Value, audio: Option<&Value>) -> String {
    let Some(audio) = audio.filter(|_| !has_audio(video)) else {
        return str_of(video, "ext").filter(|e| !e.is_empty()).unwrap_or("mp4").to_string();
    };
    get_compatible_ext(
        &[str_of(video, "vcodec")],
        &[str_of(audio, "acodec")],
        &[str_of(video, "ext")],
        &[str_of(audio, "ext")],
        Some(&["mp4", "mkv"]),
    )
}

/// yt-dlp's utils.get_compatible_ext, line for line.
pub fn get_compatible_ext(
    vcodecs: &[Option<&str>],
    acodecs: &[Option<&str>],
    vexts: &[Option<&str>],
    aexts: &[Option<&str>],
    preferences: Option<&[&str]>,
) -> String {
    let allow_mkv = preferences.is_none_or(|p| p.is_empty() || p.contains(&"mkv"));
    if allow_mkv && acodecs.len().max(vcodecs.len()) > 1 {
        return "mkv".into();
    }
    let compatible: [(&str, &[&str]); 2] = [
        ("mp4", &["av1", "hevc", "avc1", "mp4a", "ac-4", "h264", "aacl", "ec-3"]),
        ("webm", &["av1", "vp9", "vp8", "opus", "vrbs", "vp9x", "vp8x"]),
    ];
    // try_get(x[0].split('.')[0].replace('0', '').lower()): None when there is nothing to read
    let sanitize = |codecs: &[Option<&str>]| -> Option<String> {
        codecs.first().copied().flatten().map(|c| c.split('.').next().unwrap_or("").replace('0', "").to_lowercase())
    };
    let (vcodec, acodec) = (sanitize(vcodecs), sanitize(acodecs));
    let prefs: Vec<&str> = match preferences.filter(|p| !p.is_empty()) {
        Some(p) => p.to_vec(),
        None => compatible.iter().map(|(k, _)| *k).collect(),
    };
    for ext in &prefs {
        let set: &[&str] = compatible.iter().find(|(k, _)| k == ext).map_or(&[], |(_, s)| s);
        let has = |c: &Option<String>| c.as_deref().is_some_and(|c| set.contains(&c));
        if *ext == "mkv" || (has(&vcodec) && has(&acodec)) {
            return ext.to_string();
        }
    }
    let compatible_exts: [&[&str]; 2] = [
        &["mp3", "mp4", "m4a", "m4p", "m4b", "m4r", "m4v", "ismv", "isma", "mov"],
        &["webm", "weba"],
    ];
    let second: Vec<Option<&str>> = match preferences.filter(|p| !p.is_empty()) {
        Some(p) => p.iter().map(|e| Some(*e)).collect(),
        None => vexts.to_vec(),
    };
    for ext in second {
        let mut current: HashSet<Option<&str>> = HashSet::new();
        current.insert(ext);
        current.extend(vexts.iter().copied());
        current.extend(aexts.iter().copied());
        if ext == Some("mkv")
            || (current.len() == 1 && current.contains(&ext))
            || compatible_exts.iter().any(|set| current.iter().all(|e| e.is_some_and(|e| set.contains(&e))))
        {
            return ext.unwrap_or("None").to_string();
        }
    }
    if allow_mkv {
        "mkv".into()
    } else {
        preferences.and_then(|p| p.last()).unwrap_or(&"mkv").to_string()
    }
}

fn audio_choice(format_id: &str, ext: &str, note: &str, f: &Value, duration: f64) -> Value {
    let abr = num(f.get("abr")).filter(|a| *a != 0.0);
    json!({
        "format_id": format_id,
        "quality": abr.map_or("Audio".to_string(), |a| format!("{} kbps", a as i64)),
        "note": note,
        "ext": ext,
        "height": 0,
        "filesize": estimate_size(f, duration),
        "type": "audio",
    })
}

/// Exact size when known, otherwise bitrate (kbit/s) x duration.
fn estimate_size(f: &Value, duration: f64) -> Option<i64> {
    let size = num(f.get("filesize")).filter(|s| *s != 0.0).or_else(|| num(f.get("filesize_approx")).filter(|s| *s != 0.0));
    if let Some(size) = size {
        return Some(size as i64);
    }
    match num(f.get("tbr")) {
        Some(tbr) if tbr != 0.0 && duration != 0.0 => Some((tbr * 1000.0 / 8.0 * duration) as i64),
        _ => None,
    }
}

fn playlist_info(info: &Value, url: &str, allow_empty: bool) -> Result<Map<String, Value>, String> {
    let mut entries: Vec<Value> = vec![];
    let mut seen: HashSet<String> = HashSet::new();
    for entry in info.get("entries").and_then(Value::as_array).into_iter().flatten() {
        if truthy(Some(entry)).is_none() {
            continue;
        }
        let Some(mut entry_url) = truthy(entry.get("url"))
            .or_else(|| truthy(entry.get("webpage_url")))
            .and_then(|v| v.as_str().map(String::from))
        else {
            continue;
        };
        let ie_key = str_of(entry, "ie_key");
        // Flat YouTube entries carry the id rather than a full watch link
        if !entry_url.starts_with("http") && ie_key == Some("Youtube") {
            entry_url = format!("https://www.youtube.com/watch?v={entry_url}");
        }
        let mut title = truthy(entry.get("title")).unwrap_or_else(|| json!(entry_url));
        // Feeds list Mixes next to videos; take the video each one starts from
        if let Some(mix_video) = mix_video_url(&entry_url) {
            entry_url = mix_video;
            if let Some(t) = title.as_str() {
                title = json!(t.strip_prefix("Mix - ").unwrap_or(t));
            }
        } else if ie_key == Some("YoutubeTab") {
            // Other playlists and channels in a feed aren't one video each
            continue;
        }
        // Mixes and feeds repeat videos
        if !seen.insert(entry_url.clone()) {
            continue;
        }
        let last_thumb = entry
            .get("thumbnails")
            .and_then(Value::as_array)
            .and_then(|t| t.last())
            .map(|t| t.get("url").cloned().unwrap_or(Value::Null));
        entries.push(json!({
            "id": truthy(entry.get("id")).unwrap_or_else(|| json!(entry_url)),
            "url": entry_url,
            "title": title,
            "duration": truthy(entry.get("duration")).unwrap_or(json!(0)),
            "thumbnail": truthy(entry.get("thumbnail")).or(last_thumb).unwrap_or(json!("")),
            "uploader": truthy(entry.get("uploader")).or_else(|| truthy(entry.get("channel"))).unwrap_or(json!("")),
        }));
    }

    if entries.is_empty() && !allow_empty {
        if is_youtube_host(&ytdlp::host_of(url)) {
            return Err("Nothing to grab here. YouTube shows your history, feeds and private playlists \
                        only to a signed-in user, and the server has no working YouTube login. Be logged \
                        in to YouTube in the browser with the extension (it sends the login by itself), \
                        or upload a cookies.txt in the Cookies tab, then try again."
                .into());
        }
        return Err("This playlist is empty.".into());
    }

    let last_thumb = info
        .get("thumbnails")
        .and_then(Value::as_array)
        .and_then(|t| t.last())
        .map(|t| t.get("url").cloned().unwrap_or(Value::Null));
    let mut thumbnail = truthy(info.get("thumbnail")).or(last_thumb).unwrap_or(json!(""));
    if truthy(Some(&thumbnail)).is_none() {
        if let Some(first) = entries.first() {
            thumbnail = first["thumbnail"].clone();
        }
    }

    let mut out = Map::new();
    out.insert("kind".into(), json!("playlist"));
    out.insert("title".into(), truthy(info.get("title")).unwrap_or(json!("Playlist")));
    out.insert("thumbnail".into(), thumbnail);
    out.insert("uploader".into(), truthy(info.get("uploader")).or_else(|| truthy(info.get("channel"))).unwrap_or(json!("")));
    out.insert("webpage_url".into(), json!(url));
    out.insert("entries".into(), Value::Array(entries));
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ext(v: &str, a: &str, ve: &str, ae: &str) -> String {
        get_compatible_ext(&[Some(v)], &[Some(a)], &[Some(ve)], &[Some(ae)], Some(&["mp4", "mkv"]))
    }

    #[test]
    fn compatible_ext_matches_yt_dlp() {
        assert_eq!(ext("avc1.640028", "mp4a.40.2", "mp4", "m4a"), "mp4");
        assert_eq!(ext("vp09.00.40.08", "mp4a.40.2", "webm", "m4a"), "mkv");
        assert_eq!(ext("av01.0.08M.08", "mp4a.40.2", "mp4", "m4a"), "mp4");
        assert_eq!(ext("vp9", "opus", "webm", "webm"), "mkv");
        assert_eq!(get_compatible_ext(&[Some("vp9")], &[Some("opus")], &[Some("webm")], &[Some("webm")], None), "webm");
        assert_eq!(get_compatible_ext(&[None], &[Some("opus")], &[Some("webm")], &[Some("webm")], Some(&["mp4", "mkv"])), "mkv");
    }

    fn fmt(id: &str, vcodec: &str, acodec: &str, ext: &str, height: Option<i64>, tbr: f64) -> Value {
        json!({"format_id": id, "vcodec": vcodec, "acodec": acodec, "ext": ext, "height": height, "width": height.map(|h| h * 16 / 9), "tbr": tbr, "abr": if vcodec == "none" { json!(tbr) } else { Value::Null }, "fps": 30})
    }

    #[test]
    fn builds_video_choices() {
        let info = json!({
            "title": "T", "duration": 100, "uploader": "U", "thumbnail": "th",
            "formats": [
                fmt("140", "none", "mp4a.40.2", "m4a", None, 128.0),
                fmt("251", "none", "opus", "webm", None, 160.0),
                fmt("137", "avc1.640028", "none", "mp4", Some(1080), 4000.0),
                fmt("248", "vp9", "none", "webm", Some(1080), 3000.0),
                fmt("22", "avc1.64001F", "mp4a.40.2", "mp4", Some(720), 1500.0),
            ]
        });
        let out = build(&info, "https://x", 1, None, false).unwrap();
        let formats = out["formats"].as_array().unwrap();
        let ids: Vec<&str> = formats.iter().map(|f| f["format_id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["best", "h1080", "h720", "audio", "audio-opus", "audio-mp3"]);
        assert_eq!(formats[1]["ext"], "mp4");
        // 4000 kbit/s * 100 s + the m4a track (128 kbit/s * 100 s)
        assert_eq!(formats[1]["filesize"], 4000 * 1000 / 8 * 100 + 128 * 1000 / 8 * 100);
        assert_eq!(formats[0]["note"], "1080p");
        assert_eq!(formats[3]["quality"], "128 kbps");
        assert_eq!(formats[5]["filesize"], 2_400_000);
    }

    #[test]
    fn portrait_uses_the_short_side() {
        let info = json!({"formats": [{"vcodec": "avc1", "acodec": "mp4a", "ext": "mp4", "height": 1920, "width": 1080}]});
        let out = build(&info, "https://x", 1, None, false).unwrap();
        assert_eq!(out["formats"][1]["quality"], "1080p");
        assert_eq!(out["formats"][1]["format_id"], "h1920");
    }

    #[test]
    fn lengths_of_streams() {
        let length = |s: &str| manifest_length(s.as_bytes());
        assert_eq!(length(r#"<MPD type="static" mediaPresentationDuration="PT1H2M3.5S">"#), Some(3723.5));
        assert_eq!(length(r#"<MPD mediaPresentationDuration="P0Y">"#), None);
        assert_eq!(length(r#"<SmoothStreamingMedia MajorVersion="2" Duration="400000000">"#), Some(40.0));
        assert_eq!(length(r#"<SmoothStreamingMedia TimeScale="1000" Duration="5000"><c d="1"/>"#), Some(5.0));
        assert_eq!(length("<manifest><duration>40.0</duration>"), Some(40.0));
        let wide: Vec<u8> = r#"<SmoothStreamingMedia Duration="10000000">"#.encode_utf16().flat_map(u16::to_le_bytes).collect();
        assert_eq!(manifest_length(&wide), Some(1.0));
        assert_eq!(length("<html>"), None);
    }

    #[test]
    fn playlists() {
        let info = json!({"_type": "playlist", "title": "P", "entries": [
            {"url": "abcdefghijk", "ie_key": "Youtube", "title": "A", "id": "abcdefghijk"},
            {"url": "https://www.youtube.com/watch?list=RDxyzxyzxyzxy", "title": "Mix - Song"},
            {"url": "https://www.youtube.com/playlist?list=PL1", "ie_key": "YoutubeTab"},
            {"url": "abcdefghijk", "ie_key": "Youtube", "title": "A again"},
        ]});
        let out = build(&info, "https://www.youtube.com/", 1, None, true).unwrap();
        let entries = out["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[1]["url"], "https://www.youtube.com/watch?v=xyzxyzxyzxy");
        assert_eq!(entries[1]["title"], "Song");
        assert_eq!(out["next_start"], Value::Null);
        let empty = json!({"_type": "playlist", "entries": []});
        assert!(build(&empty, "https://www.youtube.com/feed/history", 1, None, true).unwrap_err().starts_with("Nothing to grab"));
        assert!(build(&empty, "https://www.youtube.com/feed/history", 101, None, true).is_ok());
        assert_eq!(build(&empty, "https://example.com/list", 1, None, false).unwrap_err(), "This playlist is empty.");
    }
}
