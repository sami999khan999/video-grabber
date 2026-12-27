"use client";

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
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

  const remove = (picked: Job[], action: Promise<unknown>) => {
    const ids = picked.map((j) => j.id);
    setRemoving((s) => new Set([...s, ...ids]));
    action
      .then(() => setActionError(null))
      .catch((err: Error) => {
        setRemoving((s) => new Set([...s].filter((id) => !ids.includes(id))));
        setActionError(err.message);
      });
  };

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
                onRemove={(job) => remove([job], videoApi.remove(job.id))}
                onClear={() => remove(jobs.filter((j) => !isActive(j)), videoApi.clear())}
                onRemoveAll={() => remove(jobs, videoApi.clear(true))}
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

      {desktop && status?.tools_ready === false && <ToolsSetup />}
      {status?.extension_seen === false && status.tools_ready !== false && <ExtensionPrompt />}
    </div>
  );
}
