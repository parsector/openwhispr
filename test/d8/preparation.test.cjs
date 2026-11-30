const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture } = require("../lib/calibrationLivenessFixture");
const request = (f) => ({
  databasePath: f.database.db.name,
  activeAccountId: f.database.activeAccountId,
  scope: { kind: "all" },
  budget: { notes: 1, rows: 1 },
  store: f.store,
});
const prepare = (...args) =>
  require("../../src/helpers/calibrationPreparation").prepareCalibrationInputs(...args);

test("D8 no database access occurs after prepared", async () => {
  const f = await fixture(34, 0);
  try {
    const { prepareCalibrationInputs } = require("../../src/helpers/calibrationPreparation");
    const prepared = await prepareCalibrationInputs({
      databasePath: f.database.db.name,
      activeAccountId: f.database.activeAccountId,
      scope: { kind: "all" },
      budget: { notes: 1, rows: 1 },
      store: f.store,
    });
    assert.ok(prepared.preparation.connectionClosedMonotonicMs > 0);
    assert.equal(prepared.collected.rows.length, 1);
    assert.equal(prepared.database.db, undefined);
    assert.equal(prepared.preparation.databaseCopyBytes, 0);
    assert.match(prepared.fingerprints.referenceEvidence, /^[a-f0-9]{64}$/);
    assert.match(prepared.fingerprints.suppression, /^[a-f0-9]{64}$/);
    const {
      runJobLocal,
      reportStillCurrentLocal,
    } = require("../../src/helpers/speakerInAppCalibration");
    const job = {
      state: "running",
      progress: { processedRows: 0, reembeddedRows: 0, bytesRead: 0 },
    };
    const SQLite = require("better-sqlite3"),
      original = SQLite.prototype.prepare;
    SQLite.prototype.prepare = () => {
      throw Error("SQL after prepared");
    };
    try {
      await runJobLocal(
        job,
        prepared.database,
        prepared.store,
        { kind: "all" },
        { notes: 1, rows: 1 },
        f.model,
        prepared
      );
      assert.equal(job.state, "complete");
      assert.equal(
        await reportStillCurrentLocal(
          job.report,
          prepared.database,
          prepared.store,
          f.model,
          prepared
        ),
        true
      );
      await prepared.verifyFilesystem();
      await require("../../src/helpers/calibrationFilesystemEvidence").verify(
        prepared.filesystemEvidence
      );
    } finally {
      SQLite.prototype.prepare = original;
    }
  } finally {
    f.close();
  }
});

test("D8 global reference authentication remains authoritative", async () => {
  const f = await fixture(340, 3);
  try {
    f.database.db.exec(
      `UPDATE voice_exemplar_audio SET embedding=substr(embedding,1,${require("../../src/constants/speakerDetection.json").EMBEDDING_DIM * 4})`
    );
    const narrow = {
      ...request(f),
      scope: { kind: "range", from: "1900-01-01", to: "1900-01-02" },
    };
    const before = await prepare(narrow);
    assert.equal(before.collected.rows.length, 0);
    assert.equal(before.preparation.distinctVerifications, 3);
    f.database.db
      .prepare(
        "UPDATE voice_exemplar_audio SET ciphertext=zeroblob(length(ciphertext)) WHERE id='approval-2'"
      )
      .run();
    const after = await prepare(narrow);
    assert.equal(after.verifications.get("approval-2").state, "unavailable");
    assert.notEqual(after.fingerprints.referenceEvidence, before.fingerprints.referenceEvidence);
    assert.equal(after.profiles.length, before.profiles.length - 1);
  } finally {
    f.close();
  }
});

test("D8 missing or corrupt ciphertext never revives transcript fallback", async () => {
  const f = await fixture(340, 3);
  try {
    f.database.db
      .prepare("UPDATE voice_exemplar_audio SET ciphertext=zeroblob(12) WHERE id='approval-0'")
      .run();
    const prepared = await prepare({ ...request(f), budget: { notes: 34, rows: 340 } });
    const sample = prepared.database.getVoiceExemplarAudio().find((s) => s.id === "approval-0");
    assert.ok(
      prepared.collected.exclusions.some(
        (e) => e.exemplarId === sample.id && e.reason === "exemplar_audio_truncated"
      )
    );
    assert.ok(
      !prepared.collected.rows.some(
        (row) => row.noteId === sample.note_id && row.rowId === JSON.parse(sample.row_ids)[0]
      )
    );
    assert.equal(prepared.preparation.globalApprovals, 3);
  } finally {
    f.close();
  }
});

