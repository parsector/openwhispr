const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { Worker } = require("node:worker_threads");
const { fixture } = require("../lib/calibrationLivenessFixture");
const options = { codecModule: require.resolve("../lib/fakeAudioCodec") };
const api = () => require("../../src/helpers/speakerInAppCalibration");
const jobFor = () => ({ state: "running", progress: {} });
const run = (f, job, model = f.model, extra = {}) =>
  api().runJob(job, f.database, f.store, { kind: "all" }, { notes: 1, rows: 1 }, model, {
    ...options,
    ...extra,
  });
const hash = (bytes) => crypto.createHash("sha256").update(bytes).digest("hex");

test("P1-1 oversized projection query refuses the whole worker despite fail-soft scope", async () => {
  const f = await fixture(34, 0);
  const job = jobFor();
  try {
    f.database.db
      .prepare(
        "UPDATE speaker_profiles SET email=printf('%.*c',?,'x') WHERE id=(SELECT min(id) FROM speaker_profiles)"
      )
      .run(65 * 1024 * 1024);
    f.database.db.pragma("wal_checkpoint(TRUNCATE)");
    await assert.rejects(run(f, job), { code: "calibration_preparation_memory_limit" });
    assert.equal(job.state, "failed");
    assert.ok(!job.report);
    assert.equal(job.errorDetails.code, "calibration_preparation_memory_limit");
    assert.ok(job.progress.preparation.metadataVectorLogicalBytes > 64 * 1024 * 1024);
    assert.ok(job.progress.preparation.payloadHighWaterBytes > 64 * 1024 * 1024);
    assert.equal(job.readerClosed, true);
    assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
  } finally {
    f.close();
  }
});

test("P1-2 cached model A cannot produce a report fingerprinted as replacement B", async () => {
  const f = await fixture(34, 0, undefined, { voicedAudio: true });
  const onnx = require("../../src/helpers/onnxWorkerClient");
  const original = onnx.request;
  const originalGeneration = onnx.generation;
  const { SpeakerEmbeddings } = require("../../src/helpers/speakerEmbeddings");
  const model = new SpeakerEmbeddings();
  model.getModelPath = f.model.getModelPath;
  let loadedHash,
    loads = 0,
    generation = 0;
  let changeDuringExtract = false;
  onnx.request = async (method) => {
    if (method === "speaker.load") {
      loadedHash = hash(fs.readFileSync(model.getModelPath()));
      loads++;
      generation++;
      return { fingerprint: loadedHash, generation };
    }
    if (method === "speaker.unload") return {};
    if (method === "speaker.verify") return { fingerprint: loadedHash, generation };
    if (method === "speaker.extract") {
      if (changeDuringExtract) onnx.generation++;
      return { embeddingBuffer: new Float32Array(192).fill(0.1).buffer };
    }
    throw Error(method);
  };
  try {
    await model._ensureLoaded();
    fs.writeFileSync(model.getModelPath(), "replacement model generation");
    const job = jobFor();
    await run(f, job, model);
    assert.equal(job.state, "complete");
    assert.equal(loadedHash, job.report.fingerprints.model);
    assert.equal(loads, 2);
    assert.equal(
      await api().reportStillCurrent(job.report, f.database, f.store, model, options),
      true
    );
    onnx.generation++;
    assert.throws(
      () => require("../../src/helpers/speakerCalibrationAction").apply(f.database, job.report),
      { code: "calibration_model_changed" }
    );
    changeDuringExtract = true;
    const changedJob = jobFor();
    await assert.rejects(run(f, changedJob, model), { code: "calibration_model_changed" });
    assert.ok(!changedJob.report);
    assert.equal(changedJob.state, "failed");
  } finally {
    model._clearIdleTimer();
    onnx.request = original;
    onnx.generation = originalGeneration;
    f.close();
  }
});

test("P2-3 deleting captured manifests during inference prevents report publication", async () => {
  const f = await fixture(34, 0, undefined, { voicedAudio: true });
  const job = jobFor();
  let removed = 0;
  const model = {
    ...f.model,
    async extractEmbeddingFromSamples(samples) {
      for (const name of fs.readdirSync(f.store.root).filter((name) => /^\d+$/.test(name))) {
        const file = path.join(f.store.root, name, "manifest.json");
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
          removed++;
        }
      }
      return f.model.extractEmbeddingFromSamples(samples);
    },
  };
  try {
    await assert.rejects(run(f, job, model), { code: "calibration_evidence_changed" });
    assert.ok(removed > 0);
    assert.ok(!job.report);
    assert.equal(job.state, "failed");
  } finally {
    f.close();
  }
});

