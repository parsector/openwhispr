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
    "onFolderDeleted",
    "onSpaceSynced",
    "onSpacePurged",
    "onDatabaseAccountScopeChanged",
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
  assert.equal(disposed, 10);
});

test("database scope changes invalidate pending reads; folder changes refresh all rollups together", async (t) => {
  const store = await fixture(t);
  let scopeChanged;
  let folderDeleted;
  globalThis.window.electronAPI.onDatabaseAccountScopeChanged = (listener) => {
    scopeChanged = listener;
    return () => {};
  };
  globalThis.window.electronAPI.onFolderDeleted = (listener) => {
    folderDeleted = listener;
    return () => {};
  };
  let queries = 0;
  globalThis.window.electronAPI.noteUnreadState = async () => {
    queries++;
    return snapshot(1);
  };
  const unsubscribe = store.subscribeNoteReads();
  await store.refreshNoteReads();
  assert.equal(queries, 1);
  const old = Promise.withResolvers();
  globalThis.window.electronAPI.noteUnreadState = () => old.promise;
  const pending = store.refreshNoteReads();
  await Promise.resolve();
  globalThis.window.electronAPI.noteUnreadState = async () => {
    queries++;
    return snapshot(2);
  };
  scopeChanged({ accountId: "new", visibleAccountId: "new" });
  assert.equal(store.useNoteReadStore.getState().notes, 0);
  await store.refreshNoteReads();
  assert.equal(queries, 2);
  old.resolve(snapshot(1));
  await pending;
  assert.deepEqual([...store.useNoteReadStore.getState().noteIds], [2]);
  folderDeleted({ id: 10 });
  await store.refreshNoteReads();
  assert.equal(queries, 3);
  assert.equal(store.useNoteReadStore.getState().byFolder[10], 1);
  unsubscribe();
});
