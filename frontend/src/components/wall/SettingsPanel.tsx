"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderOpen, FolderPen, Loader2, RefreshCw } from "lucide-react";
import { CATEGORIES, Category, DesktopSettings, videoApi } from "@/lib/api";

const FOLDER_NAMES: Record<Category, string> = {
  video: "Video",
  music: "Music",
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

      <Card title="Download folders">
        {CATEGORIES.map((c) => (
          <Row key={c} label={FOLDER_NAMES[c]}>
            <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-[var(--muted)]" title={settings.folders[c]}>
              {settings.folders[c].replace(/^\/(home|Users)\/[^/]+/, "~")}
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
          </Row>
        ))}
      </Card>

      <Card title="Scheduler">
        <Switch
          title="Download only at set hours"
          note="Running downloads pause outside them and go on later."
          on={schedule.enabled}
          onChange={(enabled) => setSchedule({ enabled })}
        />
        {schedule.enabled && (
          <>
            <Row label="Days" wide>
              <div className="grid flex-1 grid-cols-7 gap-1" role="group" aria-label="Days">
                {DAYS.map((day, i) => (
                  <button
                    key={day}
                    className={OPTION}
                    aria-pressed={schedule.days.includes(i)}
                    onClick={() =>
                      setSchedule({ days: schedule.days.includes(i) ? schedule.days.filter((d) => d !== i) : [...schedule.days, i].sort() })
                    }
                  >
                    {day}
                  </button>
                ))}
              </div>
            </Row>
            <Row label="Hours" wide>
              <TimeInput label="From" value={schedule.start} onChange={(start) => setSchedule({ start })} />
              <span className="text-[12px] font-semibold text-[var(--muted)]">to</span>
              <TimeInput label="To" value={schedule.stop} onChange={(stop) => setSchedule({ stop })} />
            </Row>
            <Choice
              label="Applies to"
              value={schedule.scope}
              options={[
                ["queue", "All downloads"],
                ["scheduled", "“Start at” only"],
              ]}
              onChange={(scope) => setSchedule({ scope })}
            />
            <Choice
              label="When done"
              value={schedule.on_empty}
              options={[
                ["nothing", "Nothing"],
                ["sleep", "Sleep"],
                ["shutdown", "Shut down"],
              ]}
              onChange={(on_empty) => setSchedule({ on_empty })}
            />
          </>
        )}
      </Card>

      <Card title="Picking up videos">
        <Switch
          title="Copied links"
          note="Copy a video link anywhere and the app offers to download it."
          on={settings.clipboard}
          onChange={(clipboard) => save.mutate({ clipboard })}
        />
        <Switch
          title="Browser downloads"
          note="Video files you download in the browser go to the app (needs the extension). Alt-click a link to keep it in the browser."
          on={settings.catch.enabled}
          onChange={(enabled) => save.mutate({ catch: { ...settings.catch, enabled } })}
        />
        {settings.catch.enabled && (
          <>
            <Row label="File types">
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
            </Row>
            <Row label="Larger than">
              <BlurInput
                key={settings.catch.min_size_mb}
                label="Smallest size in MB"
                compact
                value={String(settings.catch.min_size_mb)}
                onCommit={(text) => save.mutate({ catch: { ...settings.catch, min_size_mb: Number(text) || 0 } })}
              />
              <span className="text-[12px] font-semibold text-[var(--muted)]">MB</span>
            </Row>
          </>
        )}
      </Card>

      <Card title="Tools">
        {tools?.tools.map((t) => (
          <Row key={t.name} label={t.name}>
            <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-[var(--muted)]" title={t.path ?? ""}>
              {t.version ? t.version.split("\n")[0] : t.path ? "installed" : "missing"}
              {t.source === "system" ? " · from the system" : ""}
            </span>
            {t.name === "yt-dlp" && (
              <button className="pp-btn is-small" title="It also updates itself every day" onClick={() => update.mutate()} disabled={update.isPending}>
                {update.isPending ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} strokeWidth={2.75} />}
                Update
              </button>
            )}
          </Row>
        ))}
      </Card>

      {version && <p className="text-[12px] font-semibold text-[var(--muted)]">Video Grabber {version}</p>}
    </div>
  );
}

/** One of several buttons side by side (days, choices) */
const OPTION =
  "h-8 min-w-0 cursor-pointer truncate rounded-lg bg-white/5 px-1 text-[12px] font-bold text-[var(--muted)] transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-[var(--yellow)] aria-checked:bg-[var(--yellow)] aria-checked:text-[var(--ink)] aria-pressed:bg-[var(--yellow)] aria-pressed:text-[var(--ink)]";

/** A titled group of rows */
function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="shrink-0">
      <h3 className="mb-2 text-[15px] font-black">{title}</h3>
      <div className="divide-y divide-white/[0.07] rounded-2xl border-2 border-[var(--ink)] bg-[#0a0c0f] px-3.5">{children}</div>
    </section>
  );
}

/** A label on the left, its control filling the rest (below the label on phones, when it's wide) */
function Row({ label, wide = false, children }: { label: string; wide?: boolean; children: React.ReactNode }) {
  return (
    <div className={`flex min-h-12 items-center gap-2 py-2 ${wide ? "max-sm:flex-wrap" : ""}`}>
      <span className={`w-20 shrink-0 text-[13px] font-bold ${wide ? "max-sm:w-full" : ""}`}>{label}</span>
      {children}
    </div>
  );
}

function Switch({ title, note, on, onChange }: { title: string; note: string; on: boolean; onChange: (on: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-4 py-3">
      <div>
        <div className="text-[13px] font-bold">{title}</div>
        <p className="mt-0.5 text-[12px] font-semibold text-[var(--muted)]">{note}</p>
      </div>
      <button role="switch" aria-checked={on} aria-label={title} className="pp-toggle" onClick={() => onChange(!on)} />
    </div>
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
    <Row label={label} wide>
      <div role="radiogroup" aria-label={label} className="grid flex-1 auto-cols-fr grid-flow-col gap-1">
        {options.map(([id, text]) => (
          <button key={id} role="radio" aria-checked={value === id} className={OPTION} onClick={() => onChange(id)}>
            {text}
          </button>
        ))}
      </div>
    </Row>
  );
}

function TimeInput({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  return (
    <input
      type="time"
      aria-label={label}
      className="pp-input !h-9 !w-auto min-w-0 flex-1 !px-3 !text-[13px] [color-scheme:dark]"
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
      className={`pp-input !h-9 !px-3 !text-[13px] ${compact ? "!w-20" : ""}`}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => text !== value && onCommit(text)}
      onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
    />
  );
}
