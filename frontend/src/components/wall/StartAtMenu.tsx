"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Clock, Minus, Plus } from "lucide-react";

/** The next time the clock shows HH:MM: today, or tomorrow when that's passed */
export const nextTime = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  const at = new Date();
  at.setHours(h, m, 0, 0);
  if (at.getTime() <= Date.now()) at.setDate(at.getDate() + 1);
  return at;
};

const toValue = (d: Date) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
const clock = (d: Date) => d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

interface StartAtMenuProps {
  /** "HH:MM", or "" to start right away */
  value: string;
  onChange: (value: string) => void;
}

/** The clock button next to Grab: hold what's grabbed until a time. */
export function StartAtMenu({ value, onChange }: StartAtMenuProps) {
  const [open, setOpen] = useState(false);
  // When the menu was opened: "in 1 hour" counts from here
  const [now, setNow] = useState(0);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const at = value ? nextTime(value) : null;
  const pick = (next: string) => {
    onChange(next);
    setOpen(false);
  };
  const inHours = (hours: number) => toValue(new Date(now + hours * 3_600_000));
  const step = (minutes: number) => {
    // The first press starts at the next full hour
    onChange(toValue(at ? new Date(at.getTime() + minutes * 60_000) : new Date(Math.ceil(now / 3_600_000) * 3_600_000)));
  };

  return (
    <div ref={root} className="relative shrink-0">
      <button
        type="button"
        className={`pp-btn !gap-1.5 ${at ? "is-yellow !px-4" : "!w-[46px] !px-0"}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={at ? `Downloads start at ${clock(at)}` : "Start later"}
        title={at ? `What you grab starts at ${clock(at)}` : "Start later"}
        onClick={() => {
          setNow(Date.now());
          setOpen((o) => !o);
        }}
      >
        <Clock size={16} strokeWidth={2.75} />
        {at && <span className="tabular-nums">{clock(at)}</span>}
      </button>

      {open && (
        <div role="dialog" aria-label="When to start" className="pp-menu !bottom-[calc(100%+12px)] !top-auto !w-[260px] max-lg:!left-0 max-lg:!right-auto">
          <div className="pp-menu-head">Start what you grab</div>
          <button className="pp-menu-item" aria-pressed={!at} onClick={() => pick("")}>
            Right away {!at && <Check size={14} strokeWidth={3.25} />}
          </button>
          {[1, 3, 8].map((hours) => (
            <button key={hours} className="pp-menu-item" onClick={() => pick(inHours(hours))}>
              In {hours} hour{hours > 1 ? "s" : ""}
              <span className="font-semibold text-[var(--muted)]">{clock(nextTime(inHours(hours)))}</span>
            </button>
          ))}
          <div className="mt-2 flex items-center justify-between gap-2 rounded-2xl bg-black/40 p-2">
            <Stepper label="hour" onStep={(by) => step(by * 60)}>
              {at ? value.slice(0, 2) : "--"}
            </Stepper>
            <span className="text-lg font-black text-[var(--muted)]">:</span>
            <Stepper label="5 minutes" onStep={(by) => step(by * 5)}>
              {at ? value.slice(3) : "--"}
            </Stepper>
          </div>
          <p className="pp-menu-note">
            {at ? `Starts ${at.getDate() === new Date().getDate() ? "today" : "tomorrow"} at ${clock(at)}. Keep the app running.` : "Or set a time with + and −."}
          </p>
        </div>
      )}
    </div>
  );
}

function Stepper({ label, onStep, children }: { label: string; onStep: (by: 1 | -1) => void; children: React.ReactNode }) {
  const button = "grid size-8 shrink-0 cursor-pointer place-items-center rounded-full bg-white/10 hover:bg-white/20 focus-visible:outline-2 focus-visible:outline-[var(--yellow)]";
  return (
    <div className="flex flex-1 items-center justify-between">
      <button type="button" className={button} aria-label={`Earlier by ${label}`} onClick={() => onStep(-1)}>
        <Minus size={13} strokeWidth={3.25} />
      </button>
      <span className="text-[17px] font-black tabular-nums">{children}</span>
      <button type="button" className={button} aria-label={`Later by ${label}`} onClick={() => onStep(1)}>
        <Plus size={13} strokeWidth={3.25} />
      </button>
    </div>
  );
}
