"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { BottomBar } from "@/components/wall/BottomBar";
import { CookiesPanel } from "@/components/wall/CookiesPanel";
import { FilesPanel } from "@/components/wall/FilesPanel";
import { JobsPanel } from "@/components/wall/JobsPanel";
import { onShelf, Player, PlaylistPanel, Shelf, trackKey, tracksOf } from "@/components/wall/Player";
import { SideRail, View } from "@/components/wall/SideRail";
import { TopBar } from "@/components/wall/TopBar";
import { SettingsPanel } from "@/components/wall/SettingsPanel";
import { ToolsSetup } from "@/components/wall/ToolsSetup";
import { ExtensionPrompt } from "@/components/wall/ExtensionPrompt";
import { PRESETS, TunePanel } from "@/components/wall/TunePanel";
import { TvWall } from "@/components/wall/TvWall";
import { nextTime } from "@/components/wall/StartAtMenu";
import { useJobs } from "@/hooks/use-jobs";
import { isActive, isDesktop, Job, NewJob, SourceInfo, StationStatus, videoApi } from "@/lib/api";
import { useGlassScrollAll } from "@/lib/glass-scroll";

const AUTO_SAVE_KEY = "video-grabber:auto-save";
const AUTO_SAVE_EVENT = "video-grabber:auto-save";

/** Auto-save preference, remembered per browser (on by default, and when storage is blocked). */
function useAutoSave(): [boolean, (value: boolean) => void] {
  const value = useSyncExternalStore(
    (onChange) => {
      window.addEventListener(AUTO_SAVE_EVENT, onChange);
      window.addEventListener("storage", onChange);
      return () => {
        window.removeEventListener(AUTO_SAVE_EVENT, onChange);
        window.removeEventListener("storage", onChange);
      };
    },
    () => {
      try {
        return localStorage.getItem(AUTO_SAVE_KEY) !== "0";
      } catch {
        return true;
      }
    },
    () => true,
  );

  const set = (next: boolean) => {
    try {
      localStorage.setItem(AUTO_SAVE_KEY, next ? "1" : "0");
    } catch {
      // storage blocked: nothing to remember it in
    }
    window.dispatchEvent(new Event(AUTO_SAVE_EVENT));
  };

  return [value, set];
}

const isBotBlock = (message?: string | null) => !!message && /cookies/i.test(message) && /bot|sign/i.test(message);

