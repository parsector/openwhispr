const {
  ready: readyEnrollment,
  configure: configureAnalysis,
} = require("../lib/preparedEnrollment");
const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture, measure } = require("../lib/calibrationLivenessFixture");

test("calibration delivers progress and services the main event loop during evidence collection", async () => {
  const f = await fixture(2216);
  try {
    const result = await measure(f);
    console.log(JSON.stringify(result));
    assert.ok(result.progressEvents > 1, "calibration must publish progress before completing");
    assert.ok(result.progressTicks > 2, "progress must move while the job is running");
    assert.ok(
      result.executionThreadId > 0,
      "the calibration engine must execute outside the main thread"
    );
    // Wall-clock heartbeat lag also includes host scheduling. Bound actual
    // main-thread CPU here; the standalone benchmark records the wall lag too.
    assert.ok(
      result.maxMainThreadCpuSliceMs < 50,
      `main thread ran for ${result.maxMainThreadCpuSliceMs} ms without yielding`
    );
    assert.ok(
      result.provenanceReads <= 34 * 4,
      "provenance must be resolved per note, never per row/approval pair"
    );
    assert.equal(result.state, "complete");
  } finally {
    f.close();
  }
});

test("worker report delivery preserves the local engine's full persisted report", async () => {
  const f = await fixture(340, 0);
  try {
    const { runJob, runJobLocal } = require("../../src/helpers/speakerInAppCalibration");
    const createJob = () => ({
      state: "running",
      progress: { processedRows: 0, reembeddedRows: 0, bytesRead: 0 },
    });
    const local = createJob(),
      worker = createJob();
    const scope = { kind: "all" },
      budget = { notes: 34, rows: 340 };
    await runJobLocal(local, f.database, f.store, scope, budget, f.model);
    await runJob(worker, f.database, f.store, scope, budget, f.model, {
      codecModule: require.resolve("../lib/fakeAudioCodec"),
    });
    assert.equal(worker.state, "complete");
    assert.equal(worker.report.preparationVersion, 1);
    assert.equal(worker.report.preparation.databaseCopyBytes, 0);
    for (const key of ["referenceEvidence", "suppression"])
      assert.equal(
        worker.report.fingerprints[key],
        "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
      );
    const persisted = (report) => {
      const {
        id: _id,
        generatedAt: _generatedAt,
        preparationVersion: _preparationVersion,
        preparation: _preparation,
        fingerprints: {
          referenceEvidence: _referenceEvidence,
          suppression: _suppression,
          ...fingerprints
        },
        evidence: { bytesRead: _bytesRead, ...evidence },
        ...rest
      } = JSON.parse(JSON.stringify(report));
      return { ...rest, evidence, fingerprints };
    };
    assert.deepEqual(persisted(worker.report), persisted(local.report));
  } finally {
    f.close();
  }
});

test("active calibration cancels promptly and restarts without changing library evidence", async () => {
  const f = await fixture(340);
  try {
    const changes = () => f.database.db.prepare("SELECT total_changes() AS n").get().n;
    const before = changes();
    const cancelled = await measure(f, { count: 340, cancel: true, cancelAfterRows: 10 });
    assert.equal(cancelled.state, "cancelled");
    assert.ok(cancelled.processedRows >= 10 && cancelled.processedRows < 306);
    assert.ok(cancelled.cancelLatencyMs < 250, JSON.stringify(cancelled));
    assert.equal(changes(), before, "cancelling must not mutate any library table");
    const restarted = await measure(f, { count: 340 });
    assert.equal(restarted.state, "complete");
    assert.equal(changes(), before);
    assert.ok(restarted.decodes <= 34, "shared chunks must not be decoded once per row");
    const fs = require("node:fs");
    assert.deepEqual(fs.readdirSync(`${f.store.root}.calibration-jobs`), []);
    const orphan = require("node:path").join(`${f.store.root}.calibration-jobs`, "run-interrupted");
    fs.mkdirSync(orphan);
    fs.writeFileSync(require("node:path").join(orphan, "snapshot.db"), "disposable snapshot");
    await require("../../src/helpers/calibrationWorkerClient").recover(f.store);
    assert.equal(fs.existsSync(orphan), false, "next launch must remove interrupted snapshots");
    assert.equal(changes(), before);
  } finally {
    f.close();
  }
});

