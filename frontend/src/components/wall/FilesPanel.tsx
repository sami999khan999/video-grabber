"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ClipboardPaste, Copy, Ellipsis, ExternalLink, Film, Folder, FolderOpen, FolderPlus, Loader2, Move, Music2, Pencil, Play, SquareCheck, Trash2, X } from "lucide-react";
import { Category, DownloadFolder, FileChange, FileEntry, FilePlace, formatBytes, videoApi } from "@/lib/api";
import { isPlayable } from "./Player";

// --- describing files -------------------------------------------------------------------

const sizeOf = (entries: FileEntry[]): number => entries.reduce((sum, e) => sum + (e.dir ? sizeOf(e.children ?? []) : e.size), 0);
const countOf = (entries: FileEntry[]): number => entries.reduce((sum, e) => sum + (e.dir ? countOf(e.children ?? []) : 1), 0);
const summary = (entries: FileEntry[]) => {
  const count = countOf(entries);
  if (count) return `${count} file${count === 1 ? "" : "s"}, ${formatBytes(sizeOf(entries))}`;
  return entries.length ? `${entries.length} empty folder${entries.length === 1 ? "" : "s"}` : "Empty";
};

const splitPath = (path: string) => {
  const at = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return [path.slice(0, at), path.slice(at + 1)];
};

/** "Film.mp4" → ["Film", ".mp4"] */
const splitName = (entry: FileEntry) => {
  const at = entry.dir ? -1 : entry.name.lastIndexOf(".");
  return at > 0 ? [entry.name.slice(0, at), entry.name.slice(at)] : [entry.name, ""];
};

