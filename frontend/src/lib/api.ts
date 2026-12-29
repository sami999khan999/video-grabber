// In production the frontend is served by the backend, so the API is on the same origin.
// `next dev` runs on :3000, so it talks to the Django dev server directly.
export const API_BASE =
  process.env.NEXT_PUBLIC_API_BASE ??
  (process.env.NODE_ENV === "development" ? "http://127.0.0.1:8000/api" : "/api");

export interface VideoFormat {
  format_id: string;
  ext: string;
  quality: string;
  /** Extra detail: "4K · 60fps · HDR", "AAC · original", "192 kbps · converted" */
  note: string;
  height: number;
  filesize: number | null;
  type: "video" | "audio";
}

export interface VideoInfo {
  kind: "video";
  title: string;
  duration: number;
  thumbnail: string;
  uploader: string;
  webpage_url: string;
  formats: VideoFormat[];
}

export interface PlaylistEntry {
  id: string;
  url: string;
  title: string;
  duration: number;
  thumbnail: string;
  uploader: string;
}

export interface PlaylistInfo {
  kind: "playlist";
  title: string;
  thumbnail: string;
  uploader: string;
  webpage_url: string;
  entries: PlaylistEntry[];
  /** Id of the video the link was playing, when it was a video inside this playlist */
  current?: string;
  /** Endless lists (history, feeds, Mixes) come 100 at a time: where the next page starts */
  next_start?: number | null;
}

export type SourceInfo = VideoInfo | PlaylistInfo;

export type JobStatus =
  | "queued"
  | "starting"
  | "downloading"
  | "processing"
  | "merging"
  | "paused"
  | "done"
  | "error"
  | "cancelled";

export interface Job {
  id: string;
  url: string;
  format_id: string;
  label: string;
  title: string;
  thumbnail: string;
  group: string | null;
  status: JobStatus;
  stage: string;
  progress: number;
  downloaded_bytes: number;
  total_bytes: number | null;
  speed: number | null;
  eta: number | null;
  stream: string;
  filename: string | null;
  filesize: number | null;
  error: string | null;
  /** E.g. the file came out below the chosen quality */
  notice: string | null;
  /** The one download that goes first; the others slow down while it runs */
  priority: boolean;
  created_at: number;
  finished_at: number | null;
  /** Desktop app only: "direct" for files fetched over several connections */
  mode?: string | null;
  /** Desktop app only: the folder it goes to (video or music) */
  category?: string | null;
  /** Desktop app only: not before this unix time ("Start at…") */
  start_at?: number | null;
  /** Desktop app only: a live stream, recorded until it ends or is stopped */
  live?: boolean;
}

export interface NewJob {
  url: string;
  format_id: string;
  label?: string;
  title?: string;
  thumbnail?: string;
  group?: string;
  /** Desktop app only: wait until this unix time */
  start_at?: number;
}

export interface StationStatus {
  /** 0 means every download starts at once */
  max_parallel: number;
  /** Where the cookies come from: uploaded from the page, a mounted file, or none */
  cookies: "upload" | "file" | null;
  /** For uploaded cookies: synced by the browser extension or uploaded as a file, and when */
  cookies_detail: { origin: "file" | "extension"; updated_at: number; count: number | null } | null;
  /** Total for all downloads in KB/s; 0 means no limit */
  speed_limit_kbps: number;
  /** Set by the desktop app; the Docker server leaves these out */
  app?: "desktop";
  version?: string;
  features?: string[];
  /** Files land in folders on this computer: no browser save needed */
  saves_to_disk?: boolean;
  /** yt-dlp, ffmpeg and deno are there */
  tools_ready?: boolean;
  /** The browser extension has been in touch (older servers leave it out) */
  extension_seen?: boolean;
}

export const isDesktop = (status?: StationStatus | null) => status?.app === "desktop";

export const CATEGORIES = ["video", "music"] as const;
export type Category = (typeof CATEGORIES)[number];

/** The desktop app's settings (the Docker server only has speed_limit_kbps) */
export interface DesktopSettings {
  speed_limit_kbps: number;
  folders: Record<Category, string>;
  schedule: {
    enabled: boolean;
    /** 0 = Monday … 6 = Sunday */
    days: number[];
    start: string;
    stop: string;
    scope: "scheduled" | "queue";
    on_empty: "nothing" | "sleep" | "shutdown";
  };
  catch: { enabled: boolean; extensions: string[]; min_size_mb: number };
  clipboard: boolean;
}

/** A file or folder inside a download folder */
export interface FileEntry {
  name: string;
  dir: boolean;
  size: number;
  /** Unix seconds */
  modified: number;
  children: FileEntry[] | null;
}

export interface DownloadFolder {
  category: Category;
  path: string;
  entries: FileEntry[];
}

