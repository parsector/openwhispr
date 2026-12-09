import { create } from "zustand";
import type { Commitment, CommitmentProposal } from "../types/electron";
import { isUnread } from "../helpers/commitments/unread";

const ARCHIVE_KEY = "todos-show-archived";
function savedArchivePreference(): boolean {
  try {
    return localStorage.getItem(ARCHIVE_KEY) === "true";
  } catch {
    return false;
  }
}

type TodosState = {
  rows: Commitment[];
  proposals: CommitmentProposal[];
  overdueCount: number;
  unreadCount: number;
  markSeen: (id: string) => Promise<boolean>;
  showArchived: boolean;
  loading: boolean;
  error: string | null;
  filter: { kind: "note" | "person"; value: string; email?: string | null } | null;
  composerRequestAt: number;
  requestComposer: () => void;
  setFilter: (filter: TodosState["filter"]) => void;
  refresh: () => Promise<void>;
  setShowArchived: (show: boolean) => void;
};

export const useTodosStore = create<TodosState>((set, get) => {
  let generation = 0;
  const pendingSeen = new Map<string, Promise<boolean>>();
  return {
    rows: [],
    proposals: [],
    overdueCount: 0,
    unreadCount: 0,
    markSeen: (id) => {
      const pending = pendingSeen.get(id);
      if (pending) return pending;
      const row = get().rows.find((row) => row.id === id);
      if (!row) return Promise.resolve(false);
      if (!isUnread(row)) return Promise.resolve(true);
      const request = Promise.resolve().then(async () => {
        try {
          const updated = await window.electronAPI.commitmentsUpdate(id, {
            seen_at: new Date().toISOString(),
          });
          if (!updated?.seen_at) throw new Error("Todo read receipt was not saved");
          set((state) => {
            const rows = state.rows.map((row) =>
              row.id === id ? { ...row, seen_at: updated.seen_at } : row
            );
            return { rows, unreadCount: rows.filter(isUnread).length, loading: false };
          });
          return true;
        } catch (error) {
          console.error("Could not mark todo seen", error);
          return false;
        } finally {
          pendingSeen.delete(id);
        }
      });
      pendingSeen.set(id, request);
      return request;
    },
    showArchived: savedArchivePreference(),
    loading: false,
    error: null,
    filter: null,
    composerRequestAt: 0,
    requestComposer: () => set({ composerRequestAt: Date.now() }),
    setFilter: (filter) => set({ filter }),
    refresh: async () => {
      const request = ++generation;
      set({ loading: true });
      try {
        const [snapshot, proposals, overdueCount] = await Promise.all([
          window.electronAPI.commitmentsList(get().showArchived),
          window.electronAPI.commitmentsProposalsList(),
          window.electronAPI.commitmentsOverdueCount(),
        ]);
        if (request === generation) {
          // A refresh started before a dwell write may resolve after it. Read
          // receipts are permanent, so an older snapshot cannot clear them.
          const seen = new Map(
            get()
              .rows.filter((row) => row.seen_at)
              .map((row) => [row.id, row.seen_at])
          );
          const rows = snapshot.map((row) =>
            seen.has(row.id) ? { ...row, seen_at: seen.get(row.id)! } : row
          );
          set({
            rows,
            proposals,
            overdueCount,
            unreadCount: rows.filter(isUnread).length,
            loading: false,
            error: null,
          });
        }
      } catch (error) {
        if (request === generation)
          set({ loading: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
    setShowArchived: (show) => {
      try {
        localStorage.setItem(ARCHIVE_KEY, String(show));
      } catch {
        /* unavailable */
      }
      set({ showArchived: show });
      void get().refresh();
    },
  };
});
