const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./harness/db");
const { RoutineRunner } = require("../../src/helpers/routines/routineRunner");

const receipt = (db, id) => db.db.prepare("SELECT * FROM note_reads WHERE note_id = ?").get(id);
const unreadNote = (db, folderId = null) =>
  db.saveNote("New output", "Body", "personal", null, null, folderId, null, null, {
    unread: true,
  }).note;
function routine(db, name = "Daily brief") {
  const saved = db.saveRoutine({
    name,
    prompt: "Write a brief",
    trigger_config: { schema_version: 1, slots: [{ days: [1], time: "09:00" }] },
    allowed_tools: [],
  });
  assert.equal(saved.success, true, saved.error);
  return saved.routine;
}
function linkRun(db, routineId, noteId, slot) {
  const run = db.claimRoutineRun(routineId, slot, "manual");
  db.updateRoutineRun(run.id, { note_id: noteId, status: "done" });
  return run;
}
function reopen(db) {
  db.db.close();
  db.initDatabase();
}

test("v7 backfills every existing note once and cascades hard deletions", (t) => {
  const db = createDb(t);
  if (!db) return;
  const existing = unreadNote(db);
  const deleted = unreadNote(db);
  db.db.prepare("UPDATE notes SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?").run(deleted.id);
  db.db.exec("DROP TABLE note_reads; PRAGMA user_version = 6");
  const before = Date.now();
  reopen(db);
  assert.equal(db.db.pragma("user_version", { simple: true }), 7);
  for (const note of [existing, deleted]) {
    assert.ok(Date.parse(receipt(db, note.id).read_at) >= before);
  }
  const fresh = unreadNote(db);
  const readAt = receipt(db, existing.id).read_at;
  reopen(db);
  assert.equal(receipt(db, existing.id).read_at, readAt);
  assert.equal(receipt(db, fresh.id), undefined, "startup must not backfill again");
  db.db.prepare("DELETE FROM notes WHERE id = ?").run(existing.id);
  assert.equal(receipt(db, existing.id), undefined);
});

test("read migration backfills during a failed private split without advancing past it", (t) => {
  const db = createDb(t);
  if (!db) return;
  const existing = unreadNote(db);
  db.db.exec("DROP TABLE note_reads; PRAGMA user_version = 5");
  const split = db._splitPrivateSpaceByAccount;
  db._splitPrivateSpaceByAccount = () => {
    throw new Error("injected split failure");
  };
  reopen(db);
  assert.equal(db.db.pragma("user_version", { simple: true }), 5);
  assert.ok(receipt(db, existing.id));
  const fresh = unreadNote(db);
  db._splitPrivateSpaceByAccount = split;
  reopen(db);
  assert.equal(db.db.pragma("user_version", { simple: true }), 7);
  assert.equal(receipt(db, fresh.id), undefined);
});

test("routine output starts unread; opening it writes one immutable receipt", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const saved = routine(db);
  const job = db.claimRoutineRun(saved.id, "manual:unread", "manual");
  const runner = new RoutineRunner({
    database: db,
    infer: async () => ({ text: "A new brief", toolsAvailable: false }),
  });
  const result = await runner.run({
    id: job.id,
    routineId: saved.id,
    model: { mode: "local", provider: "local", model: "test" },
  });
  assert.equal(result.status, "done", result.error);
  assert.equal(receipt(db, result.note.id), undefined);
  assert.equal(db.getNoteUnreadState().routines, 1);
  assert.equal(db.markRoutineNoteSeen(result.note.id), true);
  const read = receipt(db, result.note.id);
  const changes = db.db.prepare("SELECT total_changes() AS n").get().n;
  assert.equal(db.markRoutineNoteSeen(result.note.id), false);
  assert.equal(db.markNoteRead(result.note.id), false);
  assert.equal(db.db.prepare("SELECT total_changes() AS n").get().n, changes);
  assert.deepEqual(receipt(db, result.note.id), read);
  assert.ok(db.getRoutineRuns(saved.id)[0].seen_at);
  assert.equal(db.getNoteUnreadState().notes, 0);
  for (const id of [null, "1", -1, 0, 999999]) assert.equal(db.markNoteRead(id), false);
});

