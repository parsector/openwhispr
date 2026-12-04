const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./harness/db");
const { RoutineRunner } = require("../../src/helpers/routines/routineRunner");

for (const unread of [false, true]) {
  test(`provenance failure rolls back the note and receipt (unread=${unread})`, (t) => {
    const db = createDb(t);
    if (!db) return;
    const counts = () =>
      ["notes", "note_reads", "note_routine_provenance"].map(
        (table) => db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n
      );
    const before = counts();
    db.db.exec(`CREATE TRIGGER reject_provenance BEFORE INSERT ON note_routine_provenance
      BEGIN SELECT RAISE(ABORT, 'injected provenance failure'); END`);
    assert.throws(
      () =>
        db.saveNote("Output", "Body", "personal", null, null, null, null, null, {
          unread,
          routineProvenance: { routineId: "routine", routineName: "Snapshot" },
        }),
      /injected provenance failure/
    );
    assert.deepEqual(counts(), before);
  });
}

test("runner commits source provenance before linking its run and never rewrites it", async (t) => {
  const db = createDb(t);
  if (!db) return;
  const saved = db.saveRoutine({
    name: "Snapshot",
    prompt: "Write a brief",
    trigger_config: { schema_version: 1, slots: [{ days: [1], time: "09:00" }] },
    allowed_tools: [],
  }).routine;
  const run = db.claimRoutineRun(saved.id, "atomic", "manual");
  let observed = false;
  const update = db.updateRoutineRun.bind(db);
  db.updateRoutineRun = (id, fields) => {
    if (fields.note_id) {
      observed = true;
      assert.equal(db.getNoteUnreadState().routines, 1);
      assert.deepEqual(db.getRoutineNoteProvenance(fields.note_id), {
        routine_name: saved.name,
        source_note_id: 42,
        event_id: "event-snapshot",
      });
      // Any redundant second write would abort the run.
      db.db.exec(`CREATE TRIGGER reject_provenance_update BEFORE UPDATE ON note_routine_provenance
        BEGIN SELECT RAISE(ABORT, 'redundant provenance update'); END;
        CREATE TRIGGER reject_provenance_insert BEFORE INSERT ON note_routine_provenance
        BEGIN SELECT RAISE(ABORT, 'redundant provenance insert'); END`);
    }
    return update(id, fields);
  };
  const runner = new RoutineRunner({
    database: db,
    infer: async () => ({ text: "Brief", toolsAvailable: false }),
  });
  const result = await runner.run({
    id: run.id,
    routineId: saved.id,
    sourceNoteId: 42,
    eventId: "event-snapshot",
    model: { mode: "local", provider: "local", model: "test" },
  });
  assert.equal(result.status, "done", result.error);
  assert.equal(observed, true);
  db.deleteRoutine(saved.id);
  assert.equal(db.getRoutineNoteProvenance(result.note.id).routine_name, saved.name);
});
