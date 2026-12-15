const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { serialize } = require("node:v8");
const { createDb } = require("./harness/db");
const {
  rendererIpcMain,
  speakerRendererPayload,
} = require("../../src/helpers/speakerRendererPayload");

const budget = 256 * 1024;

// Run the actual preload against the note handlers, measuring the main-side
// reply before any reassembly. No Electron binary or multi-GB allocation.
function bridge(db) {
  const handlers = new Map();
  const ipc = rendererIpcMain({ handle: (name, fn) => handlers.set(name, fn) });
  const file = path.resolve(__dirname, "../../src/helpers/ipcHandlers.js");
  const source = fs.readFileSync(file, "utf8");
  const registrations = source.match(
    / {4}ipcMain.handle\("db-get-(?:note|notes|space-notes|note-index|note-chunk|pending-notes|pending-note-deletes)",[\s\S]*?\n {4}\}?\);/g
  );
  Function("ipcMain", "require", "SYNC_NOTE_QUEUES", registrations.join("\n")).call(
    { databaseManager: db },
    ipc,
    require("node:module").createRequire(file),
    new Set([undefined, null, "team", "syncable", "private"])
  );
  const event = { sender: {} };
  const replies = [];
  let api;
  const electron = {
    contextBridge: { exposeInMainWorld: (_, value) => (api = value) },
    ipcRenderer: {
      on() {},
      async invoke(channel, ...args) {
        const reply = await handlers.get(channel)(event, ...args);
        replies.push({ channel, bytes: serialize(reply).length });
        return reply;
      },
    },
  };
  vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, "../../preload.js"), "utf8"), {
    require: () => electron,
    process,
  });
  return { api, replies };
}

function seed(db, count) {
  const folderId = db.createFolder("Fixture folder").folder.id;
  const first = db.saveNote("Weekly", "Body", "personal", null, null, folderId).note;
  const transcript = JSON.stringify({
    rows: Array.from({ length: 10 }, (_, i) => ({
      text: "Weekly meeting",
      timestamp: i * 4000,
      wordTimings: [{ word: "Weekly", start: i }],
      speakerDecision: { profileFingerprints: Array(4).fill("a".repeat(64)) },
    })),
  });
  const insert = db.db.prepare(`INSERT INTO notes
    (title, content, enhanced_content, transcript, participants, speaker_action_log, folder_id,
     space_id, client_note_id, sync_status, updated_at)
    VALUES (?, ?, ?, ?, '["Alice"]', '[{"action":"rename"}]', ?, ?, ?, 'pending', '2026-01-01')`);
  db.db.prepare("DELETE FROM notes WHERE id = ?").run(first.id);
  db.db.transaction(() => {
    for (let i = 0; i < count; i++) {
      insert.run(
        "Weekly " + i + "界".repeat(1600),
        "x".repeat(2048),
        "y".repeat(2048) + "[[Target]]",
        transcript,
        first.folder_id,
        first.space_id,
        "fixture-" + i
      );
    }
  })();
  return first.folder_id;
}

test("2,000 rich notes stay within the encoded link budget, including the envelope", async (t) => {
  const db = createDb(t);
  if (!db) return;
  seed(db, 2000);
  const { api, replies } = bridge(db);
  const before = serialize(speakerRendererPayload(db.getNotes(null, 2000))).length;
  const seen = new Set();
  let cursor = null;
  do {
    const page = await api.getNoteIndexPage(null, cursor);
    const bytes = serialize(page).length;
    assert.ok(bytes <= budget, `encoded page ${bytes} > ${budget}`);
    assert.ok(page.rows.length > 0 && page.rows.length <= 100);
    for (const row of page.rows) {
      assert.deepEqual(Object.keys(row).sort(), ["id", "targets", "title", "updated_at"]);
      assert.deepEqual(row.targets, ["target"]);
      seen.add(row.id);
    }
    cursor = page.hasMore ? page.cursor : null;
  } while (cursor);
  const peak = Math.max(...replies.map((r) => r.bytes));
  console.log({ before, first: replies[0].bytes, peak, pages: replies.length });
  assert.ok(peak <= budget, `encoded reply ${peak} > ${budget}`);
  assert.equal(seen.size, 2000);
});

test("folder pages are capped, scoped and stable across ties", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = seed(db, 206);
  db.db.exec("UPDATE notes SET title = 'Meeting'");
  db.db.exec("UPDATE notes SET account_id = 'other' WHERE id = 2");
  db.db.exec("UPDATE notes SET deleted_at = CURRENT_TIMESTAMP WHERE id = 3");
  db.saveNote("Elsewhere", "Body");
  const { api, replies } = bridge(db);
  let cursor = null;
  const ids = [];
  do {
    const page = await api.getNoteIndexPage(folder, cursor);
    for (const row of page.rows) {
      assert.deepEqual(Object.keys(row).sort(), ["id", "title", "updated_at"]);
      ids.push(row.id);
    }
    cursor = page.cursor;
  } while (cursor);
  assert.equal(replies.length, 3);
  assert.deepEqual(
    ids,
    Array.from({ length: 204 }, (_, i) => 207 - i)
  );
  assert.ok(replies.every(({ bytes }) => bytes <= budget));
  assert.equal((await api.getNotes(null, -1, folder)).length, 100);
});

