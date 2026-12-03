"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderOpen, FolderPen, Loader2, RefreshCw } from "lucide-react";
import { CATEGORIES, Category, DesktopSettings, videoApi } from "@/lib/api";

const FOLDER_NAMES: Record<Category, string> = {
  video: "Video",
  music: "Music",
  programs: "Programs",
  compressed: "Compressed",
  documents: "Documents",
  other: "Other",
};
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

interface SettingsPanelProps {
  version?: string;
}

/** The desktop app's own settings: folders, scheduler, catching browser downloads, clipboard, tools. */
export function SettingsPanel({ version }: SettingsPanelProps) {
  const queryClient = useQueryClient();
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const { data: settings, error } = useQuery({ queryKey: ["settings"], queryFn: videoApi.settings });
  const { data: tools } = useQuery({ queryKey: ["tools"], queryFn: videoApi.tools });

  const save = useMutation({
    mutationFn: videoApi.updateSettings,
    onSuccess: (next) => {
      queryClient.setQueryData(["settings"], next);
      queryClient.invalidateQueries({ queryKey: ["status"] });
      setMessage(null);
    },
    onError: (err: Error) => setMessage({ ok: false, text: err.message }),
  });

  const pick = useMutation({
    mutationFn: videoApi.pickFolder,
    onSuccess: (result) => result.settings && queryClient.setQueryData(["settings"], result.settings),
    onError: (err: Error) => setMessage({ ok: false, text: err.message }),
  });

  const update = useMutation({
    mutationFn: videoApi.updateYtdlp,
    onSuccess: (result) => {
      queryClient.setQueryData(["tools"], result.tools);
      setMessage({ ok: true, text: result.message });
    },
    onError: (err: Error) => setMessage({ ok: false, text: err.message }),
  });

  if (error) return <p className="text-[13px] font-semibold text-[#ffc2c2]">{(error as Error).message}</p>;
  if (!settings) {
    return (
      <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--muted)]">
        <Loader2 size={15} className="animate-spin" /> Loading the settings…
      </div>
    );
  }
  const schedule = settings.schedule;
  const setSchedule = (changes: Partial<DesktopSettings["schedule"]>) => save.mutate({ schedule: { ...schedule, ...changes } });

  return (
    <div className="pp-scroll -mr-2 flex min-h-0 flex-col gap-6 overflow-y-auto pr-2">
      <div>
        <span className="pp-sticker is-violet">Settings</span>
        <h2 className="pp-gold mt-3 text-3xl sm:text-4xl">Station controls</h2>
      </div>

      {message && (
        <p
          role="status"
          className={`rounded-xl border-2 px-3 py-2 text-[13px] font-semibold [overflow-wrap:anywhere] ${
            message.ok ? "border-[var(--lime)]/50 bg-[var(--lime)]/10 text-[#e4ff9e]" : "border-[var(--red)]/50 bg-[var(--red)]/10 text-[#ffc2c2]"
          }`}
        >
          {message.text}
        </p>
      )}

      <Section title="Download folders" note="Each kind of file goes to its own folder.">
        <ul className="space-y-2">
          {CATEGORIES.map((c) => (
            <li key={c} className="flex items-center gap-2 rounded-xl border-2 border-[var(--ink)] bg-[#0a0c0f] px-3 py-2">
              <span className="w-24 shrink-0 text-[13px] font-black">{FOLDER_NAMES[c]}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--muted)]" title={settings.folders[c]}>
                {settings.folders[c]}
              </span>
              <button className="pp-btn is-icon" title={`Choose the ${FOLDER_NAMES[c]} folder`} aria-label={`Choose the ${FOLDER_NAMES[c]} folder`} onClick={() => pick.mutate(c)}>
                <FolderPen size={15} strokeWidth={2.5} />
              </button>
              <button
                className="pp-btn is-icon"
                title="Open"
                aria-label={`Open the ${FOLDER_NAMES[c]} folder`}
                onClick={() => videoApi.openFolder(c).catch((err: Error) => setMessage({ ok: false, text: err.message }))}
              >
                <FolderOpen size={15} strokeWidth={2.5} />
              </button>
            </li>
          ))}
        </ul>
      </Section>

      <Section
        title="Scheduler"
        note="Downloads run only inside the window. Running ones pause when it closes and go on when it opens again."
        toggle={{ on: schedule.enabled, label: "Use the scheduler", onChange: (enabled) => setSchedule({ enabled }) }}
      >
        <div className={`space-y-3 ${schedule.enabled ? "" : "pointer-events-none opacity-50"}`}>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Days">
            {DAYS.map((day, i) => (
              <button
                key={day}
                className="pp-chip !min-w-0 !px-3 !py-1.5 text-[13px] font-black"
                aria-pressed={schedule.days.includes(i)}
                onClick={() =>
                  setSchedule({ days: schedule.days.includes(i) ? schedule.days.filter((d) => d !== i) : [...schedule.days, i].sort() })
                }
              >
                {day}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[13px] font-bold">
            <label className="flex items-center gap-2">
              From
              <TimeInput value={schedule.start} onChange={(start) => setSchedule({ start })} />
            </label>
            <label className="flex items-center gap-2">
              to
              <TimeInput value={schedule.stop} onChange={(stop) => setSchedule({ stop })} />
            </label>
          </div>
          <Choice
            label="What waits for it"
            value={schedule.scope}
            options={[
              ["scheduled", "Only downloads queued with “Start at”"],
              ["queue", "The whole queue"],
            ]}
            onChange={(scope) => setSchedule({ scope })}
          />
          <Choice
            label="When everything is done"
            value={schedule.on_empty}
            options={[
              ["nothing", "Nothing"],
              ["sleep", "Sleep"],
              ["shutdown", "Shut down"],
            ]}
            onChange={(on_empty) => setSchedule({ on_empty })}
          />
        </div>
      </Section>

      <Section
        title="Catch video downloads"
        note="With the browser extension: video files the browser would download go to the app instead, over several connections. Everything else stays with the browser. Alt-click a link to keep it there."
        toggle={{ on: settings.catch.enabled, label: "Catch downloads", onChange: (enabled) => save.mutate({ catch: { ...settings.catch, enabled } }) }}
      >
        <div className={`space-y-3 ${settings.catch.enabled ? "" : "pointer-events-none opacity-50"}`}>
          <BlurInput
            key={settings.catch.extensions.join(" ")}
            label="Video file types"
            value={settings.catch.extensions.join(" ")}
            onCommit={(text) =>
              save.mutate({
                catch: {
                  ...settings.catch,
                  extensions: text
                    .split(/[\s,]+/)
                    .map((e) => e.replace(/^\./, "").toLowerCase())
                    .filter(Boolean),
                },
              })
            }
          />
          <label className="flex items-center gap-2 text-[13px] font-bold">
            Only files over
            <BlurInput
              key={settings.catch.min_size_mb}
              label="Smallest size in MB"
              compact
              value={String(settings.catch.min_size_mb)}
              onCommit={(text) => save.mutate({ catch: { ...settings.catch, min_size_mb: Number(text) || 0 } })}
            />
            MB
          </label>
        </div>
      </Section>

      <Section
        title="Clipboard"
        note="Copy a video link anywhere and the app offers to download it."
        toggle={{ on: settings.clipboard, label: "Watch the clipboard", onChange: (clipboard) => save.mutate({ clipboard }) }}
      />

      <Section title="Tools" note="yt-dlp updates itself every day; sites change often, so an update fixes most new errors.">
        <ul className="space-y-1.5 text-[13px]">
          {tools?.tools.map((t) => (
            <li key={t.name} className="flex items-center gap-2">
              <span className="w-16 font-black">{t.name}</span>
              <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-[var(--muted)]" title={t.path ?? ""}>
                {t.version ? t.version.split("\n")[0] : t.path ? "installed" : "missing"}
                {t.source === "system" ? " · from the system" : ""}
              </span>
            </li>
          ))}
        </ul>
        <button className="pp-btn is-small mt-3" onClick={() => update.mutate()} disabled={update.isPending}>
          {update.isPending ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} strokeWidth={2.75} />}
          Update yt-dlp now
        </button>
      </Section>

      {version && <p className="text-[12px] font-semibold text-[var(--muted)]">Video Grabber {version}</p>}
    </div>
  );
}

