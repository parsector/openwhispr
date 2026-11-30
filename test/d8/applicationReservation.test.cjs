const test = require("node:test");
const assert = require("node:assert/strict");
const SQLite = require("better-sqlite3");
const { fixture } = require("../lib/calibrationLivenessFixture");
const { bindingPath } = require("../../src/helpers/calibrationNativeReader");
const { marker, validations } = require("../../src/helpers/calibrationValidationMarker");

test("D8 final application rejects an external write after validation", async () => {
  const f = await fixture(34, 0);
  const writer = new SQLite(f.database.db.name, { nativeBinding: bindingPath() });
  try {
    const report = { preparationVersion: 1 };
    validations.set(report, marker(f.database));
    writer
      .prepare("UPDATE notes SET title='external change' WHERE id=(SELECT min(id) FROM notes)")
      .run();
    const changes = f.database.db.prepare("SELECT total_changes() AS n").get().n;
    const schema = f.database.db.pragma("schema_version", { simple: true });
    assert.throws(
      () => require("../../src/helpers/speakerCalibrationAction").apply(f.database, report),
      /evidence changed/
    );
    assert.equal(f.database.db.prepare("SELECT total_changes() AS n").get().n, changes);
    assert.equal(f.database.db.pragma("schema_version", { simple: true }), schema);
    assert.equal(f.database.db.inTransaction, false);
  } finally {
    writer.close();
    f.close();
  }
});

test("D8 final application fails fast when the writer reservation is busy", async () => {
  const f = await fixture(34, 0);
  const writer = new SQLite(f.database.db.name, { nativeBinding: bindingPath() });
  try {
    const report = { preparationVersion: 1 };
    validations.set(report, marker(f.database));
    const timeout = f.database.db.pragma("busy_timeout", { simple: true });
    writer.exec("BEGIN IMMEDIATE");
    const started = performance.now();
    assert.throws(
      () => require("../../src/helpers/speakerCalibrationAction").apply(f.database, report),
      { code: "calibration_db_busy", phase: "finishing" }
    );
    assert.ok(performance.now() - started < 100, "final reservation must not wait for the writer");
    assert.equal(f.database.db.pragma("busy_timeout", { simple: true }), timeout);
    assert.equal(f.database.db.inTransaction, false);
  } finally {
    if (writer.inTransaction) writer.exec("ROLLBACK");
    writer.close();
    f.close();
  }
});

test("D8 erasure invalidates a validation already handed back for application", async () => {
  const f = await fixture(34, 0);
  let release, erasure;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  try {
    const { runJob, reportStillCurrent } = require("../../src/helpers/speakerInAppCalibration");
    const options = { codecModule: require.resolve("../lib/fakeAudioCodec") };
    const job = {
      state: "running",
      progress: { processedRows: 0, reembeddedRows: 0, bytesRead: 0 },
    };
    await runJob(
      job,
      f.database,
      f.store,
      { kind: "all" },
      { notes: 1, rows: 1 },
      f.model,
      options
    );
    assert.equal(await reportStillCurrent(job.report, f.database, f.store, f.model, options), true);
    erasure = require("../../src/helpers/calibrationWorkerClient").withVoiceErasure(
      f.store,
      async () => {
        await gate;
        return { success: true };
      }
    );
    assert.throws(
      () => require("../../src/helpers/speakerCalibrationAction").apply(f.database, job.report),
      /evidence changed/
    );
  } finally {
    release();
    await erasure;
    f.close();
  }
});

test("D8 filesystem-only audio mutation invalidates the final application handoff", async () => {
  const f = await fixture(34, 0);
  try {
    const { runJob, reportStillCurrent } = require("../../src/helpers/speakerInAppCalibration");
    const options = { codecModule: require.resolve("../lib/fakeAudioCodec") };
    const job = {
      state: "running",
      progress: { processedRows: 0, reembeddedRows: 0, bytesRead: 0 },
    };
    await runJob(
      job,
      f.database,
      f.store,
      { kind: "all" },
      { notes: 1, rows: 1 },
      f.model,
      options
    );
    assert.equal(await reportStillCurrent(job.report, f.database, f.store, f.model, options), true);
    const changes = f.database.db.prepare("SELECT total_changes() AS n").get().n;
    f.store.setKeep(job.report.evidence.revisions[0].noteId, true);
    assert.equal(f.database.db.prepare("SELECT total_changes() AS n").get().n, changes);
    assert.throws(
      () => require("../../src/helpers/speakerCalibrationAction").apply(f.database, job.report),
      /evidence changed/
    );
  } finally {
    f.close();
  }
});

