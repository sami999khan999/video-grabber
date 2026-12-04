"use client";

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Film, Folder, FolderOpen, Loader2, Music2, Play } from "lucide-react";
import { Category, DownloadFolder, FileEntry, formatBytes, videoApi } from "@/lib/api";

const sizeOf = (entries: FileEntry[]): number => entries.reduce((sum, e) => sum + (e.dir ? sizeOf(e.children ?? []) : e.size), 0);
const countOf = (entries: FileEntry[]): number => entries.reduce((sum, e) => sum + (e.dir ? countOf(e.children ?? []) : 1), 0);
const summary = (entries: FileEntry[]) => {
  const count = countOf(entries);
  return count ? `${count} file${count === 1 ? "" : "s"}, ${formatBytes(sizeOf(entries))}` : "Empty";
};

const splitPath = (path: string) => {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return [path.slice(0, at), path.slice(at + 1)];
};

/** "Film.mp4" → ["Film", "MP4"] */
const splitName = (name: string) => {
  const at = name.lastIndexOf(".");
  return at > 0 ? [name.slice(0, at), name.slice(at + 1).toUpperCase()] : [name, ""];
};

const day = (seconds: number) => {
  const date = new Date(seconds * 1000);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { month: "short", day: "numeric", year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
};

type Open = (category: Category, path: string, reveal?: boolean) => void;

interface FilesPanelProps {
  /** How many downloads are done: a new one means new files */
  saved: number;
  onError: (message: string | null) => void;
}

/** The desktop app's Saved view: the download folders as they are on disk. */
export function FilesPanel({ saved, onError }: FilesPanelProps) {
  const { data, error } = useQuery({ queryKey: ["files", saved], queryFn: videoApi.files, refetchInterval: 10_000, placeholderData: (previous) => previous });
  const run = (action: Promise<unknown>) =>
    action.then(
      () => onError(null),
      (err: Error) => onError(err.message),
    );
  const open: Open = (category, path, reveal) => run(videoApi.openFile(category, path, reveal));

  const folders = data?.folders ?? [];
  // Video and Music usually sit side by side in one folder, which then heads the list
  const parents = new Set(folders.map((f) => splitPath(f.path)[0]));
  const parent = parents.size === 1 ? [...parents][0] : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <div>
        <span className="pp-sticker is-lime">Saved files</span>
        <h2 className="pp-gold mt-3 text-3xl sm:text-4xl">Ready to take home</h2>
      </div>

      {error ? (
        <p className="text-[13px] font-semibold text-[#ffc2c2]">{(error as Error).message}</p>
      ) : !data ? (
        <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--muted)]">
          <Loader2 size={15} className="animate-spin" /> Looking through your folders…
        </div>
      ) : (
        <div className="pp-scroll -mr-2 min-h-0 flex-1 space-y-7 overflow-y-auto pb-2 pr-2">
          {parent && (
            <div className="flex items-center gap-2 text-[13px] font-semibold text-[var(--muted)]" title={parent}>
              <FolderOpen size={16} strokeWidth={2.5} className="shrink-0 text-[var(--yellow)]" />
              <span className="min-w-0 truncate font-extrabold text-[var(--paper)]">{splitPath(parent)[1] || parent}</span>
              <span className="ml-auto shrink-0 tabular-nums">{summary(folders.flatMap((f) => f.entries))}</span>
            </div>
          )}
          {folders.map((folder) => (
            <DownloadFolderCard key={folder.category} folder={folder} onOpen={open} onOpenFolder={() => run(videoApi.openFolder(folder.category))} />
          ))}
        </div>
      )}
    </div>
  );
}

function DownloadFolderCard({ folder, onOpen, onOpenFolder }: { folder: DownloadFolder; onOpen: Open; onOpenFolder: () => void }) {
  const name = splitPath(folder.path)[1] || folder.path;
  const Icon = folder.category === "music" ? Music2 : Film;
  return (
    <details open className={`pp-folder is-${folder.category}`}>
      <summary className="pp-folder-front focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-[var(--yellow)] [&::-webkit-details-marker]:hidden">
        <Icon size={19} strokeWidth={2.75} className="shrink-0" />
        <span className="min-w-0 truncate text-[17px] font-black">{name}</span>
        <ChevronDown size={16} strokeWidth={3.25} className="shrink-0 -rotate-90 transition-transform [[open]>summary>&]:rotate-0" />
        <span className="ml-auto shrink-0 text-[12px] font-bold tabular-nums">{summary(folder.entries)}</span>
        <button
          className="pp-btn is-icon shrink-0"
          title={`Open ${folder.path}`}
          aria-label={`Open the ${name} folder`}
          onClick={(e) => {
            e.preventDefault();
            onOpenFolder();
          }}
        >
          <FolderOpen size={15} strokeWidth={2.75} />
        </button>
      </summary>
      {folder.entries.length ? (
        <Entries entries={folder.entries} category={folder.category} path="" onOpen={onOpen} />
      ) : (
        <p className="px-4 py-5 text-center text-[13px] font-semibold text-[var(--muted)]">
          {folder.category === "music" ? "Songs you grab land here." : "Videos you grab land here."}
        </p>
      )}
    </details>
  );
}