const day = (seconds: number) => {
  const date = new Date(seconds * 1000);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return "Yesterday";
  return date.toLocaleDateString([], { month: "short", day: "numeric", year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
};

const SORTS = {
  newest: { label: "Newest", by: (a: FileEntry, b: FileEntry) => b.modified - a.modified },
  name: { label: "Name", by: (a: FileEntry, b: FileEntry) => a.name.localeCompare(b.name, undefined, { numeric: true }) },
  size: { label: "Size", by: (a: FileEntry, b: FileEntry) => sizeOf([b]) - sizeOf([a]) },
};
type Sort = keyof typeof SORTS;

const keyOf = (p: FilePlace) => `${p.category}:${p.path}`;
const placeOf = (key: string): FilePlace => {
  const at = key.indexOf(":");
  return { category: key.slice(0, at) as Category, path: key.slice(at + 1) };
};
const within = (place: FilePlace, name: string): FilePlace => ({ ...place, path: place.path ? `${place.path}/${name}` : name });
const parentOf = (place: FilePlace): FilePlace => ({ ...place, path: place.path.slice(0, Math.max(0, place.path.lastIndexOf("/"))) });
/** What's in a folder that goes too needn't go by itself */
const outermost = (items: FilePlace[]) => items.filter((p) => !items.some((o) => o.category === p.category && p.path.startsWith(`${o.path}/`)));
const things = (count: number) => `${count} item${count === 1 ? "" : "s"}`;

// --- what every row can reach -----------------------------------------------------------

interface Menu {
  x: number;
  y: number;
  place: FilePlace;
  /** Missing for the download folder itself */
  entry?: FileEntry;
}

interface Files {
  sort: Sort;
  selected: Set<string>;
  toggleSelected: (place: FilePlace) => void;
  folded: Set<string>;
  toggleFolded: (place: FilePlace) => void;
  renaming: string | null;
  rename: (place: FilePlace, name: string | null) => void;
  /** Cut or copied, waiting for a folder */
  held: { items: FilePlace[]; action: "move" | "copy" } | null;
  putInto: (place: FilePlace) => void;
  openMenu: (menu: Menu) => void;
  open: (place: FilePlace, reveal?: boolean) => void;
  play: (place: FilePlace) => void;
  newFolder: (place: FilePlace) => void;
  drag: (place: FilePlace | null) => void;
  dropInto: (place: FilePlace) => void;
  dragging: boolean;
}

const FilesContext = createContext<Files | null>(null);
const useFiles = () => useContext(FilesContext)!;

/** Lets a folder take what's dragged onto it */
function useDropTarget(place: FilePlace) {
  const { dragging, dropInto } = useFiles();
  const [over, setOver] = useState(false);
  return {
    over: over && dragging,
    handlers: {
      onDragOver: (e: React.DragEvent) => {
        if (!dragging) return;
        e.preventDefault();
        e.stopPropagation();
        setOver(true);
      },
      onDragLeave: (e: React.DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false);
      },
      onDrop: (e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setOver(false);
        dropInto(place);
      },
    },
  };
}

// --- the panel --------------------------------------------------------------------------

interface FilesPanelProps {
  /** How many downloads are done: a new one means new files */
  saved: number;
  onError: (message: string | null) => void;
  /** Into the app's own player */
  onPlay: (place: FilePlace) => void;
}

/** The desktop app's Saved view: the download folders as they are on disk, and everything to keep them tidy. */
export function FilesPanel({ saved, onError, onPlay }: FilesPanelProps) {
  const queryClient = useQueryClient();
  const { data, error } = useQuery({ queryKey: ["files", saved], queryFn: videoApi.files, refetchInterval: 10_000, placeholderData: (previous) => previous });
  const [sort, setSort] = useState<Sort>("newest");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Folders turned from how they start: download folders open, the ones inside closed
  const [folded, setFolded] = useState<Set<string>>(new Set());
  const [renaming, setRenaming] = useState<string | null>(null);
  const [held, setHeld] = useState<Files["held"]>(null);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [dragged, setDragged] = useState<FilePlace[] | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async <T,>(action: Promise<T>) => {
    try {
      const result = await action;
      onError(null);
      return result;
    } catch (err) {
      onError((err as Error).message);
      return null;
    }
  };

  const change = async (what: FileChange) => {
    setBusy(true);
    const result = await run(videoApi.changeFiles(what));
    await queryClient.invalidateQueries({ queryKey: ["files"] });
    setBusy(false);
    return result;
  };

  const toggle = (set: typeof setSelected) => (place: FilePlace) =>
    set((current) => {
      const next = new Set(current);
      if (!next.delete(keyOf(place))) next.add(keyOf(place));
      return next;
    });

  /** The selection when the item is part of it, or else the item alone */
  const targets = (place: FilePlace) => (selected.has(keyOf(place)) ? [...selected].map(placeOf) : [place]);
  const clear = () => setSelected(new Set());
  const hold = (items: FilePlace[], action: "move" | "copy") => {
    setHeld({ items: outermost(items), action });
    clear();
  };
  const trash = (items: FilePlace[]) => {
    clear();
    setHeld(null);
    change({ action: "trash", items: outermost(items) });
  };

  const files: Files = {
    sort,
    selected,
    toggleSelected: toggle(setSelected),
    folded,
    toggleFolded: toggle(setFolded),
    renaming,
    rename: async (place, name) => {
      setRenaming(null);
      if (name && name !== splitPath(`/${place.path}`)[1]) {
        clear();
        await change({ action: "rename", item: place, name });
      }
    },
    held,
    putInto: (to) => {
      if (!held) return;
      setHeld(null);
      change({ ...held, to });
    },
    openMenu: setMenu,
    open: (place, reveal) => run(place.path ? videoApi.openFile(place.category, place.path, reveal) : videoApi.openFolder(place.category)),
    play: (place) => (isPlayable(place.path) ? onPlay(place) : files.open(place)),
    newFolder: async (at) => {
      const made = await change({ action: "folder", at, name: "New folder" });
      if (!made?.name) return;
      if (at.path) setFolded((s) => new Set([...s, keyOf(at)]));
      else setFolded((s) => new Set([...s].filter((k) => k !== keyOf(at))));
      setRenaming(keyOf(within(at, made.name)));
    },
    drag: (place) => setDragged(place && outermost(targets(place))),
    dragging: !!dragged,
    dropInto: (to) => {
      if (!dragged) return;
      setDragged(null);
      clear();
      if (!dragged.some((p) => keyOf(p) === keyOf(to))) change({ action: "move", items: dragged, to });
    },
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("input")) return;
    const key = (e.target as HTMLElement).closest<HTMLElement>("[data-place]")?.dataset.place;
    const focused = key ? placeOf(key) : null;
    const items = focused?.path ? targets(focused) : [...selected].map(placeOf);
    const ctrl = e.ctrlKey || e.metaKey;
    const pressed = e.key.toLowerCase();
    if (pressed === "escape") {
      clear();
      setHeld(null);
    } else if (pressed === "delete" && items.length) trash(items);
    else if (pressed === "f2" && items.length === 1) setRenaming(keyOf(items[0]));
    else if (ctrl && pressed === "c" && items.length) hold(items, "copy");
    else if (ctrl && pressed === "x" && items.length) hold(items, "move");
    else if (ctrl && pressed === "v" && held && focused) {
      const isFolder = (e.target as HTMLElement).closest<HTMLElement>("[data-place]")?.dataset.folder;
      files.putInto(isFolder ? focused : parentOf(focused));
    } else return;
    e.preventDefault();
  };

  const folders = data?.folders ?? [];
  // Video and Music usually sit side by side in one folder, which then heads the list
  const parents = new Set(folders.map((f) => splitPath(f.path)[0]));
  const parent = parents.size === 1 ? [...parents][0] : null;

  return (
    <FilesContext.Provider value={files}>
      <div className="flex min-h-0 flex-1 flex-col gap-4" onKeyDown={onKeyDown} onDragEnd={() => setDragged(null)}>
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
          <>
            <div className="flex flex-wrap items-center gap-2 text-[13px] font-semibold text-[var(--muted)]">
              {busy ? <Loader2 size={16} className="shrink-0 animate-spin text-[var(--yellow)]" /> : <FolderOpen size={16} strokeWidth={2.5} className="shrink-0 text-[var(--yellow)]" />}
              <span className="min-w-0 truncate font-extrabold text-[var(--paper)]" title={parent ?? undefined}>
                {parent ? splitPath(parent)[1] || parent : "Your folders"}
              </span>
              <span className="shrink-0 tabular-nums">{summary(folders.flatMap((f) => f.entries))}</span>
              <div className="ml-auto flex shrink-0 gap-0.5 rounded-full bg-black/40 p-0.5" role="group" aria-label="Sort by">
                {(Object.keys(SORTS) as Sort[]).map((s) => (
                  <button
                    key={s}
                    aria-pressed={sort === s}
                    onClick={() => setSort(s)}
                    className="cursor-pointer rounded-full px-2.5 py-1 text-[12px] font-bold hover:text-[var(--paper)] focus-visible:outline-2 focus-visible:outline-[var(--yellow)] aria-pressed:bg-white/15 aria-pressed:text-[var(--paper)]"
                  >
                    {SORTS[s].label}
                  </button>
                ))}
              </div>
            </div>
            <div className="pp-scroll -mx-2 min-h-0 flex-1 space-y-7 overflow-y-auto px-2 pb-2 pt-4">
              {folders.map((folder) => (
                <DownloadFolderCard key={folder.category} folder={folder} />
              ))}
            </div>
          </>
        )}

        {held ? (
          <Bar text={`${held.action === "move" ? "Moving" : "Copying"} ${things(held.items.length)}. Pick a folder.`} onClose={() => setHeld(null)} />
        ) : selected.size > 0 ? (
          <Bar text={`${selected.size} selected`} onClose={clear}>
            <button className="pp-btn is-small !px-3" onClick={() => hold([...selected].map(placeOf), "move")}>
              <Move size={14} strokeWidth={2.75} /> Move
            </button>
            <button className="pp-btn is-small !px-3" onClick={() => hold([...selected].map(placeOf), "copy")}>
              <Copy size={14} strokeWidth={2.75} /> Copy
            </button>
            <button className="pp-btn is-small !px-3" onClick={() => trash([...selected].map(placeOf))}>
              <Trash2 size={14} strokeWidth={2.75} className="text-[var(--red)]" /> Trash
            </button>
          </Bar>
        ) : null}

        {menu && (
          <FileMenu
            menu={menu}
            onClose={() => setMenu(null)}
            onRename={() => setRenaming(keyOf(menu.place))}
            onHold={(action) => hold(targets(menu.place), action)}
            onTrash={() => trash(targets(menu.place))}
          />
        )}
      </div>
    </FilesContext.Provider>
  );
}