test("a worker exit without completion fails the job and permits a fresh run", async () => {
  const f = await fixture(340);
  try {
    const { Worker } = require("node:worker_threads");
    class ExitingWorker extends Worker {
      constructor(...args) {
        super(...args);
        this.once("online", () => void this.terminate());
      }
    }
    const job = { state: "running", progress: {} };
    await assert.rejects(
      require("../../src/helpers/calibrationWorkerClient").run(
        job,
        f.database,
        f.store,
        { kind: "all" },
        { notes: 34, rows: 340 },
        f.model,
        { WorkerClass: ExitingWorker }
      ),
      /exited before completion/
    );
    assert.equal(job.state, "failed");
    assert.deepEqual(require("node:fs").readdirSync(`${f.store.root}.calibration-jobs`), []);
    assert.equal((await measure(f, { count: 340 })).state, "complete");
  } finally {
    f.close();
  }
});

test("decoded chunks survive cache eviction without another decode or plaintext spill", async () => {
  const f = await fixture(340);
  const session = require("../../src/helpers/calibrationAudioSession").createSession(
    f.store,
    f.directory,
    { cacheBytes: 32 }
  );
  try {
    const note = f.database.db.prepare("SELECT id FROM notes ORDER BY id LIMIT 1").get();
    const first = await session.spanAsync(note.id, "mic", 0, 2, {});
    await session.spanAsync(note.id, "mic", 5, 7, {});
    const again = await session.spanAsync(note.id, "mic", 0, 2, {});
    assert.deepEqual(again.wav, first.wav);
    assert.equal(
      session.metrics.decodes,
      1,
      "identical source chunks are decoded once even after spilling"
    );
    const fs = require("node:fs"),
      path = require("node:path");
    const files = fs.readdirSync(path.join(f.directory, "pcm-cache"));
    assert.ok(files.length > 0);
    const bytes = fs.readFileSync(path.join(f.directory, "pcm-cache", files[0]));
    assert.notDeepEqual(bytes, f.store.encryption.decryptBytes(bytes));
    assert.equal(fs.statSync(path.join(f.directory, "pcm-cache", files[0])).mode & 0o777, 0o600);
  } finally {
    session.close();
    f.close();
  }
});

test("mid-run ENOSPC discards PCM within budget and completes with all evidence", async (t) => {
  const f = await fixture(340, 0);
  const { runJobLocal } = require("../../src/helpers/speakerInAppCalibration");
  const session = require("../../src/helpers/calibrationAudioSession").createSession(
    f.store,
    f.directory,
    { cacheBytes: 32 }
  );
  const job = () => ({
    state: "running",
    progress: { processedRows: 0, reembeddedRows: 0, bytesRead: 0 },
  });
  const expected = job(),
    actual = job();
  const budget = { notes: 34, rows: 340 };
  try {
    await runJobLocal(expected, f.database, f.store, { kind: "all" }, budget, f.model);
    const fs = require("node:fs");
    const write = fs.writeFileSync;
    let spills = 0,
      failures = 0;
    t.mock.method(fs, "writeFileSync", function (file, ...args) {
      if (String(file).includes("pcm-cache")) {
        spills++;
        if (spills > 1) {
          failures++;
          // Model a partial file left by a mid-run full disk.
          write.call(this, file, Buffer.from("partial"), { mode: 0o600 });
          throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
        }
      }
      return write.call(this, file, ...args);
    });
    const span = session.spanAsync;
    const held = [];
    session.spanAsync = async (...args) => {
      const result = await span(...args);
      held.push(session.metrics.decodedBytes);
      return result;
    };
    await runJobLocal(actual, f.database, session, { kind: "all" }, budget, f.model);
    assert.ok(failures > 0, "the regression must hit the spill failure");
    assert.equal(actual.state, "complete");
    // Cache hits change physical bytes read; report IDs/timestamps are per run.
    const normalize = ({
      generatedAt: _generatedAt,
      id: _id,
      evidence: { bytesRead: _bytesRead, ...evidence },
      ...report
    }) => ({
      ...report,
      evidence,
    });
    assert.deepEqual(normalize(actual.report), normalize(expected.report));
    assert.ok(
      held.length > 0 && held.every((bytes) => bytes >= 0 && bytes <= 32),
      `PCM accounting exceeded budget: ${Math.max(...held)}`
    );
    assert.equal(failures, 1, "after a failed spill, use bounded memory-only eviction");
    assert.deepEqual(fs.readdirSync(require("node:path").join(f.directory, "pcm-cache")), []);
    session.close();
    assert.equal(session.metrics.decodedBytes, 0);
  } finally {
    t.mock.restoreAll();
    session.close();
    f.close();
  }
});