function Entries({ entries, category, path, onOpen }: { entries: FileEntry[]; category: Category; path: string; onOpen: Open }) {
  return (
    <ul className="space-y-0.5 p-1.5">
      {entries.map((entry) => {
        const at = path ? `${path}/${entry.name}` : entry.name;
        return (
          <li key={entry.name}>
            {entry.dir ? (
              <Subfolder entry={entry} category={category} path={at} onOpen={onOpen} />
            ) : (
              <FileRow key={entry.modified} entry={entry} category={category} path={at} onOpen={onOpen} />
            )}
          </li>
        );
      })}
    </ul>
  );
}

const ROW = "group/row flex items-center gap-2 rounded-[14px] pr-2 hover:bg-white/[0.07] focus-within:bg-white/[0.07]";
const ROW_MAIN = "flex min-w-0 flex-1 cursor-pointer items-center gap-3 rounded-[14px] p-1.5 text-left focus-visible:outline-2 focus-visible:outline-[var(--yellow)]";

/** "Show in folder", there when the row is pointed at */
function Reveal({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      className="pp-btn is-icon shrink-0 opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100"
      title="Show in folder"
      aria-label={label}
      onClick={(e) => {
        e.preventDefault();
        onClick();
      }}
    >
      <FolderOpen size={15} strokeWidth={2.5} />
    </button>
  );
}

function Subfolder({ entry, category, path, onOpen }: { entry: FileEntry; category: Category; path: string; onOpen: Open }) {
  const children = entry.children ?? [];
  return (
    <details>
      <summary className={`${ROW} cursor-pointer list-none focus-visible:outline-2 focus-visible:outline-[var(--yellow)] [&::-webkit-details-marker]:hidden`}>
        <span className="flex min-w-0 flex-1 items-center gap-3 p-1.5">
          <span className={`pp-file-art !bg-none !bg-[#0a0c0f] ${category === "music" ? "is-square" : ""}`}>
            <Folder size={28} strokeWidth={2} className="fill-[var(--yellow)] text-[#8a6500]" />
          </span>
          <span className="min-w-0">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-[14px] font-extrabold">{entry.name}</span>
              <ChevronDown size={14} strokeWidth={3.25} className="shrink-0 -rotate-90 text-[var(--muted)] transition-transform [[open]>summary_&]:rotate-0" />
            </span>
            <span className="text-[12px] font-semibold tabular-nums text-[var(--muted)]">{summary(children)}</span>
          </span>
        </span>
        <Reveal label={`Show the ${entry.name} folder`} onClick={() => onOpen(category, path, true)} />
      </summary>
      <div className="my-1 ml-3 rounded-[14px] bg-black/35">
        <Entries entries={children} category={category} path={path} onOpen={onOpen} />
      </div>
    </details>
  );
}

function FileRow({ entry, category, path, onOpen }: { entry: FileEntry; category: Category; path: string; onOpen: Open }) {
  const [picture, setPicture] = useState(true);
  const [title, type] = splitName(entry.name);
  const music = category === "music";
  return (
    <div className={ROW}>
      <button className={ROW_MAIN} title={`Play ${entry.name}`} onClick={() => onOpen(category, path)}>
        <span className={`pp-file-art ${music ? "is-square" : ""}`}>
          {music ? <Music2 size={22} strokeWidth={2.75} /> : <Film size={22} strokeWidth={2.5} />}
          {picture && (
            // eslint-disable-next-line @next/next/no-img-element -- served by the app itself
            <img src={videoApi.thumbUrl(category, path, entry.modified)} alt="" loading="lazy" onError={() => setPicture(false)} />
          )}
          <span className="absolute inset-0 grid place-items-center bg-black/45 opacity-0 transition-opacity group-hover/row:opacity-100">
            <Play size={22} className="fill-[var(--yellow)] text-[var(--yellow)]" />
          </span>
        </span>
        <span className="min-w-0">
          <span className="line-clamp-2 text-[14px] font-bold leading-snug [overflow-wrap:anywhere]">{title}</span>
          <span className="mt-0.5 block text-[12px] font-semibold tabular-nums text-[var(--muted)]">
            {[type, formatBytes(entry.size), day(entry.modified)].filter(Boolean).join(" · ")}
          </span>
        </span>
      </button>
      <Reveal label={`Show ${entry.name} in its folder`} onClick={() => onOpen(category, path, true)} />
    </div>
  );
}