function Bar({ text, onClose, children }: { text: string; onClose: () => void; children?: React.ReactNode }) {
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-2 rounded-2xl border-[2.5px] border-[var(--ink)] bg-[var(--ink-3)] p-2 pl-4" role="status">
      <span className="mr-auto text-[13px] font-extrabold">{text}</span>
      {children}
      <button className="pp-btn is-icon" onClick={onClose} aria-label="Cancel" title="Cancel">
        <X size={15} strokeWidth={2.75} />
      </button>
    </div>
  );
}

// --- the menu of a file or folder ---------------------------------------------------------

function FileMenu({ menu, onClose, onRename, onHold, onTrash }: { menu: Menu; onClose: () => void; onRename: () => void; onHold: (action: "move" | "copy") => void; onTrash: () => void }) {
  const files = useFiles();
  const root = useRef<HTMLDivElement>(null);
  const { place, entry } = menu;
  const folder = !entry || entry.dir;

  // Kept inside the window
  useLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    el.style.left = `${Math.max(8, Math.min(menu.x, innerWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(menu.y, innerHeight - el.offsetHeight - 12))}px`;
    el.querySelector("button")?.focus({ preventScroll: true });
  }, [menu]);

  useEffect(() => {
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) onClose();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("wheel", outside, { passive: true });
    window.addEventListener("blur", onClose);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("wheel", outside);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Escape") return onClose();
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const items = [...(root.current?.querySelectorAll("button") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(at + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
  };

  const item = (Icon: typeof Play, text: string, action: () => void, hint?: string) => (
    <button
      role="menuitem"
      className="pp-menu-item !justify-start gap-2.5"
      onClick={() => {
        onClose();
        action();
      }}
    >
      <Icon size={15} strokeWidth={2.5} className="shrink-0" />
      {text}
      {hint && <span className="ml-auto text-[11px] font-semibold text-[var(--muted)]">{hint}</span>}
    </button>
  );

  return createPortal(
    <div ref={root} role="menu" className="pp-menu !fixed !bottom-auto !right-auto !z-50 !w-[220px]" onKeyDown={onKeyDown} onContextMenu={(e) => e.preventDefault()}>
      {entry && !entry.dir && item(Play, "Play", () => files.play(place))}
      {entry && !entry.dir && item(ExternalLink, "Open in your own player", () => files.open(place))}
      {folder && item(FolderOpen, "Open in file manager", () => files.open(place))}
      {entry && item(FolderOpen, "Show in folder", () => files.open(place, true))}
      {folder && item(FolderPlus, "New folder", () => files.newFolder(place))}
      {folder && files.held && item(ClipboardPaste, "Put it here", () => files.putInto(place), "Ctrl V")}
      {entry && (
        <>
          <hr className="mx-2 my-1.5 border-white/10" />
          {item(Pencil, "Rename", onRename, "F2")}
          {item(Move, "Move to…", () => onHold("move"), "Ctrl X")}
          {item(Copy, "Copy to…", () => onHold("copy"), "Ctrl C")}
          {item(SquareCheck, files.selected.has(keyOf(place)) ? "Unselect" : "Select", () => files.toggleSelected(place))}
          <hr className="mx-2 my-1.5 border-white/10" />
          {item(Trash2, "Move to trash", onTrash, "Del")}
        </>
      )}
    </div>,
    document.body,
  );
}

function MenuButton({ place, entry, name }: { place: FilePlace; entry?: FileEntry; name: string }) {
  const { openMenu } = useFiles();
  return (
    <button
      className={`pp-btn is-icon shrink-0 ${entry ? "opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 [@media(hover:none)]:opacity-100" : ""}`}
      title="More"
      aria-label={`More for ${name}`}
      aria-haspopup="menu"
      onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        openMenu({ x: r.right - 220, y: r.bottom + 8, place, entry });
      }}
    >
      <Ellipsis size={16} strokeWidth={3} />
    </button>
  );
}