test("cold backup-only worker decrypts approved audio without creating or retaining a key", async (t) => {
  const f = await fixture(34, 1);
  const fs = require("node:fs"),
    path = require("node:path"),
    Module = require("node:module");
  const encryption = f.store.encryption;
  const key = encryption.getWorkerKey();
  const backup = path.join(f.directory, "secure-keys", "master-key-backup.enc");
  const sealed = encryption.encryptBytes(Buffer.from(key.toString("base64")));
  key.fill(0);
  let decrypts = 0,
    ticks = 0;
  const load = Module._load;
  t.mock.method(Module, "_load", function (request, ...args) {
    if (request === "electron")
      return {
        app: { getPath: () => f.directory },
        safeStorage: {
          // Faithful async interface and authenticated backup; synchronous
          // credential access on main would fail this test.
          isEncryptionAvailable() {
            throw new Error("Synchronous safeStorage acquisition");
          },
          decryptString() {
            throw new Error("Synchronous safeStorage acquisition");
          },
          isAsyncEncryptionAvailable: async () => true,
          async decryptStringAsync(bytes) {
            decrypts++;
            await new Promise((resolve) => setTimeout(resolve, 30));
            return { result: encryption.decryptBytes(bytes).toString(), shouldReEncrypt: false };
          },
        },
      };
    if (request === "@napi-rs/keyring")
      throw new Error("Keychain acquisition belongs in the worker");
    return load.call(this, request, ...args);
  });
  const modulePath = require.resolve("../../src/helpers/secretCrypto");
  delete require.cache[modulePath];
  const secrets = require(modulePath);
  f.store.encryption = secrets;
  const { Worker } = require("node:worker_threads");
  class EmptyKeychainWorker extends Worker {
    constructor(_script, options) {
      super(require.resolve("../lib/calibrationKeyWorker"), options);
    }
  }
  const run = async () => {
    const job = {
      state: "running",
      progress: { processedRows: 0, reembeddedRows: 0, bytesRead: 0 },
    };
    await require("../../src/helpers/calibrationWorkerClient").run(
      job,
      f.database,
      f.store,
      { kind: "all" },
      { notes: 34, rows: 34 },
      f.model,
      { WorkerClass: EmptyKeychainWorker, codecModule: require.resolve("../lib/fakeAudioCodec") }
    );
    assert.equal(job.state, "complete");
    return job.report;
  };
  try {
    fs.rmSync(f.store.root, { recursive: true, force: true });
    assert.equal(secrets.getWorkerKey(), null);
    const before = f.database.db.prepare("SELECT total_changes() AS n").get().n;
    const missing = await run();
    assert.equal(missing.evidence.exemplarRows, 0);
    assert.equal(missing.evidence.exclusionCounts.exemplar_key_unavailable, 1);
    assert.equal(fs.existsSync(backup), false, "a missing key must never be created");
    fs.mkdirSync(path.dirname(backup), { recursive: true });
    fs.writeFileSync(backup, sealed, { mode: 0o600 });
    const heartbeat = setInterval(() => ticks++, 1);
    let recovered;
    try {
      recovered = await run();
    } finally {
      clearInterval(heartbeat);
    }
    assert.equal(recovered.evidence.exemplarRows, 1);
    assert.equal(recovered.evidence.exclusionCounts.exemplar_key_unavailable, undefined);
    assert.equal(recovered.evidence.revisions[0].exemplarId, "approval-0");
    assert.equal(decrypts, 1);
    assert.ok(ticks > 2, "backup acquisition must allow main-thread heartbeats");
    assert.equal(secrets.getWorkerKey(), null, "the broker must not retain another key copy");
    assert.deepEqual(fs.readFileSync(backup), sealed, "existing backup must never be overwritten");
    assert.equal(f.database.db.prepare("SELECT total_changes() AS n").get().n, before);
  } finally {
    delete require.cache[modulePath];
    t.mock.restoreAll();
    f.close();
  }
});

