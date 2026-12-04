import { create } from "zustand";

type Snapshot = Awaited<ReturnType<Window["electronAPI"]["noteUnreadState"]>>;
type ReadState = Omit<Snapshot, "noteIds"> & { noteIds: Set<number> };
const empty = (): ReadState => ({
  noteIds: new Set(),
  notes: 0,
  routines: 0,
  byRoutine: {},
  byFolder: {},
});

export const useNoteReadStore = create<ReadState>(() => empty());
let generation = 0;
let scheduled: Promise<void> | null = null;

// Folder/list mutations and routine notifications can arrive in the same
// turn. Coalesce them, and reject responses from before an account change.
export function refreshNoteReads(): Promise<void> {
  if (!window.electronAPI?.noteUnreadState) return Promise.resolve();
  if (scheduled) return scheduled;
  const request = ++generation;
  scheduled = Promise.resolve().then(async () => {
    scheduled = null;
    try {
      const snapshot = await window.electronAPI.noteUnreadState();
      if (request === generation)
        useNoteReadStore.setState({ ...snapshot, noteIds: new Set(snapshot.noteIds) });
    } catch (error) {
      console.error("Could not refresh note read state", error);
    }
  });
  return scheduled;
}

export function resetNoteReads(): void {
  generation++;
  scheduled = null;
  useNoteReadStore.setState(empty());
}

export function subscribeNoteReads(): () => void {
  void refreshNoteReads();
  const refresh = () => void refreshNoteReads();
  const api = window.electronAPI;
  const disposers = [
    // Main broadcasts this after changing the database's visible account.
    // Invalidate pending responses before querying the newly applied scope.
    api.onDatabaseAccountScopeChanged?.(() => {
      resetNoteReads();
      refresh();
    }),
    api.onRoutinesUpdated?.(refresh),
    api.onNoteAdded?.(refresh),
    api.onNoteDeleted?.(refresh),
    // Editing an already-read note cannot affect any unread count.
    api.onNoteUpdated?.((note) => {
      if (useNoteReadStore.getState().noteIds.has(note.id)) refresh();
    }),
    api.onNoteSynced?.((note) => {
      if (useNoteReadStore.getState().noteIds.has(note.id)) refresh();
    }),
    api.onFolderSynced?.(refresh),
    api.onFolderDeleted?.(refresh),
    api.onSpaceSynced?.(refresh),
    api.onSpacePurged?.(refresh),
  ];
  return () => disposers.forEach((dispose) => dispose?.());
}

export function useNoteUnread(id: number): boolean {
  return useNoteReadStore((state) => state.noteIds.has(id));
}