test("P2-3 validation rechecks live manifest revision after its last cached read", async () => {
  const f = await fixture(34, 0, undefined, { voicedAudio: true });
  class MutatingWorker extends Worker {
    constructor(_file, config) {
      super(require.resolve("../lib/calibrationManifestWorker.cjs"), config);
    }
  }
  try {
    const job = jobFor();
    await run(f, job);
    await assert.rejects(
      api().reportStillCurrent(job.report, f.database, f.store, f.model, {
        ...options,
        WorkerClass: MutatingWorker,
      }),
      { code: "calibration_evidence_changed" }
    );
    assert.equal(
      require("../../src/helpers/calibrationValidationMarker").validations.has(job.report),
      false
    );
  } finally {
    f.close();
  }
});

test("P2-5 source Electron selects the staged guard and startup builds it", () => {
  const selected = execFileSync(
    process.execPath,
    [
      "-e",
      `Object.defineProperty(process.versions, 'electron', {value:'43.8.3'}); console.log(require('./src/helpers/calibrationNativeReader').bindingPath())`,
    ],
    { encoding: "utf8" }
  ).trim();
  assert.equal(
    selected,
    path.resolve("resources/bin/calibration-sqlite/electron", process.arch, "better_sqlite3.node")
  );
  const scripts = require("../../package.json").scripts;
  assert.match(scripts["compile:native"], /npm run compile:calibration-sqlite/);
  assert.match(scripts.prestart, /npm run compile:native/);
  assert.match(scripts["predev:main"], /npm run compile:native/);
});

test("P2-3 terminal filesystem check follows asynchronous broker model verification", async () => {
  const f = await fixture(34, 0, undefined, { voicedAudio: true });
  const job = jobFor();
  const model = {
    ...f.model,
    async validateCalibrationModel(binding) {
      this.assertCalibrationModel(binding);
      for (const name of fs.readdirSync(f.store.root).filter((name) => /^\d+$/.test(name)))
        fs.unlinkSync(path.join(f.store.root, name, "manifest.json"));
    },
  };
  try {
    await assert.rejects(run(f, job, model), { code: "calibration_evidence_changed" });
    assert.ok(!job.report);
    assert.equal(job.state, "failed");
  } finally {
    f.close();
  }
});

for (const validation of [false, true]) {
  test(`P2-3 ${validation ? "validation-cleanup" : "report-cleanup"} rejects manifests deleted during worker termination`, async () => {
    const f = await fixture(34, 0, undefined, { voicedAudio: true });
    const job = jobFor();
    let removed = 0;
    class CleanupMutationWorker extends Worker {
      async terminate() {
        assert.equal(job.readerClosed || validation, true);
        for (const name of fs.readdirSync(f.store.root).filter((name) => /^\d+$/.test(name))) {
          const file = path.join(f.store.root, name, "manifest.json");
          if (fs.existsSync(file)) {
            fs.unlinkSync(file);
            removed++;
          }
        }
        return super.terminate();
      }
    }
    try {
      if (validation) await run(f, job);
      const diagnostics = {};
      await assert.rejects(
        validation
          ? api().reportStillCurrent(job.report, f.database, f.store, f.model, {
              ...options,
              WorkerClass: CleanupMutationWorker,
              diagnostics,
            })
          : run(f, job, f.model, { WorkerClass: CleanupMutationWorker }),
        { code: "calibration_evidence_changed" }
      );
      assert.equal(removed, 34);
      if (validation) {
        assert.equal(diagnostics.state, "failed");
        assert.equal(diagnostics.errorDetails.code, "calibration_evidence_changed");
        assert.equal(
          require("../../src/helpers/calibrationValidationMarker").validations.has(job.report),
          false
        );
      } else {
        assert.equal(job.state, "failed");
        assert.ok(!job.report);
        assert.equal(job.errorDetails.code, "calibration_evidence_changed");
        assert.equal(job.workerStopped, true);
      }
      assert.deepEqual(fs.readdirSync(`${f.store.root}.calibration-jobs`), []);
      assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    } finally {
      f.close();
    }
  });
}

