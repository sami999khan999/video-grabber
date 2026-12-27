"use client";

import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, Loader2, Puzzle } from "lucide-react";
import { videoApi } from "@/lib/api";

const LATER_KEY = "vg-extension-later";
const LATER_DAYS = 7;

const snoozed = () => {
  try {
    return Date.now() - Number(localStorage.getItem(LATER_KEY) || 0) < LATER_DAYS * 86_400_000;
  } catch {
    return false;
  }
};

type Stage = "ask" | "busy" | "opened";

/**
 * Offered each time the page opens until the browser extension is in touch. The extension is
 * only handed out through the website's signed link, which the server asks for: the desktop app
 * opens it in the browser, and a browser showing this page opens it in a new tab.
 */
export function ExtensionPrompt() {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(() => !snoozed());
  const [stage, setStage] = useState<Stage>("ask");
  const [error, setError] = useState<string | null>(null);
  // Shown when nothing opened it: the link to open by hand
  const [manual, setManual] = useState<string | null>(null);

  // Once the link is out, watch for the extension's hello
  const { data: seen } = useQuery({
    queryKey: ["extension"],
    queryFn: videoApi.extension,
    enabled: open && stage === "opened",
    refetchInterval: 3000,
  });
  const connected = stage === "opened" && !!seen?.seen;
  useEffect(() => {
    if (!connected) return;
    const done = setTimeout(() => {
      setOpen(false);
      queryClient.invalidateQueries({ queryKey: ["status"] });
    }, 2500);
    return () => clearTimeout(done);
  }, [connected, queryClient]);

  const later = () => {
    try {
      localStorage.setItem(LATER_KEY, String(Date.now()));
    } catch {
      // asked again next time
    }
    setOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && later();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  const getIt = async () => {
    setError(null);
    setManual(null);
    setStage("busy");
    const inApp = videoApi.inAppWindow();
    // A browser only lets a click open a tab: open it now, fill it in when the link comes
    const tab = inApp ? null : window.open("", "_blank");
    try {
      const { url, opened } = await videoApi.extensionLink(inApp);
      if (tab) tab.location.href = url;
      else if (!opened) setManual(url);
      setStage("opened");
    } catch (e) {
      tab?.close();
      setError((e as Error).message);
      setStage("ask");
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-40 grid place-items-center bg-[var(--ink)]/80 p-4 backdrop-blur" role="dialog" aria-modal="true" aria-labelledby="ext-title">
      <div className="pp-card w-full max-w-lg overflow-hidden">
        <div className="pp-stripes h-2 border-b-[2.5px] border-[var(--ink)]" />
        <div className="space-y-4 p-6">
          <span className={`pp-sticker ${connected ? "is-lime" : "is-yellow"}`}>{connected ? "Connected" : "One more step"}</span>
          <h2 id="ext-title" className="pp-gold text-3xl">
            {connected ? "The extension is in" : "Add the browser extension"}
          </h2>

          {connected ? (
            <p className="flex items-center gap-2 text-[13px] font-semibold text-[var(--muted)]">
              <Check size={16} strokeWidth={3} className="text-[var(--lime)]" /> Video Grabber and your browser are talking. Enjoy the button on every video.
            </p>
          ) : (
            <>
              <p className="text-[13px] font-semibold text-[var(--muted)]">
                It puts a download button on every playing video, hands browser downloads to Video Grabber and starts the app when it isn&apos;t
                running. <b className="text-[var(--paper)]">Get the extension</b> opens its download page in your browser; the link works for 30 minutes.
              </p>

              {stage === "opened" && (
                <div className="space-y-2 rounded-xl border-2 border-white/10 bg-black/20 px-3 py-2.5 text-[13px] font-semibold">
                  <p className="flex items-center gap-2">
                    <Loader2 size={14} className="animate-spin text-[var(--yellow)]" /> Waiting for the extension…
                  </p>
                  {manual ? (
                    <p className="text-[var(--muted)]">
                      Open this in your browser:{" "}
                      <a className="text-[var(--yellow)] underline [overflow-wrap:anywhere]" href={manual} target="_blank" rel="noreferrer">
                        {manual}
                      </a>
                    </p>
                  ) : (
                    <p className="text-[var(--muted)]">The page is open in your browser. Download it there and add it; this closes once it&apos;s in.</p>
                  )}
                </div>
              )}

              {error && (
                <p className="rounded-xl border-2 border-[var(--red)]/50 bg-[var(--red)]/10 px-3 py-2 text-[13px] font-semibold text-[#ffc2c2] [overflow-wrap:anywhere]">
                  {error}
                </p>
              )}

              <div className="flex flex-wrap gap-3">
                <button className="pp-btn is-yellow" onClick={getIt} disabled={stage === "busy"}>
                  {stage === "busy" ? <Loader2 size={16} className="animate-spin" /> : stage === "opened" ? <ExternalLink size={16} strokeWidth={2.75} /> : <Puzzle size={16} strokeWidth={2.75} />}
                  {stage === "opened" ? "Open it again" : "Get the extension"}
                </button>
                <button className="pp-btn" onClick={later}>
                  Later
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