export default function Home() {
  const queryClient = useQueryClient();
  useGlassScrollAll(".pp-scroll");
  const [view, setView] = useState<View>("tune");
  const [url, setUrl] = useState("");
  const [source, setSource] = useState<SourceInfo | null>(null);
  const [selectedFormats, setSelectedFormats] = useState<Set<string>>(new Set());
  const [selectedEntries, setSelectedEntries] = useState<Set<string>>(new Set());
  const [preset, setPreset] = useState("best");
  const [actionError, setActionError] = useState<string | null>(null);
  const [autoSave, changeAutoSave] = useAutoSave();
  const [startAt, setStartAt] = useState("");
  const { data: status } = useQuery({ queryKey: ["status"], queryFn: videoApi.status });
  // The desktop app saves files into folders itself; the browser doesn't need to
  const desktop = isDesktop(status);

  const { jobs: serverJobs, speed: serverSpeed, connected, track } = useJobs(autoSave && !!status && !desktop);
  // Jobs being removed disappear right away, without waiting for the server to confirm
  const [removing, setRemoving] = useState<Set<string>>(new Set());
  // Newest first
  const jobs = useMemo(
    () => serverJobs.filter((j) => !removing.has(j.id)).sort((a, b) => b.created_at - a.created_at),
    [serverJobs, removing],
  );

  // The desktop app's player. What's on stays on while the list changes around it.
  const [playKey, setPlayKey] = useState<string | null>(null);
  const [picks, setPicks] = useState(0);
  const [playing, setPlaying] = useState(false);
  const pick = (key: string) => {
    setPlayKey(key);
    setPicks((n) => n + 1);
  };
  const [shelf, setShelf] = useState<Shelf>("all");
  const saved = jobs.filter((j) => j.status === "done").length;
  const library = useQuery({
    queryKey: ["files", saved],
    queryFn: videoApi.files,
    enabled: desktop && (view === "play" || !!playKey),
    placeholderData: (previous) => previous,
  });
  const tracks = useMemo(() => library.data && tracksOf(library.data.folders), [library.data]);
  const nowOn = tracks?.find((t) => t.key === playKey);
  const changePlaying = useCallback((on: boolean) => setPlaying(on), []);

  const tune = useMutation({
    mutationFn: (link: string) => videoApi.fetchInfo(link),
    // What went wrong shows with the link it's about
    onError: () => setView("tune"),
    onSuccess: (info, link) => {
      setUrl((current) => current || link);
      setSource(info);
      setView("tune");
      setActionError(null);
      if (info.kind === "video") {
        setSelectedFormats(new Set(info.formats.length ? [info.formats[0].format_id] : []));
      } else {
        setSelectedEntries(new Set(info.entries.map((e) => e.id)));
      }
    },
  });

  // The next page of an endless list (history, feeds, Mixes), added below and selected like the rest
  const loadMore = useMutation({
    mutationFn: async () => {
      if (source?.kind !== "playlist" || !source.next_start) throw new Error("Nothing more to load.");
      return { list: source, more: await videoApi.fetchInfo(source.webpage_url, source.next_start) };
    },
    onSuccess: ({ list, more }) => {
      if (more.kind !== "playlist") return;
      const known = new Set(list.entries.map((e) => e.id));
      const added = more.entries.filter((e) => !known.has(e.id));
      // Tuned to something else meanwhile: leave the new source alone
      setSource((current) => (current === list ? { ...list, entries: [...list.entries, ...added], next_start: more.next_start } : current));
      setSelectedEntries((s) => new Set([...s, ...added.map((e) => e.id)]));
      setActionError(null);
    },
    onError: (err: Error) => setActionError(err.message),
  });

  // /?url=... (from the browser extension) opens straight on that link
  const { mutate: tuneLink } = tune;
  useEffect(() => {
    const link = new URLSearchParams(window.location.search).get("url");
    if (!link) return;
    window.history.replaceState(null, "", window.location.pathname);
    tuneLink(link);
  }, [tuneLink]);

  // Paste (Ctrl+V outside a text box) or drop a link anywhere to tune it in
  useEffect(() => {
    const linkIn = (text?: string | null) => text?.split(/\s+/).find((w) => /^https?:\/\/\S+$/i.test(w));
    const typing = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
    const take = (link: string) => {
      setUrl(link);
      tuneLink(link);
    };
    const paste = (e: ClipboardEvent) => {
      if (e.defaultPrevented || typing(e.target)) return;
      const link = linkIn(e.clipboardData?.getData("text"));
      if (!link) return;
      e.preventDefault();
      take(link);
    };
    const dragover = (e: DragEvent) => {
      if (e.dataTransfer?.types.some((t) => t === "text/uri-list" || t === "text/plain")) e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      if (e.defaultPrevented) return;
      const link = linkIn(e.dataTransfer?.getData("text/uri-list")) || linkIn(e.dataTransfer?.getData("text/plain"));
      if (!link) return;
      e.preventDefault();
      take(link);
    };
    document.addEventListener("paste", paste);
    document.addEventListener("dragover", dragover);
    document.addEventListener("drop", drop);
    return () => {
      document.removeEventListener("paste", paste);
      document.removeEventListener("dragover", dragover);
      document.removeEventListener("drop", drop);
    };
  }, [tuneLink]);


  const queue = useMutation({
    mutationFn: (items: NewJob[]) => videoApi.queue(desktop && startAt ? items.map((i) => ({ ...i, start_at: nextTime(startAt).getTime() / 1000 })) : items),
    onSuccess: ({ jobs: created }) => {
      track(created.map((j) => j.id));
      setActionError(null);
    },
    onError: (err: Error) => setActionError(err.message),
  });

  const run = (action: Promise<Job | void | { removed: number }>, trackResult = false) => {
    action
      .then((result) => {
        if (trackResult && result && "id" in result) track([result.id]);
        setActionError(null);
      })
      .catch((err: Error) => setActionError(err.message));
  };

  // A removal waits a few seconds so it can be taken back; the jobs are hidden meanwhile
  const [undo, setUndo] = useState<{ ids: string[]; text: string } | null>(null);
  const pendingRemoval = useRef<{ ids: string[]; timer: ReturnType<typeof setTimeout>; commit: () => void } | null>(null);

  const remove = (picked: Job[], text: string) => {
    if (!picked.length) return;
    // One removal waits at a time: an earlier one goes through now
    pendingRemoval.current?.commit();
    const ids = picked.map((j) => j.id);
    setRemoving((s) => new Set([...s, ...ids]));
    const commit = () => {
      if (pendingRemoval.current?.ids !== ids) return;
      clearTimeout(pendingRemoval.current.timer);
      pendingRemoval.current = null;
      setUndo((u) => (u?.ids === ids ? null : u));
      Promise.all(ids.map((id) => videoApi.remove(id).catch((err: Error) => (/not found/i.test(err.message) ? undefined : Promise.reject(err)))))
        .then(() => setActionError(null))
        .catch((err: Error) => {
          setRemoving((s) => new Set([...s].filter((id) => !ids.includes(id))));
          setActionError(err.message);
        });
    };
    pendingRemoval.current = { ids, timer: setTimeout(commit, 5000), commit };
    setUndo({ ids, text });
  };

  const undoRemove = () => {
    const pending = pendingRemoval.current;
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingRemoval.current = null;
    setRemoving((s) => new Set([...s].filter((id) => !pending.ids.includes(id))));
    setUndo(null);
  };

  // Closing the page doesn't take a removal back
  useEffect(() => {
    const flush = () => pendingRemoval.current?.commit();
    window.addEventListener("pagehide", flush);
    return () => window.removeEventListener("pagehide", flush);
  }, []);

  const toggle = (set: (fn: (s: Set<string>) => Set<string>) => void) => (id: string) =>
    set((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // What the big yellow button would queue right now
  const grab = useMemo((): { items: NewJob[]; label: string } => {
    if (source?.kind === "video") {
      const items = source.formats
        .filter((f) => selectedFormats.has(f.format_id))
        .map((f) => ({
          url: source.webpage_url,
          format_id: f.format_id,
          label: f.format_id === "best" ? "best" : `${f.quality} ${f.ext}`,
          title: source.title,
          thumbnail: source.thumbnail,
        }));
      return { items, label: "Grab" };
    }
    if (source?.kind === "playlist") {
      const label = PRESETS.find((p) => p.id === preset)?.label ?? preset;
      const items = source.entries
        .filter((e) => selectedEntries.has(e.id))
        .map((e) => ({ url: e.url, format_id: preset, label, title: e.title, thumbnail: e.thumbnail, group: source.title }));
      return { items, label: `Grab ${label}` };
    }
    return { items: [], label: "Grab" };
  }, [source, selectedFormats, selectedEntries, preset]);

  const active = jobs.filter(isActive);
  const live = active.length > 0;
  const changeSpeedLimit = (kbps: number) =>
    videoApi
      .setSpeedLimit(kbps)
      .then(({ speed_limit_kbps }) => {
        queryClient.setQueryData<StationStatus>(["status"], (s) => s && { ...s, speed_limit_kbps });
        setActionError(null);
      })
      .catch((err: Error) => setActionError(err.message));

  // The last update can come while nothing downloads any more
  const speed = jobs.some((j) => j.status === "downloading") ? serverSpeed : 0;
  const failed = jobs.filter((j) => j.status === "error").length;
  const tuneError = view === "tune" ? tune.error?.message : undefined;

  const reset = () => {
    setSource(null);
    setUrl("");
    setView("tune");
    tune.reset();
  };

  return (
    <div className="pp-app">
      <div className="pp-stage" />
      <div className="pp-watermark" aria-hidden>ON AIR</div>

      <TopBar
        connected={connected}
        receiving={jobs.filter((j) => j.status === "downloading").length}
        saved={saved}
        speed={speed}
        speedLimit={status?.speed_limit_kbps}
        onSpeedLimit={changeSpeedLimit}
        cookies={status?.cookies}
        onHome={reset}
        onAuth={() => setView("auth")}
      />

      <main className="pp-main">
        <SideRail view={view} onView={setView} counts={{ queue: active.length + failed, saved }} desktop={desktop} playing={playing} music={nowOn?.music} />

        <section className="pp-show" aria-label={view === "play" ? "Player" : "TV wall"}>
          {view !== "play" && (
            <TvWall
              jobs={jobs}
              image={source?.thumbnail}
              title={source?.title}
              tuning={tune.isPending}
              live={live}
              status={status}
              speed={speed}
              onPickJob={(job) => setView(job.status === "done" ? "saved" : "queue")}
              onOpen={setView}
            />
          )}
          {desktop && (
            <Player
              track={nowOn}
              picks={picks}
              list={onShelf(tracks ?? [], shelf)}
              onTrack={(t) => setPlayKey(t.key)}
              onPlaying={changePlaying}
              hidden={view !== "play"}
              onError={setActionError}
            />
          )}
        </section>

        <aside className="pp-card pp-panel">
          <div className="pp-stripes h-2 shrink-0 border-b-[2.5px] border-[var(--ink)]" />
          <div className="flex min-h-0 flex-1 flex-col p-4 xl:p-6">
            {(tuneError || actionError) && view !== "auth" && (
              <div role="alert" className="mb-4 rounded-xl border-2 border-[var(--red)]/60 bg-[var(--red)]/10 px-3 py-2 text-[13px] font-semibold text-[#ffc2c2] [overflow-wrap:anywhere]">
                {tuneError || actionError}
                {isBotBlock(tuneError || actionError) && (
                  <button className="ml-2 font-black text-[var(--yellow)] underline underline-offset-2" onClick={() => setView("auth")}>
                    Add cookies
                  </button>
                )}
              </div>
            )}

            {view === "tune" && (
              <TunePanel
                source={source}
                selectedFormats={selectedFormats}
                onToggleFormat={toggle(setSelectedFormats)}
                selectedEntries={selectedEntries}
                onToggleEntry={toggle(setSelectedEntries)}
                onToggleAllEntries={() =>
                  source?.kind === "playlist" &&
                  setSelectedEntries((s) => (s.size === source.entries.length ? new Set() : new Set(source.entries.map((e) => e.id))))
                }
                preset={preset}
                onPreset={setPreset}
                onTuneVideo={(link) => {
                  setUrl(link);
                  tune.mutate(link);
                }}
                onLoadMore={() => loadMore.mutate()}
                loadingMore={loadMore.isPending}
              />
            )}
            {view === "saved" && desktop && (
              <FilesPanel
                saved={saved}
                onError={setActionError}
                onPlay={(place) => {
                  pick(trackKey(place));
                  setShelf("all");
                  setView("play");
                }}
              />
            )}
            {view === "play" && desktop && (
              <PlaylistPanel
                tracks={tracks}
                error={library.error?.message}
                shelf={shelf}
                onShelf={setShelf}
                current={playKey}
                playing={playing}
                onPick={(t) => pick(t.key)}
              />
            )}
            {(view === "queue" || (view === "saved" && !desktop)) && (
              <JobsPanel
                mode={view}
                jobs={jobs}
                autoSave={autoSave}
                onAutoSave={changeAutoSave}
                onRetry={(job) => run(videoApi.retry(job.id), true)}
                onPrioritize={(job) => run(videoApi.prioritize(job.id, !job.priority))}
                onPause={(job) => run(job.status === "paused" ? videoApi.resume(job.id) : videoApi.pause(job.id))}
                onStop={(job) => run(videoApi.stopRecording(job.id))}
                onRemove={(job) => remove([job], `Removed ${job.title ? `"${job.title}"` : "the download"}`)}
                onClear={() => {
                  const done = jobs.filter((j) => !isActive(j));
                  remove(done, `Cleared ${done.length} finished`);
                }}
                onRemoveAll={() => remove(jobs, `Removed ${jobs.length} download${jobs.length === 1 ? "" : "s"}`)}
                onOpenSource={(job) => (desktop ? run(videoApi.openSource(job.id).then(() => undefined)) : window.open(job.url, "_blank", "noopener"))}
                onOpenCookies={() => setView("auth")}
                onReveal={desktop ? (job) => run(videoApi.reveal(job.id).then(() => undefined)) : undefined}
              />
            )}
            {view === "auth" && (
              <CookiesPanel
                cookies={status?.cookies}
                detail={status?.cookies_detail}
                desktop={desktop}
                onChanged={() => queryClient.invalidateQueries({ queryKey: ["status"] })}
              />
            )}
            {view === "settings" && desktop && <SettingsPanel version={status?.version} />}
          </div>
        </aside>
      </main>

      <BottomBar
        url={url}
        onUrl={setUrl}
        onTune={() => tune.mutate(url)}
        tuning={tune.isPending}
        grabCount={grab.items.length}
        grabLabel={grab.label}
        onGrab={() => {
          queue.mutate(grab.items);
          setView("queue");
        }}
        grabbing={queue.isPending}
        activeCount={active.length}
        onDetails={() => setView("queue")}
        startAt={desktop ? startAt : undefined}
        onStartAt={desktop ? setStartAt : undefined}
      />

      {undo && (
        <div className="pp-toast" role="status">
          <span className="max-w-[50vw] truncate">{undo.text}</span>
          <button className="pp-btn is-small is-yellow" onClick={undoRemove}>
            Undo
          </button>
        </div>
      )}

      {desktop && status?.tools_ready === false && <ToolsSetup />}
      {status?.extension_seen === false && status.tools_ready !== false && <ExtensionPrompt />}
    </div>
  );
}