function PutHere({ place }: { place: FilePlace }) {
  const { putInto } = useFiles();
  return (
    <button className="pp-btn is-small is-yellow shrink-0 !px-3" onClick={() => putInto(place)}>
      Put here
    </button>
  );
}

// --- folders and files --------------------------------------------------------------------

const Arrow = ({ open }: { open: boolean }) => <ChevronDown size={15} strokeWidth={3.25} className={`shrink-0 transition-transform ${open ? "" : "-rotate-90"}`} />;

function DownloadFolderCard({ folder }: { folder: DownloadFolder }) {
  const files = useFiles();
  const place: FilePlace = { category: folder.category, path: "" };
  const { over, handlers } = useDropTarget(place);
  const name = splitPath(folder.path)[1] || folder.path;
  const filled = folder.entries.length > 0;
  const open = filled && !files.folded.has(keyOf(place));
  const Icon = folder.category === "music" ? Music2 : Film;
  return (
    <section className={`pp-folder is-${folder.category} ${open ? "is-open" : ""} ${over ? "is-target" : ""}`} {...handlers}>
      <div
        className="pp-folder-front"
        data-place={keyOf(place)}
        data-folder
        onContextMenu={(e) => {
          e.preventDefault();
          files.openMenu({ x: e.clientX, y: e.clientY, place });
        }}
      >
        <button
          className="flex min-w-0 flex-1 items-center gap-2.5 self-stretch rounded-lg text-left focus-visible:outline-2 focus-visible:outline-[var(--ink)] enabled:cursor-pointer"
          aria-expanded={filled ? open : undefined}
          disabled={!filled}
          title={folder.path}
          onClick={() => files.toggleFolded(place)}
        >
          <Icon size={19} strokeWidth={2.75} className="shrink-0" />
          <span className="min-w-0 truncate text-[17px] font-black">{name}</span>
          {filled && <Arrow open={open} />}
          <span className="ml-auto shrink-0 text-[12px] font-bold tabular-nums">{summary(folder.entries)}</span>
        </button>
        {files.held ? <PutHere place={place} /> : <MenuButton place={place} name={name} />}
      </div>
      {open && <Entries entries={folder.entries} place={place} />}
    </section>
  );
}