test("D8 one transaction binds inventory ciphertext provenance and profile fingerprint", async () => {
  const f = await fixture(340, 3);
  try {
    f.database.db.exec(
      `UPDATE voice_exemplar_audio SET embedding=substr(embedding,1,${require("../../src/constants/speakerDetection.json").EMBEDDING_DIM * 4})`
    );
    const before = await prepare(request(f));
    const pinned = await prepare(request(f), {
      afterInventory() {
        f.database.db
          .prepare(
            "UPDATE voice_exemplar_audio SET ciphertext=zeroblob(length(ciphertext)), revision='new' WHERE id='approval-0'"
          )
          .run();
        f.database.db
          .prepare(
            "UPDATE voice_evidence_provenance SET state='unrecoverable',recording_id=NULL WHERE sample_id='approval-0'"
          )
          .run();
        f.database.db
          .prepare(
            "UPDATE speaker_profiles SET display_name='new name' WHERE id=(SELECT profile_id FROM voice_exemplar_audio WHERE id='approval-0')"
          )
          .run();
      },
    });
    assert.deepEqual(pinned.fingerprints, before.fingerprints);
    assert.deepEqual(
      pinned.profiles.map((profile) => profile.name),
      ["Person 0", "Person 1", "Person 2"]
    );
    assert.equal(pinned.verifications.get("approval-0").state, "available");
    const after = await prepare(request(f));
    assert.notEqual(after.fingerprints.referenceEvidence, before.fingerprints.referenceEvidence);
    assert.notEqual(after.fingerprints.suppression, before.fingerprints.suppression);
    assert.equal(after.provenance.get("approval-0").state, "unrecoverable");
    assert.equal(after.verifications.get("approval-0").state, "not_required");
    assert.notEqual(after.fingerprints.profiles, before.fingerprints.profiles);
    assert.deepEqual(
      after.profiles.map((profile) => profile.name),
      ["Person 1", "Person 2"]
    );
  } finally {
    f.close();
  }
});

test("D8 preparation memory is independent of audio caches and row budget", async () => {
  const f = await fixture(340, 1);
  try {
    f.database.db
      .prepare("UPDATE voice_exemplar_audio SET ciphertext=zeroblob(?)")
      .run(32 * 1024 * 1024 + 1);
    f.database.db.pragma("wal_checkpoint(TRUNCATE)");
    let closed;
    await assert.rejects(
      prepare(request(f), {
        onClosed: (value) => {
          closed = value;
        },
      }),
      { code: "calibration_preparation_memory_limit" }
    );
    assert.equal(closed.ciphertextBytesFetched, 0);
    assert.ok(closed.connectionClosedMonotonicMs > 0);
    assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    f.database.db
      .prepare(
        "UPDATE voice_exemplar_audio SET ciphertext=zeroblob(28),note_title=printf('%.*c',?,'x')"
      )
      .run(65 * 1024 * 1024);
    f.database.db.pragma("wal_checkpoint(TRUNCATE)");
    await assert.rejects(
      prepare(request(f), {
        onClosed: (value) => {
          closed = value;
        },
      }),
      { code: "calibration_preparation_memory_limit" }
    );
    assert.ok(closed.payloadHighWaterBytes > 64 * 1024 * 1024);
    assert.equal(closed.ciphertextBytesFetched, 0);
  } finally {
    f.close();
  }
});

test("D8 cancel during preparation drains before terminal state", async () => {
  const f = await fixture(340, 3);
  const flag = new SharedArrayBuffer(4);
  let closed;
  try {
    await assert.rejects(
      prepare(request(f), {
        flag,
        afterInventory() {
          Atomics.store(new Int32Array(flag), 0, 1);
        },
        onClosed: (value) => {
          closed = value;
        },
      }),
      { code: "calibration_cancelled" }
    );
    assert.ok(closed.connectionClosedMonotonicMs > 0);
    assert.ok(closed.abortToCloseMs < 250);
    assert.equal(closed.ciphertextBytesFetched, 0);
    assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
  } finally {
    f.close();
  }
});

test("D8 cancellation interrupts inventory and fingerprinting without publishing facts", async () => {
  const f = await fixture(340, 3);
  try {
    for (const stage of ["inventory", "fingerprinting"]) {
      const flag = new SharedArrayBuffer(4);
      let closed;
      await assert.rejects(
        prepare(request(f), {
          flag,
          onProgress(value) {
            if (value.stage === stage) Atomics.store(new Int32Array(flag), 0, 1);
          },
          onClosed(value) {
            closed = value;
          },
        }),
        { code: "calibration_cancelled" }
      );
      assert.ok(closed.connectionClosedMonotonicMs > 0);
      assert.ok(closed.abortToCloseMs < 250);
      assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    }
  } finally {
    f.close();
  }
});

test("D8 cancellation during authentication wipes owned ciphertext and plaintext", async () => {
  const f = await fixture(340, 3);
  const flag = new SharedArrayBuffer(4),
    buffers = [];
  const decrypt = f.store.encryption.decryptBytes;
  f.store.encryption.decryptBytes = (bytes) => {
    const plaintext = decrypt(bytes);
    buffers.push(bytes, plaintext);
    Atomics.store(new Int32Array(flag), 0, 1);
    return plaintext;
  };
  let closed;
  try {
    await assert.rejects(
      prepare(request(f), {
        flag,
        onClosed(value) {
          closed = value;
        },
      }),
      { code: "calibration_cancelled" }
    );
    assert.equal(buffers.length, 2);
    assert.ok(buffers.every((buffer) => buffer.every((value) => value === 0)));
    assert.ok(closed.connectionClosedMonotonicMs > 0);
    assert.ok(closed.abortToCloseMs < 250);
  } finally {
    f.close();
  }
});