/** A file or folder by where it is: "" is the download folder itself */
export interface FilePlace {
  category: Category;
  path: string;
}

export type FileChange =
  | { action: "folder"; at: FilePlace; name: string }
  | { action: "rename"; item: FilePlace; name: string }
  | { action: "move" | "copy"; items: FilePlace[]; to: FilePlace }
  | { action: "trash"; items: FilePlace[] };

export interface ToolsStatus {
  ready: boolean;
  tools: { name: string; path: string | null; source: "managed" | "system" | null; version: string | null }[];
  install: { active: boolean; tool: string | null; downloaded: number; total: number | null; error: string | null };
}

/** Speed limit choices in KB/s (0 = no limit) */
export const SPEED_LIMITS = [0, 256, 512, 1024, 2048, 5120, 10240, 20480, 51200];
export const formatLimit = (kbps: number) =>
  kbps === 0 ? "No limit" : kbps < 1024 ? `${kbps} KB/s` : `${+(kbps / 1024).toFixed(1)} MB/s`;

export const ACTIVE_STATUSES: JobStatus[] = ["queued", "starting", "downloading", "processing", "merging", "paused"];
/** Running or waiting, so it can still be paused (not while the file is being joined) */
export const canPause = (job: Job) => ["queued", "starting", "downloading"].includes(job.status) && !isRecording(job);
/** A live stream being recorded: it can't be paused, only stopped and saved */
export const isRecording = (job: Job) => !!job.live && job.status === "downloading";
export const isActive = (job: Job) => ACTIVE_STATUSES.includes(job.status);

// The priority download on top, then live downloads, mixing, waiting and finished; newest first within each group
const STATUS_RANK: Record<JobStatus, number> = {
  downloading: 0,
  merging: 1,
  processing: 1,
  starting: 2,
  queued: 3,
  paused: 3,
  error: 4,
  done: 5,
  cancelled: 6,
};
export const byPriority = (a: Job, b: Job) =>
  Number(b.priority) - Number(a.priority) || STATUS_RANK[a.status] - STATUS_RANK[b.status] || b.created_at - a.created_at;

// Views return { error: "..." }; the DRF exception handler returns { error: { details: "..." } }
const readError = async (res: Response, fallback: string): Promise<string> => {
  try {
    const data = await res.json();
    if (typeof data.error === "string") return data.error;
    return data.error?.details || fallback;
  } catch {
    return fallback;
  }
};