function Entries({ entries, place }: { entries: FileEntry[]; place: FilePlace }) {
  const { sort } = useFiles();
  const sorted = [...entries].sort((a, b) => Number(b.dir) - Number(a.dir) || SORTS[sort].by(a, b));
  return (
    <ul className="space-y-0.5 p-1.5">
      {sorted.map((entry) => (
        <li key={entry.name}>
          <EntryRow entry={entry} place={within(place, entry.name)} />
        </li>
      ))}
    </ul>
  );
}

function EntryRow({ entry, place }: { entry: FileEntry; place: FilePlace }) {
  const files = useFiles();
  const { over, handlers } = useDropTarget(place);
  const key = keyOf(place);
  const children = entry.children ?? [];
  const filled = entry.dir && children.length > 0;
  const open = filled && files.folded.has(key);
  const selected = files.selected.has(key);
  const [title, ext] = splitName(entry);
  const moving = files.held?.action === "move" && files.held.items.some((p) => keyOf(p) === key);

  const onClick = (e: React.MouseEvent) => {
    if (e.ctrlKey || e.metaKey || files.selected.size > 0) files.toggleSelected(place);
    else if (filled) files.toggleFolded(place);
    else if (!entry.dir) files.play(place);
  };
  const details = entry.dir ? summary(children) : [ext.slice(1).toUpperCase(), formatBytes(entry.size), day(entry.modified)].filter(Boolean).join(" · ");
  const text = (
    <>
      <span className="flex items-center gap-1.5">
        <span className="line-clamp-2 text-[14px] font-bold leading-snug [overflow-wrap:anywhere]">{title}</span>
        {filled && <Arrow open={open} />}
      </span>
      <span className="mt-0.5 block text-[12px] font-semibold tabular-nums text-[var(--muted)]">{details}</span>
    </>
  );

  return (
    <>
      <div
        data-place={key}
        data-folder={entry.dir || undefined}
        draggable={files.renaming !== key}
        onDragStart={(e) => {
          e.dataTransfer.setData("text/plain", entry.name);
          e.dataTransfer.effectAllowed = "move";
          files.drag(place);
        }}
        {...(entry.dir ? handlers : {})}
        onContextMenu={(e) => {
          e.preventDefault();
          files.openMenu({ x: e.clientX, y: e.clientY, place, entry });
        }}
        className={`pp-file-row group/row flex items-center gap-2 rounded-[14px] pr-2 hover:bg-white/[0.07] focus-within:bg-white/[0.07] ${selected ? "!bg-[var(--yellow)]/20" : ""} ${moving ? "opacity-45" : ""} ${over ? "is-target" : ""}`}
      >
        {files.renaming === key ? (
          <div className="flex min-w-0 flex-1 items-center gap-3 p-1.5">
            <Art entry={entry} place={place} selected={false} />
            <RenameField title={title} onDone={(name) => files.rename(place, name && name + ext)} />
          </div>
        ) : (
          <button
            className={`flex min-w-0 flex-1 items-center gap-3 rounded-[14px] p-1.5 text-left focus-visible:outline-2 focus-visible:outline-[var(--yellow)] ${entry.dir && !filled ? "cursor-default" : "cursor-pointer"}`}
            title={entry.dir ? undefined : `Play ${entry.name}`}
            aria-expanded={filled ? open : undefined}
            aria-pressed={files.selected.size > 0 ? selected : undefined}
            onClick={onClick}
          >
            <Art entry={entry} place={place} selected={selected} />
            <span className="min-w-0">{text}</span>
          </button>
        )}
        {files.held && entry.dir && !moving ? <PutHere place={place} /> : <MenuButton place={place} entry={entry} name={entry.name} />}
      </div>
      {open && (
        <div className="my-1 ml-3 rounded-[14px] bg-black/35">
          <Entries entries={children} place={place} />
        </div>
      )}
    </>
  );
}

