"use client";

import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Film, Folder, FolderOpen, Loader2, Music2 } from "lucide-react";
import { Category, DownloadFolder, FileEntry, formatBytes, videoApi } from "@/lib/api";

const sizeOf = (entry: FileEntry): number => (entry.dir ? (entry.children ?? []).reduce((sum, e) => sum + sizeOf(e), 0) : entry.size);
const filesIn = (entries: FileEntry[]): number => entries.reduce((sum, e) => sum + (e.dir ? filesIn(e.children ?? []) : 1), 0);
const split = (path: string) => {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return [path.slice(0, at), path.slice(at + 1)];
};
const day = (seconds: number) => new Date(seconds * 1000).toLocaleDateString([], { month: "short", day: "numeric" });

interface FilesPanelProps {
  /** How many downloads are done: a new one means new files */
  saved: number;
  onError: (message: string | null) => void;
}

/** The desktop app's Saved view: the download folders as they are on disk. */
export function FilesPanel({ saved, onError }: FilesPanelProps) {
  const { data, error } = useQuery({ queryKey: ["files", saved], queryFn: videoApi.files, refetchInterval: 10_000, placeholderData: (previous) => previous });
  const open = (category: Category, path: string, reveal = false) =>
    videoApi.openFile(category, path, reveal).then(
      () => onError(null),
      (err: Error) => onError(err.message),
    );
  const openFolder = (category: Category) =>
    videoApi.openFolder(category).then(
      () => onError(null),
      (err: Error) => onError(err.message),
    );

  const folders = data?.folders ?? [];
  // Video and Music usually sit side by side in one folder, which then heads the tree
  const parents = new Set(folders.map((f) => split(f.path)[0]));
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
        <div className="pp-scroll -mr-2 min-h-0 flex-1 overflow-y-auto pr-2">
          {parent && (
            <div className="mb-1 flex items-center gap-2.5 px-1" title={parent}>
              <FolderOpen size={20} strokeWidth={2.5} className="shrink-0 text-[var(--yellow)]" />
              <span className="truncate text-[15px] font-black">{split(parent)[1] || parent}</span>
            </div>
          )}
          <div className={parent ? "ml-[10px] border-l-2 border-white/10 pl-3" : ""}>
            {folders.map((folder) => (
              <Root key={folder.category} folder={folder} onOpen={open} onOpenFolder={openFolder} />
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

type Open = (category: Category, path: string, reveal?: boolean) => void;

function Root({ folder, onOpen, onOpenFolder }: { folder: DownloadFolder; onOpen: Open; onOpenFolder: (category: Category) => void }) {
  return (
    <Branch
      name={split(folder.path)[1] || folder.path}
      entries={folder.entries}
      open
      onShow={() => onOpenFolder(folder.category)}
      category={folder.category}
      path=""
      onOpen={onOpen}
    />
  );
}

/** A folder that folds, with everything in it */
function Branch({
  name,
  entries,
  open = false,
  onShow,
  category,
  path,
  onOpen,
}: {
  name: string;
  entries: FileEntry[];
  open?: boolean;
  onShow: () => void;
  category: Category;
  path: string;
  onOpen: Open;
}) {
  const count = filesIn(entries);
  const size = entries.reduce((sum, e) => sum + sizeOf(e), 0);
  return (
    <details open={open} className="group/branch">
      <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-xl px-1.5 hover:bg-white/5 focus-visible:outline-2 focus-visible:outline-[var(--yellow)] [&::-webkit-details-marker]:hidden">
        <ChevronRight size={15} strokeWidth={3} className="shrink-0 text-[var(--muted)] transition-transform [[open]>summary>&]:rotate-90" />
        <Folder size={18} strokeWidth={2.5} className="shrink-0 fill-[var(--yellow)]/25 text-[var(--yellow)]" />
        <span className="min-w-0 flex-1 truncate text-[14px] font-extrabold">{name}</span>
        <span className="shrink-0 text-[12px] font-semibold tabular-nums text-[var(--muted)]">
          {count ? `${count} file${count === 1 ? "" : "s"} · ${formatBytes(size)}` : "Empty"}
        </span>
        <button
          className="pp-btn is-icon"
          title="Open this folder"
          aria-label={`Open the ${name} folder`}
          onClick={(e) => {
            e.preventDefault();
            onShow();
          }}
        >
          <FolderOpen size={15} strokeWidth={2.5} />
        </button>
      </summary>
      <ul className="mb-2 ml-[13px] border-l-2 border-white/10 pl-3">
        {entries.map((entry) => {
          const at = path ? `${path}/${entry.name}` : entry.name;
          return (
            <li key={entry.name}>
              {entry.dir ? (
                <Branch name={entry.name} entries={entry.children ?? []} onShow={() => onOpen(category, at)} category={category} path={at} onOpen={onOpen} />
              ) : (
                <div className="flex min-h-12 items-center gap-2 rounded-xl px-1.5 hover:bg-white/5">
                  <button
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-[var(--yellow)]"
                    title={`Play ${entry.name}`}
                    onClick={() => onOpen(category, at)}
                  >
                    {category === "music" ? (
                      <Music2 size={17} strokeWidth={2.5} className="shrink-0 text-[var(--pink)]" />
                    ) : (
                      <Film size={17} strokeWidth={2.5} className="shrink-0 text-[var(--teal)]" />
                    )}
                    <span className="min-w-0">
                      <span className="line-clamp-2 text-[13px] font-bold leading-snug [overflow-wrap:anywhere]">{entry.name}</span>
                      <span className="text-[11px] font-semibold tabular-nums text-[var(--muted)]">
                        {formatBytes(entry.size)} · {day(entry.modified)}
                      </span>
                    </span>
                  </button>
                  <button className="pp-btn is-icon" title="Show in folder" aria-label={`Show ${entry.name} in its folder`} onClick={() => onOpen(category, at, true)}>
                    <FolderOpen size={15} strokeWidth={2.5} />
                  </button>
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </details>
  );
}