test("D8 validation uses readonly preparation and rejects intervening changes", async () => {
  const f = await fixture(340, 3);
  try {
    const { runJob, reportStillCurrent } = require("../../src/helpers/speakerInAppCalibration");
    const options = {
      codecModule: require.resolve("../lib/fakeAudioCodec"),
    };
    const job = {
      state: "running",
      progress: { processedRows: 0, reembeddedRows: 0, bytesRead: 0 },
    };
    await runJob(
      job,
      f.database,
      f.store,
      { kind: "all" },
      { notes: 34, rows: 1 },
      f.model,
      options
    );
    assert.equal(job.state, "complete");
    assert.equal(job.readerClosed, true);
    assert.equal(await reportStillCurrent(job.report, f.database, f.store, f.model, options), true);
    f.database.db
      .prepare("UPDATE voice_exemplar_audio SET revision='changed' WHERE id='approval-2'")
      .run();
    assert.equal(
      await reportStillCurrent(job.report, f.database, f.store, f.model, options),
      false
    );
    // A write after successful validation is checked again inside BEGIN IMMEDIATE.
    const { marker, validations } = require("../../src/helpers/calibrationValidationMarker");
    validations.set(job.report, marker(f.database));
    f.database.db
      .prepare("UPDATE voice_exemplar_audio SET revision='changed-again' WHERE id='approval-2'")
      .run();
    assert.throws(
      () => require("../../src/helpers/speakerCalibrationAction").apply(f.database, job.report),
      /evidence changed/
    );
    assert.equal(f.database.db.inTransaction, false);
  } finally {
    f.close();
  }
});

test("D8 global suppression survives narrow scope and exhausted budgets", async () => {
  const f = await fixture(340, 3);
  try {
    f.database.db.exec(
      "UPDATE voice_exemplar_audio SET meeting_date='1900-01-01',valid=0,ciphertext=zeroblob(12)"
    );
    const day = new Date().toISOString().slice(0, 10);
    const scoped = {
      ...request(f),
      scope: { kind: "range", from: day, to: day },
      budget: { notes: 34, rows: 1 },
    };
    const baseline = require("../../src/helpers/speakerInAppCalibration").collectRows(
      f.database,
      f.store,
      scoped.scope,
      scoped.budget
    );
    const prepared = await prepare(scoped);
    assert.deepEqual(
      prepared.collected.rows.map((r) => [r.noteId, r.rowId]),
      baseline.rows.map((r) => [r.noteId, r.rowId])
    );
    assert.equal(prepared.preparation.suppressionEntries, 3);
    const suppressed = new Set(
      prepared.database
        .getVoiceExemplarAudio()
        .map((s) => JSON.stringify([s.note_id, JSON.parse(s.row_ids)[0]]))
    );
    assert.ok(
      prepared.collected.rows.every((r) => !suppressed.has(JSON.stringify([r.noteId, r.rowId])))
    );
  } finally {
    f.close();
  }
});

test("D8 unsupported schema refuses before collecting partial facts", async () => {
  const f = await fixture(34, 0);
  try {
    f.database.db.exec("DROP TABLE note_speaker_completion");
    await assert.rejects(prepare(request(f)), { code: "calibration_schema_unsupported" });
    assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
  } finally {
    f.close();
  }
});

test("D8 readonly admission refuses missing non-WAL and unreadable formats without writes", async () => {
  const f = await fixture(34, 0);
  const fs = require("node:fs"),
    path = require("node:path");
  try {
    const missing = path.join(f.directory, "missing.db");
    await assert.rejects(prepare({ ...request(f), databasePath: missing }), {
      code: "calibration_db_unavailable",
    });
    assert.equal(fs.existsSync(missing), false);
    const unknown = path.join(f.directory, "unsupported # ? %.db");
    const bytes = Buffer.from("unsupported opaque database format");
    fs.writeFileSync(unknown, bytes);
    await assert.rejects(prepare({ ...request(f), databasePath: unknown }), {
      code: "calibration_db_unavailable",
      sqliteCode: "SQLITE_NOTADB",
    });
    assert.deepEqual(fs.readFileSync(unknown), bytes);
    assert.ok(!fs.existsSync(unknown + "-wal"));
    f.database.db.pragma("journal_mode=DELETE");
    const before = fs.readFileSync(f.database.db.name);
    await assert.rejects(prepare(request(f)), { code: "calibration_db_readonly_unavailable" });
    assert.deepEqual(fs.readFileSync(f.database.db.name), before);
    assert.ok(!fs.existsSync(f.database.db.name + "-wal"));
  } finally {
    f.close();
  }
});
