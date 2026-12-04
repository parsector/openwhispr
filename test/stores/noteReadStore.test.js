const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const snapshot = (id) => ({
  noteIds: [id],
  notes: 1,
  routines: 1,
  byRoutine: { routine: 1 },
  byFolder: { 10: 1 },
});
async function fixture(t) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-note-reads-" });
  return vite.ssrLoadModule("/stores/noteReadStore.ts");
}

test("unread cache coalesces same-turn changes and discards older snapshots", async (t) => {
  const store = await fixture(t);
  const requests = [];
  globalThis.window.electronAPI.noteUnreadState = () => {
    const request = Promise.withResolvers();
    requests.push(request);
    return request.promise;
  };
  const first = store.refreshNoteReads();
  assert.equal(first, store.refreshNoteReads());
  await Promise.resolve();
  assert.equal(requests.length, 1);
  const second = store.refreshNoteReads();
  await Promise.resolve();
  requests[1].resolve(snapshot(2));
  await second;
  requests[0].resolve(snapshot(1));
  await first;
  assert.deepEqual([...store.useNoteReadStore.getState().noteIds], [2]);
});

test("account reset clears badges immediately and rejects in-flight reads", async (t) => {
  const store = await fixture(t);
  store.useNoteReadStore.setState({ ...snapshot(1), noteIds: new Set([1]) });
  const response = Promise.withResolvers();
  globalThis.window.electronAPI.noteUnreadState = () => response.promise;
  const pending = store.refreshNoteReads();
  await Promise.resolve();
  store.resetNoteReads();
  assert.equal(store.useNoteReadStore.getState().notes, 0);
  response.resolve(snapshot(2));
  await pending;
  assert.deepEqual([...store.useNoteReadStore.getState().noteIds], []);
});

test("data notifications refresh once; reading the cache and editing read notes never queries", async (t) => {
  const store = await fixture(t);
  const listeners = {};
  let queries = 0;
  let disposed = 0;
  for (const name of [
    "onRoutinesUpdated",
    "onNoteAdded",
    "onNoteDeleted",
    "onNoteUpdated",
    "onNoteSynced",
    "onFolderSynced",
  ]) {
    globalThis.window.electronAPI[name] = (listener) => {
      listeners[name] = listener;
      return () => {
        disposed++;
      };
    };
  }
  globalThis.window.electronAPI.noteUnreadState = async () => {
    queries++;
    return snapshot(1);
  };
  const unsubscribe = store.subscribeNoteReads();
  await store.refreshNoteReads();
  assert.equal(queries, 1);
  for (let i = 0; i < 100; i++) store.useNoteReadStore.getState().noteIds.has(1);
  listeners.onNoteUpdated({ id: 2 });
  listeners.onNoteSynced({ id: 2 });
  await Promise.resolve();
  assert.equal(queries, 1);
  listeners.onRoutinesUpdated();
  listeners.onNoteUpdated({ id: 1 });
  listeners.onNoteDeleted({ id: 1 });
  await store.refreshNoteReads();
  assert.equal(queries, 2);
  unsubscribe();
  assert.equal(disposed, 6);
});