test("ordinary, imported, synced and copied notes start read; sync preserves local unread", (t) => {
  const db = createDb(t);
  if (!db) return;
  for (const type of ["personal", "meeting", "upload"]) {
    const note = db.saveNote(type, "body", type).note;
    assert.ok(receipt(db, note.id));
  }
  const imported = db.importNotes([{ clientNoteId: "imported", title: "Import", content: "" }]);
  assert.equal(imported.imported, 1);
  assert.ok(receipt(db, imported.noteIds[0]));
  const synced = db.upsertNoteFromCloud({
    id: "cloud-read",
    client_note_id: "synced-read",
    title: "Cloud",
    content: "",
    note_type: "personal",
  });
  assert.ok(receipt(db, synced.id));
  const local = unreadNote(db);
  db.upsertNoteFromCloud({
    id: "cloud-local",
    client_note_id: local.client_note_id,
    title: "Echo",
    content: "",
    note_type: "personal",
  });
  assert.equal(receipt(db, local.id), undefined);
  const copy = db.copyNoteToSpace(local.id, db.getPrivateSpaceId());
  assert.ok(receipt(db, copy.id));
});

test("one batched query derives all badges from distinct unread notes in account scope", (t) => {
  const db = createDb(t);
  if (!db) return;
  const a = routine(db);
  const b = routine(db, "Weekly brief");
  const output = unreadNote(db);
  const other = unreadNote(db);
  const read = db.saveNote("Read", "").note;
  const deleted = unreadNote(db);
  linkRun(db, a.id, output.id, "a1");
  linkRun(db, a.id, output.id, "a2");
  linkRun(db, b.id, output.id, "b1");
  linkRun(db, a.id, read.id, "read");
  linkRun(db, a.id, deleted.id, "deleted");
  db.db.prepare("UPDATE notes SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?").run(deleted.id);
  db.db
    .prepare("UPDATE routine_runs SET seen_at = 'already-seen' WHERE note_id = ?")
    .run(output.id);
  const prepare = db.db.prepare.bind(db.db);
  let queries = 0;
  db.db.prepare = (...args) => {
    queries++;
    return prepare(...args);
  };
  const state = db.getNoteUnreadState();
  assert.equal(queries, 1);
  db.db.prepare = prepare;
  assert.deepEqual(
    state.noteIds.sort((a, b) => a - b),
    [output.id, other.id]
  );
  assert.equal(state.notes, 2);
  assert.equal(state.routines, 1);
  assert.deepEqual(state.byRoutine, { [a.id]: 1, [b.id]: 1 });
  assert.ok(state.notes >= state.routines);
  db.markNoteRead(output.id);
  assert.equal(db.getNoteUnreadState().routines, 0);
  assert.equal(db.getNoteUnreadState().notes, 1);
  db.setActiveAccountId("other-account");
  assert.equal(db.getNoteUnreadState().notes, 0);
  assert.equal(db.markNoteRead(other.id), false);
});

test("folder rollups count every stored child beyond the five visible, including routine folders", (t) => {
  const db = createDb(t);
  if (!db) return;
  const saved = routine(db);
  const folder = db.getFolders().find((item) => item.routine_id === saved.id);
  const notes = Array.from({ length: 12 }, () => unreadNote(db, folder.id));
  const normalFolder = db.createFolder("Other").folder;
  unreadNote(db, normalFolder.id);
  db.saveNote("Already read", "", "personal", null, null, folder.id);
  assert.equal(db.getNoteUnreadState().byFolder[folder.id], 12);
  db.markNoteRead(notes[0].id);
  db.db.prepare("UPDATE notes SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?").run(notes[1].id);
  db.db.prepare("UPDATE notes SET folder_id = ? WHERE id = ?").run(normalFolder.id, notes[2].id);
  const state = db.getNoteUnreadState();
  assert.equal(state.byFolder[folder.id], 9);
  assert.equal(state.byFolder[normalFolder.id], 2);
});

for (const retention of ["90 days", "201 runs"]) {
  test(`routine provenance survives ${retention} pruning and routine deletion`, (t) => {
    const db = createDb(t);
    if (!db) return;
    const saved = routine(db);
    const note = unreadNote(db);
    const first = linkRun(db, saved.id, note.id, "first");
    db.updateRoutineRun(first.id, { ended_at: "2000-01-01 00:00:00" });
    if (retention === "201 runs") {
      // Start again with a recent output so only the row-count policy applies.
      const recent = linkRun(db, saved.id, note.id, "recent");
      db.updateRoutineRun(recent.id, { ended_at: new Date().toISOString() });
      for (let i = 0; i < 200; i++) db.claimRoutineRun(saved.id, `later:${i}`, "manual");
    }
    const last = db.claimRoutineRun(saved.id, "last", "manual");
    db.updateRoutineRun(last.id, { ended_at: new Date().toISOString(), status: "done" });
    assert.equal(
      db.db.prepare("SELECT COUNT(*) AS n FROM routine_runs WHERE note_id=?").get(note.id).n,
      0
    );
    assert.equal(db.getNoteUnreadState().routines, 1);
    assert.equal(db.getNoteUnreadState().byRoutine[saved.id], 1);
    assert.equal(db.getRoutineNoteProvenance(note.id).routine_name, saved.name);
    db.deleteRoutine(saved.id);
    assert.equal(db.getNoteUnreadState().routines, 1);
    assert.equal(db.getRoutineNoteProvenance(note.id).routine_name, saved.name);
    reopen(db);
    assert.equal(db.getRoutineNoteProvenance(note.id).routine_name, saved.name);
    db.db.prepare("DELETE FROM notes WHERE id=?").run(note.id);
    assert.equal(
      db.db
        .prepare("SELECT COUNT(*) AS n FROM note_routine_provenance WHERE note_id=?")
        .get(note.id).n,
      0
    );
  });
}

