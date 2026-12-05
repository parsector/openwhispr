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
let scheduled: { promise: Promise<void>; started: boolean; dirty: boolean } | null = null;

// The parent supplies this callback; the editor only reports committed content.
export function acknowledgeNoteContentCommitted(noteId: number): void {
  void window.electronAPI?.markRoutineSeen?.(noteId);
}

// Folder/list mutations and routine notifications can arrive in the same
// turn. Coalesce them, and reject responses from before an account change.
export function refreshNoteReads(): Promise<void> {
  if (!window.electronAPI?.noteUnreadState) return Promise.resolve();
  if (scheduled) {
    if (scheduled.started) scheduled.dirty = true;
    return scheduled.promise;
  }
  const request = ++generation;
  const batch = { promise: Promise.resolve(), started: false, dirty: false };
  scheduled = batch;
  batch.promise = Promise.resolve()
    .then(async () => {
      do {
        batch.started = true;
        batch.dirty = false;
        try {
          const snapshot = await window.electronAPI.noteUnreadState();
          if (request === generation && !batch.dirty)
            useNoteReadStore.setState({ ...snapshot, noteIds: new Set(snapshot.noteIds) });
        } catch (error) {
          console.error("Could not refresh note read state", error);
        }
      } while (batch.dirty && request === generation);
    })
    .finally(() => {
      if (scheduled === batch) scheduled = null;
    });
  return batch.promise;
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
    api.onNoteRestored?.(refresh),
    // Editing an already-read note cannot affect any unread count.
    api.onNoteUpdated?.((note) => {
      if (useNoteReadStore.getState().noteIds.has(note.id)) refresh();
    }),
    // An uncached ID can be an unread row made visible again by a cloud
    // update. Absence from the snapshot never establishes a read receipt.
    api.onNoteSynced?.(refresh),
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
