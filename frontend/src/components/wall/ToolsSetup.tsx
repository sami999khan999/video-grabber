"use client";

import { useEffect, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, RotateCcw } from "lucide-react";
import { formatBytes, videoApi } from "@/lib/api";

/**
 * Desktop app, first run: yt-dlp, ffmpeg and deno aren't there yet. Downloads them (about
 * 150 MB, checked against their published checksums) with a progress bar, then gets out of the way.
 */
export function ToolsSetup() {
  const queryClient = useQueryClient();
  const started = useRef(false);
  const { data: tools, error } = useQuery({
    queryKey: ["tools"],
    queryFn: videoApi.tools,
    refetchInterval: (q) => (q.state.data?.ready ? false : 700),
  });

  const install = () => videoApi.installTools().then((t) => queryClient.setQueryData(["tools"], t));

  // Start on its own the first time; after a failure the button retries
  useEffect(() => {
    if (!tools || tools.ready || tools.install.active || tools.install.error || started.current) return;
    started.current = true;
    install();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tools]);

  useEffect(() => {
    if (tools?.ready) queryClient.invalidateQueries({ queryKey: ["status"] });
  }, [tools?.ready, queryClient]);

  const progress = tools?.install;
  const percent = progress?.total ? Math.min(100, (progress.downloaded / progress.total) * 100) : null;
  const failed = progress?.error || (error as Error | null)?.message;

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-[var(--ink)]/85 p-4 backdrop-blur" role="dialog" aria-modal="true" aria-labelledby="setup-title">
      <div className="pp-card w-full max-w-lg overflow-hidden">
        <div className="pp-stripes h-2 border-b-[2.5px] border-[var(--ink)]" />
        <div className="space-y-4 p-6">
          <span className={`pp-sticker ${failed ? "is-red" : "is-yellow"}`}>{failed ? "Off air" : "Setting up"}</span>
          <h2 id="setup-title" className="pp-gold text-3xl">
            {failed ? "The download stopped" : "Getting the tools"}
          </h2>
          <p className="text-[13px] font-semibold text-[var(--muted)]">
            Video Grabber uses yt-dlp to read sites, ffmpeg to join video and sound, and deno for YouTube. They&apos;re
            downloaded once (about 150 MB) and checked against their published checksums.
          </p>

          <ul className="space-y-1.5 text-[13px] font-bold">
            {tools?.tools.map((t) => {
              const busy = progress?.active && progress.tool === t.name;
              return (
                <li key={t.name} className="flex items-center gap-2">
                  <span className={`h-2.5 w-2.5 rounded-full ${t.path ? "bg-[var(--lime)]" : busy ? "animate-pulse bg-[var(--yellow)]" : "bg-white/20"}`} />
                  <span className="w-16">{t.name}</span>
                  <span className="text-[12px] text-[var(--muted)]">{t.path ? "ready" : busy ? "downloading…" : "waiting"}</span>
                </li>
              );
            })}
          </ul>

          {progress?.active && (
            <div>
              <div className="h-3 overflow-hidden rounded-full border-2 border-[var(--ink)] bg-[#0a0c0f]">
                <div
                  className={`h-full bg-[var(--yellow)] transition-[width] ${percent == null ? "w-1/3 animate-pulse" : ""}`}
                  style={percent == null ? undefined : { width: `${percent}%` }}
                />
              </div>
              <p className="mt-1.5 text-[12px] font-semibold text-[var(--muted)]">
                {progress.tool}: {formatBytes(progress.downloaded)}
                {progress.total ? ` of ${formatBytes(progress.total)}` : ""}
              </p>
            </div>
          )}

          {failed && (
            <>
              <p className="rounded-xl border-2 border-[var(--red)]/50 bg-[var(--red)]/10 px-3 py-2 text-[13px] font-semibold text-[#ffc2c2] [overflow-wrap:anywhere]">
                {failed}
              </p>
              <button className="pp-btn is-yellow is-small" onClick={install}>
                <RotateCcw size={14} strokeWidth={2.75} /> Try again
              </button>
            </>
          )}
          {!failed && !progress?.active && !tools?.ready && (
            <p className="flex items-center gap-2 text-[13px] font-semibold text-[var(--muted)]">
              <Loader2 size={14} className="animate-spin" /> Starting…
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