for (const fault of ["messageerror", "reply delivery"]) {
  test(`worker ${fault} failure rejects visibly without an unhandled rejection`, async () => {
    const f = await fixture(34, 0);
    const { EventEmitter } = require("node:events");
    const expected = await require("../../src/helpers/calibrationModelIdentity").identify(
      f.model.getModelPath()
    );
    class BrokenTransportWorker extends EventEmitter {
      constructor() {
        super();
        // The fallback bounds the regression on the original implementation,
        // which ignores messageerror or loses the rejected reply callback.
        this.fallback = setTimeout(
          () => this.emit("message", { type: "failed", error: "test fallback" }),
          50
        );
        queueMicrotask(() => {
          if (fault === "messageerror")
            this.emit("messageerror", new Error("cannot deserialize worker message"));
          else {
            this.emit("message", {
              type: "readerClosed",
              preparation: { connectionOpened: false },
            });
            this.emit("message", { type: "prepared" });
            this.emit("message", { type: "bindModel", expected });
          }
        });
      }
      postMessage() {
        throw new Error("cannot deliver worker reply");
      }
      async terminate() {
        clearTimeout(this.fallback);
      }
    }
    const job = { state: "running", progress: {} };
    try {
      await assert.rejects(
        require("../../src/helpers/calibrationWorkerClient").run(
          job,
          f.database,
          f.store,
          { kind: "all" },
          { notes: 34, rows: 34 },
          f.model,
          { WorkerClass: BrokenTransportWorker }
        ),
        fault === "messageerror"
          ? /cannot deserialize worker message/
          : /cannot deliver worker reply/
      );
      assert.equal(job.state, "failed");
      assert.equal(job.report, undefined);
      assert.deepEqual(require("node:fs").readdirSync(`${f.store.root}.calibration-jobs`), []);
    } finally {
      f.close();
    }
  });
}

test("worker setup storage failure marks the job failed", async () => {
  const f = await fixture(34, 0);
  const job = { state: "running", progress: {} };
  try {
    require("node:fs").writeFileSync(`${f.store.root}.calibration-jobs`, "occupied");
    await assert.rejects(
      require("../../src/helpers/calibrationWorkerClient").run(
        job,
        f.database,
        f.store,
        { kind: "all" },
        { notes: 34, rows: 34 },
        f.model
      ),
      { code: "EEXIST" }
    );
    assert.equal(job.state, "failed");
    assert.match(job.error, /EEXIST/);
  } finally {
    f.close();
  }
});