const request = async <T>(path: string, init: RequestInit, fallback: string): Promise<T> => {
  const res = await fetch(`${API_BASE}${path}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...init.headers },
  });
  if (!res.ok) throw new Error(await readError(res, fallback));
  return res.status === 204 ? (undefined as T) : res.json();
};

export const videoApi = {
  status: () => request<StationStatus>("/status/", { method: "GET" }, "Station offline."),

  setSpeedLimit: (kbps: number) =>
    request<{ speed_limit_kbps: number }>(
      "/settings/",
      { method: "POST", body: JSON.stringify({ speed_limit_kbps: kbps }) },
      "Failed to change the speed limit.",
    ),

  fetchInfo: (url: string, start?: number) =>
    request<SourceInfo>(
      "/info/",
      { method: "POST", body: JSON.stringify({ url: url.trim(), start }) },
      "Failed to fetch video info.",
    ),

  queue: (items: NewJob[]) =>
    request<{ jobs: Job[] }>(
      "/jobs/",
      { method: "POST", body: JSON.stringify({ items }) },
      "Failed to queue the download.",
    ),

  cancel: (id: string) => request<Job>(`/jobs/${id}/cancel/`, { method: "POST" }, "Failed to cancel."),
  retry: (id: string) => request<Job>(`/jobs/${id}/retry/`, { method: "POST" }, "Failed to retry."),
  pause: (id: string) => request<Job>(`/jobs/${id}/pause/`, { method: "POST" }, "Failed to pause."),
  stopRecording: (id: string) => request<Job>(`/jobs/${id}/stop/`, { method: "POST" }, "Failed to stop the recording."),
  resume: (id: string) => request<Job>(`/jobs/${id}/resume/`, { method: "POST" }, "Failed to resume."),
  prioritize: (id: string, on = true) =>
    request<Job>(`/jobs/${id}/priority/`, { method: "POST", body: JSON.stringify({ on }) }, "Failed to change priority."),
  // keepalive: a removal held for Undo still goes through if the page closes meanwhile
  remove: (id: string) => request<void>(`/jobs/${id}/`, { method: "DELETE", keepalive: true }, "Failed to remove."),
  clear: (all = false) =>
    request<{ removed: number }>(
      "/jobs/clear/",
      { method: "POST", body: JSON.stringify({ all }) },
      "Failed to clear.",
    ),

  uploadCookies: async (file: File) => {
    const body = new FormData();
    body.append("file", file);
    // No JSON content type here: the browser sets the multipart boundary itself
    const res = await fetch(`${API_BASE}/cookies/`, { method: "POST", body });
    if (!res.ok) throw new Error(await readError(res, "Failed to upload cookies."));
    return (await res.json()) as { cookies: StationStatus["cookies"]; count: number };
  },
  deleteCookies: () =>
    request<{ cookies: StationStatus["cookies"] }>("/cookies/", { method: "DELETE" }, "Failed to remove cookies."),

  extension: () =>
    request<{ seen: boolean; seen_at: number | null }>("/extension/", { method: "GET" }, "Couldn't check for the extension."),
  /** The website's signed link to get the extension; `open` has the desktop app open it in the browser */
  extensionLink: (open: boolean) =>
    request<{ url: string; opened: boolean }>(
      "/extension/link/",
      { method: "POST", body: JSON.stringify({ open }) },
      "Couldn't get the extension's link.",
    ),

  // --- desktop app only ---
  settings: () => request<DesktopSettings>("/settings/", { method: "GET" }, "Couldn't load the settings."),
  updateSettings: (changes: Partial<Omit<DesktopSettings, "folders">> & { folders?: Partial<Record<Category, string>> }) =>
    request<DesktopSettings>("/settings/", { method: "POST", body: JSON.stringify(changes) }, "Couldn't save the settings."),
  pickFolder: (category: Category) =>
    request<{ path: string | null; settings?: DesktopSettings }>(
      "/pick-folder/",
      { method: "POST", body: JSON.stringify({ category }) },
      "Couldn't open the folder picker.",
    ),
  openFolder: (category: Category) =>
    request<{ ok: boolean }>("/folders/open/", { method: "POST", body: JSON.stringify({ category }) }, "Couldn't open the folder."),
  files: () => request<{ folders: DownloadFolder[] }>("/files/", { method: "GET" }, "Couldn't read the download folders."),
  changeFiles: (change: FileChange) =>
    request<{ ok: boolean; name: string | null }>("/files/change/", { method: "POST", body: JSON.stringify(change) }, "Couldn't change the files."),
  thumbUrl: (category: Category, path: string, modified: number) =>
    `${API_BASE}/files/thumb/?${new URLSearchParams({ category, path, v: String(modified) })}`,
  mediaUrl: (category: Category, path: string) => `${API_BASE}/files/media/?${new URLSearchParams({ category, path })}`,
  openFile: (category: Category, path: string, reveal = false) =>
    request<{ ok: boolean }>("/files/open/", { method: "POST", body: JSON.stringify({ category, path, reveal }) }, "Couldn't open it."),
  /** The app's own window, not a browser that opened its page */
  inAppWindow: () => "__VG_APP" in window,
  fullscreen: (on: boolean) => request<{ ok: boolean }>("/app/fullscreen/", { method: "POST", body: JSON.stringify({ on }) }, "Couldn't change to full screen."),
  openSource: (id: string) => request<{ ok: boolean }>(`/jobs/${id}/source/`, { method: "POST" }, "Couldn't open the page."),
  reveal: (id: string) => request<{ ok: boolean }>(`/jobs/${id}/reveal/`, { method: "POST" }, "Couldn't show the file."),
  tools: () => request<ToolsStatus>("/tools/", { method: "GET" }, "Couldn't check the tools."),
  installTools: () => request<ToolsStatus>("/tools/install/", { method: "POST", body: "{}" }, "Couldn't start the download."),
  updateYtdlp: () =>
    request<{ ok: boolean; message: string; tools: ToolsStatus }>("/tools/update/", { method: "POST", body: "{}" }, "Couldn't update yt-dlp."),

  fileUrl: (id: string) => `${API_BASE}/jobs/${id}/file/`,
  streamUrl: () => `${API_BASE}/jobs/stream/`,
};

// Hands the finished file to the browser's own download manager (nothing is held in memory)
export const saveJobFile = (job: Job) => {
  const a = document.createElement("a");
  a.href = videoApi.fileUrl(job.id);
  a.download = job.filename || "";
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
};

export const formatBytes = (bytes: number | null | undefined) => {
  if (!bytes) return "--";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 100 || unit === 0 ? 0 : 1)} ${units[unit]}`;
};

export const formatDuration = (seconds: number | null | undefined) => {
  if (!seconds && seconds !== 0) return "--:--";
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h ? m.toString().padStart(2, "0") : m.toString();
  return `${h ? `${h}:` : ""}${mm}:${s.toString().padStart(2, "0")}`;
};

/** How long ago a unix time (seconds) was, e.g. "5 min ago" */
export const ago = (seconds: number) => {
  const minutes = Math.round((Date.now() / 1000 - seconds) / 60);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
};