test("unread snapshots use covering account/space index searches, never a notes scan", (t) => {
  const db = createDb(t);
  if (!db) return;
  const prepare = db.db.prepare.bind(db.db);
  for (const account of [null, "account-a"]) {
    db.setActiveAccountId(account);
    let plan;
    db.db.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql.includes("unread AS MATERIALIZED")) {
        plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(account, account, account, account);
      }
      return statement;
    };
    db.getNoteUnreadState();
    db.db.prepare = prepare;
    assert.ok(plan, "capture the real snapshot query plan");
    const detail = plan.map((row) => row.detail).join("\n");
    assert.doesNotMatch(detail, /SCAN notes\b/);
    assert.match(detail, /SEARCH notes USING COVERING INDEX idx_notes_live_account/);
    assert.match(detail, /SEARCH notes USING COVERING INDEX idx_notes_live_space/);
    t.diagnostic(detail);
  }
});

test("v7 upgrade retains existing run provenance once, without changing receipts", (t) => {
  const db = createDb(t);
  if (!db) return;
  const saved = routine(db);
  const note = unreadNote(db);
  linkRun(db, saved.id, note.id, "existing");
  db.db.exec("DROP TABLE note_routine_provenance");
  reopen(db);
  assert.equal(db.getRoutineNoteProvenance(note.id).routine_name, saved.name);
  assert.equal(receipt(db, note.id), undefined);
  assert.equal(db.db.pragma("user_version", { simple: true }), 7);
  db.db.exec("DELETE FROM routine_runs");
  reopen(db);
  assert.equal(db.getNoteUnreadState().routines, 1);
});

test("indexed snapshot agrees with account scope in a large mostly-read library", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = db.getPrivateSpaceId();
  const team = db.db
    .prepare("INSERT INTO spaces(kind, name) VALUES ('team', 'Shared')")
    .run().lastInsertRowid;
  db.db
    .prepare("INSERT INTO space_accounts(space_id, account_id) VALUES (?, 'account-a')")
    .run(team);
  const insert = db.db.prepare(
    "INSERT INTO notes(title, content, space_id, account_id) VALUES ('Existing', '', ?, ?)"
  );
  db.db.transaction(() => {
    for (let i = 0; i < 25000; i++) {
      const id = insert.run(i % 3 ? space : team, i % 2 ? "account-a" : null).lastInsertRowid;
      if (i % 1000) db._insertNoteRead(id);
    }
  })();
  for (const account of [null, "account-a", "account-b"]) {
    db.setActiveAccountId(account);
    const scope = db._accountScopeCondition("notes");
    const expected = db.db
      .prepare(
        `SELECT id FROM notes WHERE deleted_at IS NULL AND ${scope.sql}
      AND NOT EXISTS (SELECT 1 FROM note_reads WHERE note_id=notes.id) ORDER BY id`
      )
      .all(...scope.params)
      .map((row) => row.id);
    const timings = [];
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      assert.deepEqual(
        db.getNoteUnreadState().noteIds.sort((a, b) => a - b),
        expected
      );
      timings.push(performance.now() - start);
    }
    t.diagnostic(
      `25,000 notes, ${account ?? "guest"}, ${expected.length} unread: median ${timings.sort((a, b) => a - b)[2].toFixed(2)} ms`
    );
  }
});


test("routine output provenance is committed atomically with note creation", (t) => {
  const db = createDb(t);
  if (!db) return;
  const saved = routine(db);
  const note = db.saveNote("Output", "Body", "personal", null, null, null, null, null, {
    unread: true,
    routineProvenance: { routineId: saved.id, routineName: saved.name },
  }).note;
  // No run update has happened yet. A crash here must leave an attributed note.
  assert.equal(db.getNoteUnreadState().routines, 1);
  assert.equal(db.getRoutineNoteProvenance(note.id).routine_name, saved.name);
  db.deleteRoutine(saved.id);
  assert.equal(db.getRoutineNoteProvenance(note.id).routine_name, saved.name);
});