test("pending key broker has a deadline, cancels promptly and erases late keys", async () => {
  const f = await fixture(34, 1);
  const { Worker } = require("node:worker_threads");
  class DeadlineWorker extends Worker {
    constructor(_script, options) {
      super(require.resolve("../lib/calibrationKeyWorker"), {
        ...options,
        workerData: { ...options.workerData, keyRecoveryTimeoutTest: true },
      });
    }
  }
  let requested, resolveKey;
  const request = new Promise((resolve) => {
    requested = resolve;
  });
  f.store.encryption = {
    getWorkerKey: () => null,
    recoverWorkerKey() {
      requested();
      return new Promise((resolve) => {
        resolveKey = resolve;
      });
    },
  };
  const run = (job) =>
    require("../../src/helpers/calibrationWorkerClient").run(
      job,
      f.database,
      f.store,
      { kind: "all" },
      { notes: 34, rows: 34 },
      f.model,
      { WorkerClass: DeadlineWorker, codecModule: require.resolve("../lib/fakeAudioCodec") }
    );
  try {
    const failed = { state: "running", progress: {} };
    await assert.rejects(run(failed), { code: "calibration_preparation_timeout" });
    assert.equal(failed.state, "failed");
    assert.ok(failed.progress.preparation.preparationMs > 0);
    assert.deepEqual(failed.progress.preparation, failed.errorDetails.preparation);
    assert.equal(failed.report, undefined);
    const late = Buffer.alloc(32, 7);
    resolveKey(late);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(late, Buffer.alloc(32));
    await request;
    const cancelled = { state: "running", progress: {} };
    const running = run(cancelled);
    // Observe the second actual broker request before cancelling.
    await new Promise((resolve) => {
      requested = resolve;
    });
    const start = performance.now();
    cancelled.abortController.abort();
    await running;
    assert.equal(cancelled.state, "cancelled");
    assert.ok(performance.now() - start < 250);
    const cancelledKey = Buffer.alloc(32, 9);
    resolveKey(cancelledKey);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(cancelledKey, Buffer.alloc(32));
    assert.deepEqual(require("node:fs").readdirSync(`${f.store.root}.calibration-jobs`), []);
  } finally {
    f.close();
  }
});

test("C3 erasure waits for live reader close and brokered PCM cleanup", async () => {
  const f = await fixture(340);
  const fs = require("node:fs");
  const path = require("node:path");
  let entered, release;
  const extracting = new Promise((resolve) => {
    entered = resolve;
  });
  const model = {
    ...f.model,
    extractEmbeddingFromSamples: () => {
      entered();
      return new Promise((resolve) => {
        release = resolve;
      });
    },
  };
  const job = { state: "running", progress: {} };
  const running = require("../../src/helpers/speakerInAppCalibration").runJob(
    job,
    f.database,
    f.store,
    { kind: "all" },
    { notes: 34, rows: 340 },
    model,
    { codecModule: path.resolve(__dirname, "../lib/fakeAudioCodec.js") }
  );
  try {
    await Promise.race([
      extracting,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(Error("worker did not request embedding")), 15000);
        timer.unref();
      }),
    ]);
    const directory = `${f.store.root}.calibration-jobs`;
    assert.equal(job.readerClosed, true, "connection close is acknowledged before inference");
    assert.ok(job.progress.preparation.connectionClosedMonotonicMs > 0);
    assert.equal(
      f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy,
      0,
      "no calibration read mark survives preparation"
    );
    assert.ok(
      !fs
        .readdirSync(directory, { recursive: true })
        .some((name) => /\.(db|sqlite)(-|$)/.test(name))
    );
    const source = fs.readFileSync(
      path.resolve(__dirname, "../../src/helpers/ipcHandlers.js"),
      "utf8"
    );
    const body = source.match(
      /ipcMain.handle\("people-clear-voice-apply", (?:async )?\(_event, expected\) => \{([\s\S]*?)\n {4}\}\);/
    )[1];
    const localRequire = require("node:module").createRequire(
      path.resolve(__dirname, "../../src/helpers/ipcHandlers.js")
    );
    const handler = Function(
      "require",
      "liveSpeakerIdentifier",
      "broadcastToWindows",
      "debugLogger",
      `return async function(_event, expected) {${body}}`
    )(localRequire, { reconcilePeopleMutation() {} }, () => {}, { error() {} });
    let acknowledged = false;
    const pending = handler
      .call(
        { databaseManager: f.database, meetingAudioStore: f.store, notifyVectorChanges() {} },
        null,
        undefined
      )
      .then((result) => {
        acknowledged = true;
        return result;
      });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(acknowledged, false, "clear waits for brokered model work");
    assert.equal(job.state, "running", "cancellation is nonterminal while PCM cleanup is pending");
    release(null);
    const result = await pending;
    assert.equal(result.success, true);
    assert.deepEqual(
      fs.readdirSync(directory),
      [],
      "erase must remove scratch before returning success"
    );
    assert.equal(job.workerStopped, true);
    assert.equal(job.state, "cancelled");
  } finally {
    release?.(null);
    job.abortController?.abort();
    await running;
    f.close();
  }
});