for (const validation of [false, true]) {
  test(`P2-3 ${validation ? "validation" : "report"} refuses changed ${validation ? "chunk" : "manifest"} at scratch removal`, async () => {
    const f = await fixture(34, 0, undefined, { voicedAudio: true });
    const job = jobFor();
    const promises = require("node:fs/promises");
    const originalRm = promises.rm;
    let changed = false;
    try {
      if (validation) await run(f, job);
      promises.rm = async (target, ...args) => {
        await originalRm(target, ...args);
        if (path.dirname(target) !== `${f.store.root}.calibration-jobs`) return;
        const noteId = job.report.evidence.revisions.find((row) => !row.exemplarId).noteId;
        const manifestFile = path.join(f.store.root, String(noteId), "manifest.json");
        const manifest = JSON.parse(fs.readFileSync(manifestFile));
        if (validation) {
          const chunk = path.join(f.store.root, String(noteId), manifest.tracks.mic.chunks[0].file);
          const bytes = fs.readFileSync(chunk);
          bytes[0] ^= 1;
          fs.writeFileSync(chunk, bytes);
        } else {
          manifest.recordingId = "changed-during-scratch-removal";
          fs.writeFileSync(manifestFile, JSON.stringify(manifest));
        }
        changed = true;
      };
      await assert.rejects(
        validation
          ? api().reportStillCurrent(job.report, f.database, f.store, f.model, options)
          : run(f, job),
        { code: "calibration_evidence_changed" }
      );
      assert.equal(changed, true);
      if (validation)
        assert.equal(
          require("../../src/helpers/calibrationValidationMarker").validations.has(job.report),
          false
        );
      else {
        assert.equal(job.state, "failed");
        assert.ok(!job.report);
      }
      assert.deepEqual(fs.readdirSync(`${f.store.root}.calibration-jobs`), []);
    } finally {
      promises.rm = originalRm;
      f.close();
    }
  });
}

test("P2-4 recording preparation wipes owned buffers when cancellation is caught by status", async () => {
  const f = await fixture(34, 0, undefined, { voicedAudio: true });
  const flag = new SharedArrayBuffer(4);
  const buffers = [];
  const decrypt = f.store.encryption.decryptBytes;
  f.store.encryption.decryptBytes = (ciphertext) => {
    const plaintext = decrypt(ciphertext);
    buffers.push(ciphertext, plaintext);
    Atomics.store(new Int32Array(flag), 0, 1);
    return plaintext;
  };
  try {
    await assert.rejects(
      require("../../src/helpers/calibrationPreparation").prepareCalibrationInputs(
        {
          databasePath: f.database.db.name,
          scope: { kind: "all" },
          budget: { notes: 1, rows: 1 },
          store: f.store,
        },
        { flag }
      ),
      { code: "calibration_cancelled" }
    );
    assert.equal(buffers.length, 2);
    assert.ok(buffers.every((buffer) => buffer.every((byte) => byte === 0)));
    assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
  } finally {
    f.close();
  }
});

test("P2-4 oversized recording chunk refuses before allocating or decrypting it", async () => {
  const f = await fixture(34, 0, undefined, { voicedAudio: true });
  try {
    for (const name of fs.readdirSync(f.store.root).filter((name) => /^\d+$/.test(name))) {
      const id = Number(name),
        chunk = f.store._manifest(id).tracks.mic.chunks[0];
      fs.truncateSync(f.store._chunkFile(id, chunk.file), 32 * 1024 * 1024 + 1);
    }
    f.store.encryption.decryptBytes = () => assert.fail("Oversized chunk must not be decrypted");
    let metrics;
    await assert.rejects(
      require("../../src/helpers/calibrationPreparation").prepareCalibrationInputs(
        {
          databasePath: f.database.db.name,
          scope: { kind: "all" },
          budget: { notes: 1, rows: 1 },
          store: f.store,
        },
        {
          onClosed(value) {
            metrics = value;
          },
        }
      ),
      { code: "calibration_preparation_memory_limit" }
    );
    assert.equal(metrics.recordingCiphertextBytesFetched, 0);
    assert.equal(metrics.transientHighWaterBytes, 0);
    assert.ok(metrics.connectionClosedMonotonicMs > 0);
  } finally {
    f.close();
  }
});