test("D8 validation refusal returns preparation diagnostics and typed failures", async () => {
  const f = await fixture(34, 0);
  try {
    const { runJob, reportStillCurrent } = require("../../src/helpers/speakerInAppCalibration");
    const options = { codecModule: require.resolve("../lib/fakeAudioCodec") };
    const job = {
      state: "running",
      progress: { processedRows: 0, reembeddedRows: 0, bytesRead: 0 },
    };
    await runJob(
      job,
      f.database,
      f.store,
      { kind: "all" },
      { notes: 1, rows: 1 },
      f.model,
      options
    );
    const row = job.report.evidence.revisions[0];
    const note = f.database.getNote(row.noteId),
      doc = JSON.parse(note.transcript);
    doc.rows.find((value) => value.id === row.rowId).text = "changed after calibration";
    f.database.updateNote(row.noteId, { transcript: JSON.stringify(doc) });
    const diagnostics = {};
    assert.equal(
      await reportStillCurrent(job.report, f.database, f.store, f.model, {
        ...options,
        diagnostics,
      }),
      false
    );
    assert.ok(diagnostics.preparation, "validation refusal retains its preparation diagnostics");
    assert.ok(diagnostics.preparation.connectionClosedMonotonicMs > 0);
    assert.equal(diagnostics.preparation.databaseCopyBytes, 0);
    f.database.db.exec("DROP TABLE note_speaker_completion");
    const failed = {};
    await assert.rejects(
      reportStillCurrent(job.report, f.database, f.store, f.model, {
        ...options,
        diagnostics: failed,
      }),
      { code: "calibration_schema_unsupported" }
    );
    assert.equal(failed.errorDetails.code, "calibration_schema_unsupported");
    assert.ok(failed.preparation.connectionClosedMonotonicMs > 0);
  } finally {
    f.close();
  }
});

test("D8 failed outer reservation commit restores threshold settings and history", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const thresholds = require("../../src/helpers/speakerDecisionThresholds");
  const { buildReport } = require("../../src/helpers/speakerInAppCalibration");
  const { recommendationFixture } = require("../lib/speakerRecommendationFixture");
  const f = await fixture(34, 0);
  try {
    const file = path.join(f.store.root, "d8-thresholds.json");
    thresholds.configure(file);
    const previous = thresholds.apply(thresholds.DEFAULTS);
    const saved = fs.readFileSync(file, "utf8");
    f.database.db.pragma("foreign_keys=ON");
    f.database.db.exec(`
      CREATE TABLE speaker_calibration_actions (
        id TEXT PRIMARY KEY, snapshot TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
      CREATE TABLE d8_commit_parent(id INTEGER PRIMARY KEY);
      CREATE TABLE d8_commit_child(parent_id INTEGER REFERENCES d8_commit_parent(id)
        DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER d8_fail_outer_commit AFTER INSERT ON speaker_calibration_actions
        BEGIN INSERT INTO d8_commit_child VALUES(99); END;
    `);
    const report = { ...buildReport(recommendationFixture()), preparationVersion: 1 };
    validations.set(report, marker(f.database));
    assert.throws(
      () => require("../../src/helpers/speakerCalibrationAction").apply(f.database, report),
      { code: "SQLITE_CONSTRAINT_FOREIGNKEY" }
    );
    assert.deepEqual(thresholds.current(), previous);
    assert.equal(fs.readFileSync(file, "utf8"), saved);
    assert.equal(
      f.database.db.prepare("SELECT count(*) AS n FROM speaker_calibration_actions").get().n,
      0
    );
    assert.equal(f.database.db.prepare("SELECT count(*) AS n FROM d8_commit_child").get().n, 0);
    assert.equal(f.database.db.inTransaction, false);
  } finally {
    thresholds.configure(null);
    f.close();
  }
});
