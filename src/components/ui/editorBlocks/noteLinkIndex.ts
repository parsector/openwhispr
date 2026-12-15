/**
 * a small cache of the user's notes for [[note links]]:
 * resolving a title to a note, the [[ picker, and backlinks. Reads through the
 * renderer's existing note IPC (signed-out and signed-in scopes alike).
 */
import { normalizeNoteTitle as norm } from "../../../helpers/noteLinks.js";
import type { NoteIndexRow, NoteIndexCursor } from "../../../types/electron";

export interface IndexedNote {
  id: number;
  title: string;
  targets: string[];
  updatedAt: string;
}

let notes: IndexedNote[] = [];
let loadedAt = 0;
let inflight: Promise<IndexedNote[]> | null = null;
let generation = 0;
let watching = false;
let status: "loading" | "ready" | "failed" = "loading";
const listeners = new Set<() => void>();

export function noteIndexStatus() {
  return status;
}

export function onNotesIndexChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify() {
  listeners.forEach((listener) => listener());
}

// Publish only a complete index. A broken continuation must never look like
// an empty folder or a note with no incoming links.
export async function readNoteIndex(folderId: number | null, cancelled = () => false) {
  if (!watching && window.electronAPI.onDatabaseAccountScopeChanged) {
    watching = true;
    window.electronAPI.onDatabaseAccountScopeChanged(() => {
      generation++;
      notes = [];
      loadedAt = 0;
      inflight = null;
      status = "failed";
      notify();
    });
  }
  const scope = generation;
  const rows = new Map<number, NoteIndexRow>();
  let cursor: NoteIndexCursor | null = null;
  for (;;) {
    const page = await window.electronAPI.getNoteIndexPage(folderId, cursor);
    if (cancelled() || scope !== generation) throw new Error("Note index cancelled");
    for (const row of page.rows) rows.set(row.id, row);
    if (!page.hasMore) return [...rows.values()];
    if (!page.cursor || !page.rows.length || page.cursor.id === cursor?.id) {
      throw new Error("Note index cursor did not advance");
    }
    cursor = page.cursor;
  }
}

export function loadNotes(maxAgeMs = 15000): Promise<IndexedNote[]> {
  if (inflight) return inflight;
  if (status === "ready" && Date.now() - loadedAt < maxAgeMs) return Promise.resolve(notes);
  const scope = generation;
  status = "loading";
  inflight = readNoteIndex(null)
    .then((rows) => {
      if (scope !== generation) return notes;
      notes = rows.map((r) => ({
        id: r.id,
        title: (r.title || "").trim(),
        targets: r.targets,
        updatedAt: r.updated_at || "",
      }));
      loadedAt = Date.now();
      status = "ready";
      return notes;
    })
    .catch(() => {
      if (scope === generation) status = "failed";
      return notes;
    })
    .finally(() => {
      if (scope === generation) {
        inflight = null;
        notify();
      }
    });
  notify();
  return inflight;
}

/** The note a [[title]] points at: exact title match, case-insensitive, newest first. */
export function resolveTitle(title: string): IndexedNote | null {
  const key = norm(title);
  if (!key) return null;
  const matches = notes.filter((n) => norm(n.title) === key);
  matches.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  return matches[0] ?? null;
}

/** Picker results: titles containing every word of the query, best first. */
export function searchTitles(query: string): IndexedNote[] {
  const words = norm(query).split(" ").filter(Boolean);
  const titled = notes.filter((n) => n.title);
  if (!words.length) {
    return [...titled].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).slice(0, 8);
  }
  return titled
    .filter((n) => words.every((w) => norm(n.title).includes(w)))
    .sort((a, b) => {
      const q = norm(query);
      const rank = (n: IndexedNote) =>
        norm(n.title) === q ? 0 : norm(n.title).startsWith(q) ? 1 : 2;
      return rank(a) - rank(b) || (a.updatedAt < b.updatedAt ? 1 : -1);
    })
    .slice(0, 8);
}

/** Notes whose body or AI summary links to this title (either saved form). */
export function backlinksTo(title: string, selfId: number | null): IndexedNote[] {
  const key = norm(title);
  if (!key) return [];
  return notes.filter((n) => n.id !== selfId && n.targets.includes(key));
}

export function openNote(id: number) {
  void window.electronAPI.agentOpenNote?.(id);
}
