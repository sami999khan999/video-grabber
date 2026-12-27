"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Expand, ExternalLink, Film, Loader2, Music2, Pause, Play, Repeat, Repeat1, Search, Shrink, Shuffle, SkipBack, SkipForward, Volume2, VolumeX } from "lucide-react";
import { DownloadFolder, FileEntry, FilePlace, formatBytes, formatDuration, videoApi } from "@/lib/api";

// --- what can be played -----------------------------------------------------------------

const AUDIO = ["mp3", "m4a", "aac", "flac", "wav", "ogg", "opus", "wma", "aiff", "alac"];
// The same as the engine's VIDEO_EXTENSIONS
const VIDEO = ["mp4", "mkv", "webm", "avi", "mov", "m4v", "flv", "wmv", "mpg", "mpeg", "ts", "m2ts", "3gp", "ogv", "mts", "vob", "f4v", "asf", "rm", "rmvb", "divx", "mxf"];

export interface Track extends FilePlace {
  key: string;
  title: string;
  /** The folder it's in, below Video or Music */
  folder: string;
  music: boolean;
  size: number;
  modified: number;
}

export const trackKey = (place: FilePlace) => `${place.category}:${place.path}`;
export const isPlayable = (name: string) => {
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return AUDIO.includes(ext) || VIDEO.includes(ext);
};