test("R3 failed reader or scratch cleanup remains an erasure barrier on retry", async () => {
  const f = await fixture(340);
  const fs = require("node:fs");
  const promises = require("node:fs/promises");
  const path = require("node:path");
  const client = require("../../src/helpers/calibrationWorkerClient");
  const originalRm = promises.rm;
  let entered, release;
  const extracting = new Promise((r) => {
    entered = r;
  });
  const model = {
    ...f.model,
    extractEmbeddingFromSamples: () => {
      entered();
      return new Promise((r) => {
        release = r;
      });
    },
  };
  const job = { state: "running", progress: {} };
  const running = client.run(
    job,
    f.database,
    f.store,
    { kind: "all" },
    { notes: 34, rows: 340 },
    model,
    { codecModule: path.resolve(__dirname, "../lib/fakeAudioCodec.js") }
  );
  const outcome = running.catch((e) => e);
  let snapshot;
  try {
    await extracting;
    const base = `${f.store.root}.calibration-jobs`;
    snapshot = path.join(base, fs.readdirSync(base)[0]);
    assert.equal(job.readerClosed, true);
    assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    promises.rm = async (target, ...args) => {
      if (target === snapshot) throw Error("injected snapshot rm failure");
      return originalRm(target, ...args);
    };
    release(null);
    await assert.rejects(
      client.withVoiceErasure(f.store, () => ({ success: true })),
      /snapshot rm failure/
    );
    await outcome;
    const retry = await client
      .withVoiceErasure(f.store, () => ({ success: true }))
      .catch((error) => ({ success: false, error }));
    assert.ok(
      !retry.success || !fs.existsSync(snapshot),
      "erase cannot acknowledge success with a retained snapshot"
    );
    promises.rm = originalRm;
    assert.deepEqual(await client.withVoiceErasure(f.store, () => ({ success: true })), {
      success: true,
    });
    assert.equal(fs.existsSync(snapshot), false, "successful retry must verify snapshot removal");
  } finally {
    promises.rm = originalRm;
    release?.(null);
    job.abortController?.abort();
    await outcome;
    f.close();
  }
});