/** The picture of a file, or a folder */
function Art({ entry, place, selected }: { entry: FileEntry; place: FilePlace; selected: boolean }) {
  const [failed, setFailed] = useState<string | null>(null);
  const music = place.category === "music";
  const src = videoApi.thumbUrl(place.category, place.path, entry.modified);
  return (
    <span className={`pp-file-art ${music ? "is-square" : ""} ${entry.dir ? "!bg-none !bg-[#0a0c0f]" : ""}`}>
      {entry.dir ? (
        <Folder size={28} strokeWidth={2} className="fill-[var(--yellow)] text-[#8a6500]" />
      ) : (
        <>
          {music ? <Music2 size={22} strokeWidth={2.75} /> : <Film size={22} strokeWidth={2.5} />}
          {failed !== src && (
            // eslint-disable-next-line @next/next/no-img-element -- served by the app itself
            <img src={src} alt="" loading="lazy" draggable={false} onError={() => setFailed(src)} />
          )}
          {!selected && (
            <span className="absolute inset-0 grid place-items-center bg-black/45 opacity-0 transition-opacity group-hover/row:opacity-100">
              <Play size={22} className="fill-[var(--yellow)] text-[var(--yellow)]" />
            </span>
          )}
        </>
      )}
      {selected && (
        <span className="absolute inset-0 grid place-items-center bg-black/50">
          <span className="grid size-7 place-items-center rounded-full bg-[var(--yellow)]">
            <Check size={17} strokeWidth={3.5} />
          </span>
        </span>
      )}
    </span>
  );
}

function RenameField({ title, onDone }: { title: string; onDone: (name: string | null) => void }) {
  const done = useRef(false);
  const finish = (name: string | null) => {
    // Enter also takes the focus away, which would finish it twice
    if (done.current) return;
    done.current = true;
    onDone(name);
  };
  return (
    <input
      autoFocus
      defaultValue={title}
      aria-label="New name"
      spellCheck={false}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => finish(e.currentTarget.value.trim() || null)}
      onKeyDown={(e) => {
        if (e.key === "Enter") finish(e.currentTarget.value.trim() || null);
        if (e.key === "Escape") finish(null);
      }}
      className="min-w-0 flex-1 rounded-lg border-2 border-[var(--yellow)] bg-black/60 px-2.5 py-1.5 text-[14px] font-bold outline-none"
    />
  );
}