/** Everything playable in the download folders, in the order it plays: by folder, then by name */
export function tracksOf(folders: DownloadFolder[]): Track[] {
  const walk = (entries: FileEntry[], category: Track["category"], folder: string): Track[] => {
    const sorted = [...entries].sort((a, b) => Number(a.dir) - Number(b.dir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    return sorted.flatMap((entry) => {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.dir) return walk(entry.children ?? [], category, path);
      if (!isPlayable(entry.name)) return [];
      const dot = entry.name.lastIndexOf(".");
      const music = AUDIO.includes(entry.name.slice(dot + 1).toLowerCase());
      return [{ key: trackKey({ category, path }), category, path, title: entry.name.slice(0, dot), folder, music, size: entry.size, modified: entry.modified }];
    });
  };
  return folders.flatMap((f) => walk(f.entries, f.category, ""));
}

// --- remembered between visits ------------------------------------------------------------

const STORE = "video-grabber:player";
interface Remembered {
  volume?: number;
  /** Seconds into long videos that weren't finished, newest last */
  at?: Record<string, number>;
}
const recall = (): Remembered => {
  try {
    return JSON.parse(localStorage.getItem(STORE) ?? "{}") ?? {};
  } catch {
    return {};
  }
};
const remember = (change: Remembered) => {
  try {
    localStorage.setItem(STORE, JSON.stringify({ ...recall(), ...change }));
  } catch {
    // storage blocked: nothing to remember it in
  }
};
/** Where a video was left; `seconds` of 0 forgets it */
const keepPlace = (key: string, seconds: number) => {
  const others = Object.entries(recall().at ?? {}).filter(([k]) => k !== key);
  remember({ at: Object.fromEntries(seconds ? [...others.slice(-99), [key, Math.floor(seconds)]] : others) });
};

// --- the set ------------------------------------------------------------------------------

type Mode = "off" | "all" | "one";
const SPEEDS = [1, 1.25, 1.5, 2, 0.5, 0.75];

interface PlayerProps {
  track: Track | undefined;
  /** Goes up with every pick, so picking what's on already plays it too */
  picks: number;
  /** What plays before and after it */
  list: Track[];
  onTrack: (track: Track) => void;
  onPlaying: (playing: boolean) => void;
  /** Another view is open: music goes on, videos wait */
  hidden: boolean;
  onError: (message: string | null) => void;
}

/** A big TV with a control desk: videos on the screen, music on the turntable. */
export function Player({ track, picks, list, onTrack, onPlaying, hidden, onError }: PlayerProps) {
  const media = useRef<HTMLVideoElement>(null);
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [mode, setMode] = useState<Mode>("off");
  const [shuffle, setShuffle] = useState(false);
  const [full, setFull] = useState(false);
  const [idle, setIdle] = useState(false);
  const idleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const played = useRef<string[]>([]);
  const keptAt = useRef(-1);

  const key = track?.key;
  const src = track && videoApi.mediaUrl(track.category, track.path);
  const broken = !!key && failed === key;

  useEffect(() => {
    const el = media.current;
    if (el) el.volume = recall().volume ?? 1;
  }, []);

  useEffect(() => onPlaying(playing), [playing, onPlaying]);

  // WebKitGTK says "waiting" after any seek made while it is still reading the file in, and never takes
  // it back (readyState stays at HAVE_CURRENT_DATA) although the film plays on. So waiting is only
  // believed while the clock stands still: once it moves, the film is playing, whatever WebKit says
  const waitedAt = useRef(-1);

  const toggle = () => {
    const el = media.current;
    if (!el) return;
    if (!track) {
      if (list.length) onTrack(list[0]);
    } else if (el.paused) el.play().catch(() => undefined);
    else el.pause();
  };
  const seek = (to: number) => {
    const el = media.current;
    if (!el || !Number.isFinite(el.duration)) return;
    el.currentTime = Math.max(0, Math.min(to, el.duration));
    setTime(el.currentTime);
  };
  const restart = () => {
    seek(0);
    media.current?.play().catch(() => undefined);
  };

  const at = list.findIndex((t) => t.key === key);
  const go = (to: Track) => {
    if (to.key === key) return restart();
    if (key) played.current = [...played.current.slice(-200), key];
    onTrack(to);
  };
  const next = (ended = false) => {
    if (ended && mode === "one") return restart();
    const others = list.filter((t) => t.key !== key);
    if (shuffle && others.length) {
      const fresh = others.filter((t) => !played.current.includes(t.key));
      if (!fresh.length && ended && mode !== "all") return;
      if (!fresh.length) played.current = [];
      const pool = fresh.length ? fresh : others;
      return go(pool[Math.floor(Math.random() * pool.length)]);
    }
    const following = list[at + 1] ?? (mode === "all" || !ended ? list[0] : undefined);
    if (following) go(following);
  };
  const previous = () => {
    if ((media.current?.currentTime ?? 0) > 4) return seek(0);
    const back = shuffle ? list.find((t) => t.key === played.current.at(-1)) : list[at - 1];
    if (!back) return seek(0);
    played.current = played.current.slice(0, -1);
    onTrack(back);
  };

  const changeVolume = (to: number) => {
    const el = media.current;
    if (!el) return;
    el.volume = Math.max(0, Math.min(1, to));
    el.muted = false;
    remember({ volume: el.volume });
  };
  const toggleMute = () => {
    if (media.current) media.current.muted = !media.current.muted;
  };
  const toggleFull = () => {
    const on = !full;
    if (videoApi.inAppWindow()) {
      // Never requestFullscreen() here: it takes WebKitGTK down, and the app with it
      setFull(on);
      stay();
      videoApi.fullscreen(on).catch((err: Error) => onError(err.message));
    } else if (on) document.documentElement.requestFullscreen().catch(() => undefined);
    else document.exitFullscreen().catch(() => undefined);
  };

  const stay = () => {
    setIdle(false);
    clearTimeout(idleTimer.current);
    idleTimer.current = setTimeout(() => setIdle(true), 2500);
  };
  useEffect(() => {
    const change = () => {
      setFull(!!document.fullscreenElement);
      stay();
    };
    document.addEventListener("fullscreenchange", change);
    return () => {
      document.removeEventListener("fullscreenchange", change);
      clearTimeout(idleTimer.current);
    };
  }, []);

  // Music plays on behind the other views, a video nobody sees doesn't
  const music = !!track?.music;
  useEffect(() => {
    if (hidden && !music) media.current?.pause();
  }, [hidden, music]);

  useEffect(() => {
    if (picks) media.current?.play().catch(() => undefined);
  }, [picks]);

  const keys = (e: KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (hidden || e.ctrlKey || e.metaKey || e.altKey || target.closest("input:not([type=range]), textarea, [role=menu]")) return;
    const el = media.current;
    if (!el) return;
    const range = target.matches("input[type=range]");
    const actions: Record<string, () => void> = {
      ...(full && { escape: toggleFull }),
      " ": toggle,
      k: toggle,
      f: toggleFull,
      m: toggleMute,
      n: () => next(),
      p: previous,
      arrowleft: () => seek(el.currentTime - 5),
      arrowright: () => seek(el.currentTime + 5),
      arrowup: () => changeVolume(el.volume + 0.05),
      arrowdown: () => changeVolume(el.volume - 0.05),
    };
    const pressed = e.key.toLowerCase();
    // Buttons and sliders keep the keys that work them (the open tab has nothing more to do)
    if (!actions[pressed] || (pressed === " " && target.closest("button:not([aria-selected=true])")) || (range && pressed.startsWith("arrow"))) return;
    e.preventDefault();
    actions[pressed]();
    stay();
  };
  const latest = useRef({ keys, next, previous });
  useEffect(() => {
    latest.current = { keys, next, previous };
  });
  useEffect(() => {
    const press = (e: KeyboardEvent) => latest.current.keys(e);
    document.addEventListener("keydown", press);
    return () => document.removeEventListener("keydown", press);
  }, []);

  // A clicked button would keep the focus, and the space bar would press it again
  useEffect(() => {
    if (hidden) return;
    const press = (e: MouseEvent) => {
      if (!(e.target as HTMLElement).closest("button")) return;
      e.preventDefault();
      (document.activeElement as HTMLElement | null)?.blur();
    };
    document.addEventListener("mousedown", press);
    return () => document.removeEventListener("mousedown", press);
  }, [hidden]);

  // The keyboard's own media keys
  const title = track?.title;
  useEffect(() => {
    if (!title || !("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title });
    navigator.mediaSession.setActionHandler("nexttrack", () => latest.current.next());
    navigator.mediaSession.setActionHandler("previoustrack", () => latest.current.previous());
  }, [title]);

  const art = track && videoApi.thumbUrl(track.category, track.path, track.modified);
  const spinning = playing && !waiting;

  return (
    <div
      className={`pp-player ${full ? "is-full" : ""} ${spinning ? "pp-live" : ""} ${full && idle && playing ? "is-idle" : ""}`}
      hidden={hidden}
      onPointerMove={full ? stay : undefined}
      aria-label="Player"
      role="region"
    >
      <div className="pp-player-stage">
        <div className="pp-player-set">
          <div className="pp-tv">
            <div className="pp-tv-screen" onClick={track && !broken ? toggle : undefined} onDoubleClick={track && !music ? toggleFull : undefined}>
              <video
                ref={media}
                src={src}
                autoPlay
                playsInline
                className={music || !track || broken ? "is-off" : ""}
                onPlay={() => setPlaying(true)}
                onPause={(e) => {
                  setPlaying(false);
                  setTime(e.currentTarget.currentTime);
                }}
                onWaiting={(e) => {
                  waitedAt.current = e.currentTarget.currentTime;
                  setWaiting(true);
                }}
                onSeeked={(e) => {
                  if (waitedAt.current >= 0) waitedAt.current = e.currentTarget.currentTime;
                }}
                onPlaying={() => {
                  waitedAt.current = -1;
                  setWaiting(false);
                  setFailed(null);
                }}
                onLoadStart={() => {
                  setTime(0);
                  setLength(0);
                  waitedAt.current = 0;
                  setWaiting(true);
                }}
                onLoadedMetadata={(e) => {
                  const el = e.currentTarget;
                  setLength(el.duration);
                  const left = !music && key ? recall().at?.[key] : 0;
                  if (left && left < el.duration - 15) el.currentTime = left;
                }}
                onCanPlay={() => {
                  waitedAt.current = -1;
                  setWaiting(false);
                }}
                onDurationChange={(e) => setLength(e.currentTarget.duration)}
                onTimeUpdate={(e) => {
                  const el = e.currentTarget;
                  if (waitedAt.current >= 0 && !el.paused && !el.seeking && el.currentTime !== waitedAt.current) {
                    waitedAt.current = -1;
                    setWaiting(false);
                  }
                  // Every few seconds is often enough for where a long video was left
                  const five = Math.floor(el.currentTime / 5);
                  if (!music && key && el.duration > 300 && five !== keptAt.current) {
                    keptAt.current = five;
                    keepPlace(key, el.currentTime);
                  }
                  // Drawing the clock costs the film a frame in WebKitGTK: once a second, and only where it's seen
                  if (hidden || (full && idle)) return;
                  setTime((shown) => (Math.floor(shown) === Math.floor(el.currentTime) ? shown : el.currentTime));
                }}
                onVolumeChange={(e) => {
                  setVolume(e.currentTarget.volume);
                  setMuted(e.currentTarget.muted);
                }}
                onEnded={() => {
                  if (key && !music) keepPlace(key, 0);
                  next(true);
                }}
                onError={() => {
                  setPlaying(false);
                  setWaiting(false);
                  if (key) setFailed(key);
                }}
              />
              {!track ? (
                <>
                  <div className="pp-screen-fill pp-static" />
                  <div className="pp-screen-fill flex flex-col items-center justify-center gap-[6%]">
                    <span className="pp-sticker !text-[clamp(13px,10cqh,30px)]">{list.length ? "Press play" : "Nothing to play"}</span>
                    <span className="pp-sticker is-blue !rotate-3 !text-[clamp(10px,5cqh,15px)]">{list.length ? "Or pick something" : "Grab a video first"}</span>
                  </div>
                </>
              ) : broken ? (
                <>
                  <div className="pp-screen-fill pp-bars" />
                  <div className="pp-screen-fill flex flex-col items-center justify-center gap-[7%] px-4">
                    <span className="pp-sticker is-red !text-[clamp(11px,7cqh,20px)]">Can&apos;t play this here</span>
                    <button
                      className="pp-btn is-small is-yellow"
                      onClick={(e) => {
                        e.stopPropagation();
                        videoApi.openFile(track.category, track.path).then(() => onError(null), (err: Error) => onError(err.message));
                      }}
                    >
                      <ExternalLink size={14} strokeWidth={2.75} /> Open in your own player
                    </button>
                  </div>
                </>
              ) : (
                music && (
                  <div className="pp-deck">
                    {art && <div className="pp-deck-glow" style={{ backgroundImage: `url("${art}")` }} />}
                    <div className="pp-record">
                      <div className="pp-record-label" style={art ? { backgroundImage: `url("${art}")` } : undefined} />
                    </div>
                    <div className={`pp-needle ${spinning ? "is-down" : ""}`} />
                  </div>
                )
              )}
              {waiting && track && !broken && <Loader2 className="absolute left-1/2 top-1/2 z-10 -ml-5 -mt-5 size-10 animate-spin text-[var(--yellow)]" strokeWidth={3} />}
            </div>
            <div className="pp-tv-foot">
              <span className={`pp-tv-led ${playing ? "is-on" : ""}`} />
              <span className="flex h-full items-center gap-2">
                <span className="pp-tv-knob" />
                <span className="pp-tv-knob" />
              </span>
            </div>
          </div>
        </div>
      </div>

      <div className="pp-console">
        <div className="flex items-baseline gap-3">
          <p className="min-w-0 flex-1 truncate text-[15px] font-black" title={title}>{title ?? "Nothing on yet"}</p>
          <p className="shrink-0 text-[12px] font-bold tabular-nums text-[var(--muted)]">
            {formatDuration(time)} / {Number.isFinite(length) && length ? formatDuration(length) : "0:00"}
          </p>
        </div>
        <Slider label="Position" value={time} max={Number.isFinite(length) ? length : 0} step={0.1} text={formatDuration(time)} onChange={seek} />
        <div className="pp-console-keys">
          <div className="flex items-center gap-2">
            <button className="pp-btn is-icon" aria-pressed={shuffle} onClick={() => setShuffle(!shuffle)} title="Shuffle" aria-label="Shuffle">
              <Shuffle size={15} strokeWidth={2.75} />
            </button>
            <button
              className="pp-btn is-icon"
              aria-pressed={mode !== "off"}
              onClick={() => setMode(mode === "off" ? "all" : mode === "all" ? "one" : "off")}
              title={mode === "off" ? "Repeat" : mode === "all" ? "Repeating everything" : "Repeating this one"}
              aria-label={mode === "off" ? "Repeat" : mode === "all" ? "Repeating everything" : "Repeating this one"}
            >
              {mode === "one" ? <Repeat1 size={15} strokeWidth={2.75} /> : <Repeat size={15} strokeWidth={2.75} />}
            </button>
          </div>
          <div className="flex items-center gap-2">
            <button className="pp-btn is-icon" onClick={previous} disabled={!track} title="Previous (P)" aria-label="Previous">
              <SkipBack size={16} strokeWidth={2.75} className="fill-current" />
            </button>
            <button className="pp-btn is-yellow !size-12 !p-0" onClick={toggle} disabled={(!track && !list.length) || broken} title={playing ? "Pause (Space)" : "Play (Space)"} aria-label={playing ? "Pause" : "Play"}>
              {playing ? <Pause size={21} className="fill-current" /> : <Play size={21} className="ml-0.5 fill-current" />}
            </button>
            <button className="pp-btn is-icon" onClick={() => next()} disabled={!list.length} title="Next (N)" aria-label="Next">
              <SkipForward size={16} strokeWidth={2.75} className="fill-current" />
            </button>
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              className="pp-btn is-icon !text-[11px] tabular-nums"
              aria-pressed={speed !== 1}
              onClick={() => {
                const to = SPEEDS[(SPEEDS.indexOf(speed) + 1) % SPEEDS.length];
                setSpeed(to);
                // The default is what the next one starts with
                if (media.current) media.current.defaultPlaybackRate = media.current.playbackRate = to;
              }}
              title="Speed"
              aria-label={`Speed: ${speed} times`}
            >
              {speed}x
            </button>
            <button className="pp-btn is-icon" onClick={toggleMute} title={muted ? "Sound on (M)" : "Mute (M)"} aria-label={muted ? "Sound on" : "Mute"}>
              {muted || !volume ? <VolumeX size={16} strokeWidth={2.75} /> : <Volume2 size={16} strokeWidth={2.75} />}
            </button>
            <div className="pp-console-volume">
              <Slider label="Volume" value={muted ? 0 : volume} max={1} step={0.01} text={`${Math.round((muted ? 0 : volume) * 100)}%`} onChange={changeVolume} />
            </div>
            <button className="pp-btn is-icon" onClick={toggleFull} title="Full screen (F)" aria-label={full ? "Leave full screen" : "Full screen"}>
              {full ? <Shrink size={15} strokeWidth={2.75} /> : <Expand size={15} strokeWidth={2.75} />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

function Slider({ label, value, max, step, text, onChange }: { label: string; value: number; max: number; step: number; text: string; onChange: (value: number) => void }) {
  return (
    <input
      type="range"
      className="pp-slider"
      aria-label={label}
      aria-valuetext={text}
      min={0}
      max={max || 1}
      step={step}
      value={max ? value : 0}
      disabled={!max}
      style={{ ["--at" as string]: max ? value / max : 0 }}
      onChange={(e) => onChange(Number(e.target.value))}
    />
  );
}

// --- the list -----------------------------------------------------------------------------

export type Shelf = "all" | "video" | "music";
const SHELVES: { id: Shelf; label: string }[] = [
  { id: "all", label: "All" },
  { id: "video", label: "Videos" },
  { id: "music", label: "Music" },
];
export const onShelf = (tracks: Track[], shelf: Shelf) => (shelf === "all" ? tracks : tracks.filter((t) => t.music === (shelf === "music")));

interface PlaylistPanelProps {
  tracks: Track[] | undefined;
  error?: string;
  shelf: Shelf;
  onShelf: (shelf: Shelf) => void;
  current: string | null;
  playing: boolean;
  onPick: (track: Track) => void;
}

export function PlaylistPanel({ tracks, error, shelf, onShelf: changeShelf, current, playing, onPick }: PlaylistPanelProps) {
  const [search, setSearch] = useState("");
  const shown = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return onShelf(tracks ?? [], shelf).filter((t) => words.every((w) => t.path.toLowerCase().includes(w)));
  }, [tracks, shelf, search]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div>
        <span className="pp-sticker is-blue">Player</span>
        <h2 className="pp-gold mt-3 text-3xl sm:text-4xl">Now showing</h2>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-0.5 rounded-full bg-black/40 p-0.5" role="group" aria-label="Show">
          {SHELVES.map((s) => (
            <button
              key={s.id}
              aria-pressed={shelf === s.id}
              onClick={() => changeShelf(s.id)}
              className="cursor-pointer rounded-full px-3 py-1.5 text-[12px] font-bold text-[var(--muted)] hover:text-[var(--paper)] focus-visible:outline-2 focus-visible:outline-[var(--yellow)] aria-pressed:bg-white/15 aria-pressed:text-[var(--paper)]"
            >
              {s.label}
            </button>
          ))}
        </div>
        <label className="relative min-w-[130px] flex-1">
          <span className="sr-only">Search your files</span>
          <Search size={14} strokeWidth={2.75} className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-[var(--yellow)]" />
          <input className="pp-input !h-9 !pl-9 !text-[13px]" placeholder="Search" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
      </div>
      {error ? (
        <p className="text-[13px] font-semibold text-[#ffc2c2]">{error}</p>
      ) : !tracks ? (
        <Loader2 size={18} className="animate-spin text-[var(--muted)]" />
      ) : !shown.length ? (
        <p className="text-[13px] font-semibold text-[var(--muted)]">{search ? "Nothing by that name." : "Videos and music you grab show up here."}</p>
      ) : (
        <ul className="pp-scroll -mx-2 min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2">
          {shown.map((t) => (
            <li key={t.key}>
              <PlaylistRow track={t} on={t.key === current} playing={playing} onPick={() => onPick(t)} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PlaylistRow({ track, on, playing, onPick }: { track: Track; on: boolean; playing: boolean; onPick: () => void }) {
  const [failed, setFailed] = useState(false);
  return (
    <button
      onClick={onPick}
      aria-current={on || undefined}
      className="group/row flex w-full cursor-pointer items-center gap-3 rounded-[14px] p-1.5 text-left hover:bg-white/[0.07] focus-visible:outline-2 focus-visible:outline-[var(--yellow)] aria-[current]:bg-[var(--yellow)]/15"
    >
      <span className={`pp-file-art ${track.music ? "is-square is-music" : "is-video"}`}>
        {track.music ? <Music2 size={22} strokeWidth={2.75} /> : <Film size={22} strokeWidth={2.5} />}
        {!failed && (
          // eslint-disable-next-line @next/next/no-img-element -- served by the app itself
          <img src={videoApi.thumbUrl(track.category, track.path, track.modified)} alt="" loading="lazy" onError={() => setFailed(true)} />
        )}
        <span className={`absolute inset-0 grid place-items-center bg-black/50 transition-opacity ${on ? "" : "opacity-0 group-hover/row:opacity-100"}`}>
          {on ? <Bars playing={playing && track.music} /> : <Play size={22} className="fill-[var(--yellow)] text-[var(--yellow)]" />}
        </span>
      </span>
      <span className="min-w-0">
        <span className="line-clamp-2 text-[14px] font-bold leading-snug [overflow-wrap:anywhere]">{track.title}</span>
        <span className="mt-0.5 block truncate text-[12px] font-semibold tabular-nums text-[var(--muted)]">{[track.folder, formatBytes(track.size)].filter(Boolean).join(" · ")}</span>
      </span>
    </button>
  );
}

/** The little dancing bars of what's on */
export function Bars({ playing }: { playing: boolean }) {
  return (
    <span className={`pp-eq ${playing ? "is-on" : ""}`} aria-hidden>
      <i />
      <i />
      <i />
    </span>
  );
}
