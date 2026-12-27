"use client";

import { Archive, Clapperboard, KeyRound, ListVideo, Link2, SlidersHorizontal } from "lucide-react";
import { Bars } from "./Player";

export type View = "tune" | "queue" | "saved" | "play" | "auth" | "settings";

const ITEMS: { id: View; label: string; icon: typeof Link2; bg: string; tone: string }[] = [
  { id: "tune", label: "Tune in", icon: Link2, bg: "linear-gradient(160deg,#ffe680,#ff8a1f)", tone: "is-yellow" },
  { id: "queue", label: "On air", icon: ListVideo, bg: "linear-gradient(160deg,#7af0e6,#1a8f9b)", tone: "is-teal" },
  { id: "saved", label: "Saved", icon: Archive, bg: "linear-gradient(160deg,#e3ff7a,#5f9f00)", tone: "is-lime" },
  { id: "auth", label: "Cookies", icon: KeyRound, bg: "linear-gradient(160deg,#ffa3c8,#d63a7c)", tone: "is-pink" },
];
// Only the desktop app has files to play, and settings of its own
const PLAYER = { id: "play" as View, label: "Player", icon: Clapperboard, bg: "linear-gradient(160deg,#9cc4ff,#2463e0)", tone: "is-blue" };
const SETTINGS = { id: "settings" as View, label: "Settings", icon: SlidersHorizontal, bg: "linear-gradient(160deg,#c9b0ff,#6a3fd6)", tone: "is-violet" };

interface SideRailProps {
  view: View;
  onView: (view: View) => void;
  counts: Partial<Record<View, number>>;
  desktop?: boolean;
  /** Something is on in the player */
  playing?: boolean;
  /** ...and it's a song. A video needs the drawing time: nothing else moves */
  music?: boolean;
}

/** Big square tabs with tilted sticker names (a row on small screens). */
export function SideRail({ view, onView, counts, desktop = false, playing = false, music = false }: SideRailProps) {
  const items = desktop ? [...ITEMS.slice(0, 3), PLAYER, ITEMS[3], SETTINGS] : ITEMS;
  return (
    <nav aria-label="Sections" className="pp-rail" style={{ ["--tiles" as string]: items.length }}>
      <div role="tablist" className="pp-rail-list">
        {items.map((item) => {
          const Icon = item.icon;
          const count = counts[item.id];
          return (
            <button
              key={item.id}
              role="tab"
              aria-selected={view === item.id}
              onClick={() => onView(item.id)}
              className="pp-rail-item shrink-0"
              style={{ background: item.bg }}
            >
              <Icon className="size-[44%]" strokeWidth={2.75} color="#08090b" />
              <span className={`pp-sticker ${view === item.id ? item.tone : ""} pp-rail-name`}>
                {item.label}
              </span>
              {item.id === "play" && playing && (
                <span className="absolute -right-2 -top-2 grid size-6 place-items-center rounded-full border-2 border-[var(--ink)] bg-[var(--ink-3)]">
                  <Bars playing={music} />
                </span>
              )}
              {!!count && (
                <span className="absolute -right-2 -top-2 flex h-6 min-w-6 items-center justify-center rounded-full border-2 border-[var(--ink)] bg-[var(--red)] px-1 text-[11px] font-black text-white">
                  {count > 99 ? "99+" : count}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </nav>
  );
}