test("one oversized Unicode note opens losslessly and links at the very end survive", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const body = "界".repeat(5 * 1024 * 1024) + String.raw`\[\[ Team   \_A\_ \]\] [[End]]`;
  const title = "🚀".repeat(90000);
  const note = db.saveNote(title, body).note;
  db.db
    .prepare("UPDATE notes SET enhanced_content = ? WHERE id = ?")
    .run("[[Team _A_]] [[Related]] [[Citation]](https://example.org)", note.id);
  const { api, replies } = bridge(db);
  const page = await api.getNoteIndexPage(null, null);
  assert.equal(page.rows[0].title, title);
  assert.deepEqual([...page.rows[0].targets], ["team _a_", "end", "related"]);
  assert.ok(replies.every(({ bytes }) => bytes <= budget));
  const loaded = await api.getNote(note.id);
  assert.equal(loaded.content, body);
  assert.equal(loaded.title, title);
  assert.equal((await api.getNotes(null, 50))[0].content, body);
  assert.ok(replies.every(({ bytes }) => bytes <= 8 * 1024 * 1024));
  await api.getNote(note.id);
  const { getUserDataDir } = require("./harness/electronStub");
  const log = fs.readFileSync(path.join(getUserDataDir(), "logs/note-ipc.log"), "utf8");
  assert.equal(log.match(/db-get-note rows=1 bytes=\d+/g)?.length, 1);
  assert.match(log, /db-get-notes rows=1 bytes=\d+/);
  assert.doesNotMatch(log, /🚀|Team|Related/);

  // Mount the real backlink bar using the chunked main/preload response.
  const { installBrowserGlobals, installHostDom } = require("../lib/rendererTestHarness");
  const React = require("react");
  installBrowserGlobals(t, { window: { electronAPI: api }, globals: { React } });
  const host = installHostDom(t);
  const root = require("react-dom/client").createRoot(host);
  const { NoteBacklinks } = require("../../src/components/ui/editorBlocks/NoteBacklinks.tsx");
  try {
    await React.act(async () =>
      root.render(React.createElement(NoteBacklinks, { title: "End", noteId: 99 }))
    );
    assert.equal(host.querySelector("button")?.textContent.length, title.length);
  } finally {
    await React.act(async () => root.unmount());
  }
});

test("pending and delete replies project only queue fields and advance past acknowledged IDs", async (t) => {
  const db = createDb(t);
  if (!db) return;
  seed(db, 212);
  db.db
    .exec(`UPDATE notes SET sync_status = 'error', cloud_create_pending = transcript WHERE id = 2;
    UPDATE notes SET sync_status = 'folder_link_pending' WHERE id = 3;
    UPDATE notes SET deleted_at = CURRENT_TIMESTAMP, cloud_id = 'cloud-' || id WHERE id > 107;`);
  const { api, replies } = bridge(db);
  const first = db.getPendingNotes(null, 0);
  assert.equal(first.rows.length, 100);
  assert.equal(first.rows[0].cloud_create_pending, 1);
  assert.equal(first.rows[1].cloud_create_pending, 0);
  db.db.prepare("UPDATE notes SET sync_status = 'synced' WHERE id <= ?").run(first.cursor);
  const tail = db.getPendingNotes(null, first.cursor);
  assert.equal(tail.rows.length, 6);
  assert.equal(tail.rows[0].id, first.cursor + 1);
  db.db.prepare("UPDATE notes SET sync_status = 'pending' WHERE sync_status = 'synced'").run();
  const pending = await api.getPendingNotes();
  const deletes = await api.getPendingNoteDeletes();
  assert.equal(pending.length, 106);
  assert.equal(deletes.length, 106);
  assert.equal(replies.length, 4);
  assert.ok(replies.every(({ bytes }) => bytes <= budget));
  for (const row of [...pending, ...deletes]) {
    for (const field of [
      "transcript",
      "content",
      "enhanced_content",
      "participants",
      "speaker_action_log",
    ]) {
      assert.ok(!(field in row), field);
    }
  }
  assert.deepEqual(Object.keys(deletes[0]).sort(), ["client_note_id", "cloud_id", "id", "title"]);
  assert.equal((await api.getPendingNotes("team")).length, 0);
});