test("R4 approval undo waits for live reader and brokered PCM release", async (t) => {
  const f = await fixture(340, 90, undefined, { voicedAudio: true });
  const fs = require("node:fs"),
    path = require("node:path");
  const enrollment = require("../../src/helpers/voiceEnrollment");
  let release,
    held,
    wipedBeforeRelease = false;
  const transfer = ArrayBuffer.prototype.transfer;
  t.mock.method(ArrayBuffer.prototype, "transfer", function (...args) {
    if (this === held?.buffer) {
      assert.ok(
        held.every((value) => value === 0),
        "broker PCM is wiped before release"
      );
      wipedBeforeRelease = true;
    }
    return transfer.apply(this, args);
  });
  const extracting = new Promise((resolve) => {
    release = resolve;
  });
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const vector = Float32Array.from(
    { length: require("../../src/constants/speakerDetection.json").EMBEDDING_DIM },
    (_, i) => (i === 0 ? 1 : 0)
  );
  const job = { state: "running", progress: {} };
  let running;
  try {
    const person = f.database.createNamedSpeakerProfile("Undo owner");
    const noteId = f.database.saveNote("undo approval", "", "meeting").note.id;
    const pcm = Buffer.alloc(24000 * 2 * 4);
    for (let i = 0; i < 24000 * 4; i++)
      pcm.writeInt16LE(Math.round(10000 * Math.sin(i / 24)), i * 2);
    const comparison = Buffer.alloc(pcm.length);
    for (let i = 0; i < 24000 * 4; i++)
      comparison.writeInt16LE(Math.round(9000 * Math.sin(i / 37)), i * 2);
    f.store.begin(noteId);
    f.store.append(noteId, "mic", pcm);
    f.store.append(noteId, "system", comparison);
    f.store.finish(noteId);
    const recordingId = f.store.status(noteId).recordingId;
    f.database.updateNote(noteId, {
      transcript: JSON.stringify({
        version: 2,
        rows: [
          {
            id: "undo-row",
            text: "voice",
            speaker: "undo-speaker",
            speakerName: "Undo owner",
            speakerLockSource: "user",
            suggestedProfileId: person.id,
            source: "mic",
            audioSpan: { recordingId, trackId: "mic", startSample: 0, endSample: 96000 },
          },
        ],
      }),
    });
    configureAnalysis(f.database, f.store, { extractEmbeddingFromSamples: async () => vector });
    const [candidate] = await readyEnrollment(enrollment.listCandidates, [
      f.database,
      f.store,
      person.id,
    ]);
    assert.ok(candidate);
    const playback = enrollment.play(f.database, f.store, candidate.id);
    const clock = f.store.now();
    f.store.now = () => clock + 5000;
    assert.equal(
      enrollment.complete(f.database, f.store, candidate.id, playback.token).success,
      true
    );
    const approval = await enrollment.decide(
      f.database,
      f.store,
      { extractEmbeddingFromSamples: async () => vector },
      candidate.id,
      "approve",
      playback.token
    );
    assert.equal(approval.success, true);
    const model = {
      ...f.model,
      extractEmbeddingFromSamples: (samples) => {
        assert.ok(
          samples.some((value) => value !== 0),
          "pending inference holds actual nonzero PCM"
        );
        held = samples;
        entered();
        return extracting;
      },
    };
    running = require("../../src/helpers/calibrationWorkerClient").run(
      job,
      f.database,
      f.store,
      { kind: "all" },
      { notes: 35, rows: 341 },
      model,
      { codecModule: path.resolve(__dirname, "../lib/fakeAudioCodec.js") }
    );
    await started;
    const directory = `${f.store.root}.calibration-jobs`;
    assert.equal(job.readerClosed, true);
    assert.ok(job.progress.preparation.connectionClosedMonotonicMs > 0);
    assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    assert.ok(
      f.database.db.prepare("SELECT id FROM voice_exemplar_audio WHERE id=?").get(candidate.id)
    );
    const source = fs.readFileSync(
      path.resolve(__dirname, "../../src/helpers/ipcHandlers.js"),
      "utf8"
    );
    const ts = require("typescript"),
      tree = ts.createSourceFile("ipc.js", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    let callback;
    const visit = (node) => {
      if (
        ts.isCallExpression(node) &&
        node.expression.getText(tree) === "ipcMain.handle" &&
        node.arguments[0]?.text === "voice-enrollment-undo"
      )
        callback = node.arguments[1].getText(tree);
      ts.forEachChild(node, visit);
    };
    visit(tree);
    const handler = Function(
      "require",
      "timedEnrollment",
      "liveSpeakerIdentifier",
      "broadcastToWindows",
      `return ${callback}`
    ).call(
      { databaseManager: f.database, meetingAudioStore: f.store, notifyVectorChanges() {} },
      require("node:module").createRequire(
        path.resolve(__dirname, "../../src/helpers/ipcHandlers.js")
      ),
      (_name, fn) => fn,
      { invalidateAnchor() {} },
      () => {}
    );
    let acknowledged = false;
    const pending = Promise.resolve(
      handler.call(
        { databaseManager: f.database, meetingAudioStore: f.store, notifyVectorChanges() {} },
        null,
        approval.id
      )
    ).then((result) => {
      acknowledged = true;
      return result;
    });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(acknowledged, false, "undo must wait for in-flight model work");
    assert.equal(job.state, "running");
    release(vector);
    assert.equal((await pending).success, true);
    assert.deepEqual(fs.readdirSync(directory), []);
    assert.ok(wipedBeforeRelease, "broker PCM is wiped before acknowledgement");
    assert.equal(job.workerStopped, true);
    assert.equal(
      held.buffer.detached,
      true,
      "broker PCM backing memory is released before acknowledgement"
    );
    assert.equal(
      f.database.db.prepare("SELECT id FROM voice_exemplar_audio WHERE id=?").get(candidate.id),
      undefined
    );
  } finally {
    release(vector);
    job.abortController?.abort();
    await running;
    f.close();
  }
});