function Section({
  title,
  note,
  toggle,
  children,
}: {
  title: string;
  note?: string;
  toggle?: { on: boolean; label: string; onChange: (on: boolean) => void };
  children?: React.ReactNode;
}) {
  return (
    <section className="space-y-3">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 className="text-[15px] font-black">{title}</h3>
          {note && <p className="mt-0.5 text-[12px] font-semibold text-[var(--muted)]">{note}</p>}
        </div>
        {toggle && (
          <button role="switch" aria-checked={toggle.on} aria-label={toggle.label} className="pp-toggle mt-1" onClick={() => toggle.onChange(!toggle.on)} />
        )}
      </div>
      {children}
    </section>
  );
}

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: [T, string][];
  onChange: (value: T) => void;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap items-center gap-1.5">
      <span className="mr-1 text-[13px] font-bold">{label}:</span>
      {options.map(([id, text]) => (
        <button key={id} role="radio" aria-checked={value === id} className="pp-chip !min-w-0 !px-3 !py-1.5 text-[12px] font-black" onClick={() => onChange(id)}>
          {text}
        </button>
      ))}
    </div>
  );
}

function TimeInput({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <input
      type="time"
      className="pp-input !h-9 !w-auto !px-3 [color-scheme:dark]"
      value={value}
      onChange={(e) => e.target.value && onChange(e.target.value)}
    />
  );
}

/** A text field that saves when it loses focus (or on Enter), not on every key */
function BlurInput({ label, value, onCommit, compact = false }: { label: string; value: string; onCommit: (text: string) => void; compact?: boolean }) {
  // Callers key it by the saved value, so a new value starts a fresh field
  const [text, setText] = useState(value);
  return (
    <input
      aria-label={label}
      className={`pp-input !h-9 !px-3 ${compact ? "!w-20" : ""}`}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== value && onCommit(text)}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}
