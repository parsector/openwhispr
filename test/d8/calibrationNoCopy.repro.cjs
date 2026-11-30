const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { Worker } = require("node:worker_threads");
const { fixture } = require("../lib/calibrationLivenessFixture");
const { run } = require("../../src/helpers/calibrationWorkerClient");

test("D8 one-row calibration never creates or reads a database copy", async () => {
  const f = await fixture(340, 0);
  let release, entered;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const embedding = new Promise((resolve) => {
    entered = resolve;
  });
  const artifacts = new Set();
  const model = {
    ...f.model,
    async extractEmbeddingFromSamples(samples) {
      const base = `${f.store.root}.calibration-jobs`;
      for (const entry of fs.readdirSync(base, { recursive: true })) artifacts.add(entry);
      entered();
      await held;
      return f.model.extractEmbeddingFromSamples(samples);
    },
  };
  class ObservedWorker extends Worker {
    constructor(_filename, options) {
      super(require.resolve("../lib/calibrationNoCopyWorker"), options);
    }
  }
  const job = { state: "running", progress: {} };
  let running;
  try {
    f.database.db.exec(
      "CREATE TABLE unrelated_application_ciphertext(id INTEGER PRIMARY KEY, ciphertext BLOB)"
    );
    const ciphertext = f.store.encryption.encryptBytes(Buffer.alloc(16 * 1024 * 1024, 5));
    f.database.db
      .prepare("INSERT INTO unrelated_application_ciphertext VALUES(1, ?)")
      .run(ciphertext);
    running = run(job, f.database, f.store, { kind: "all" }, { notes: 1, rows: 1 }, model, {
      livePreparation: true,
      WorkerClass: ObservedWorker,
      codecModule: require.resolve("../lib/fakeAudioCodec"),
    });
    await Promise.race([
      embedding,
      running.then(() => {
        throw new Error("No embedding requested");
      }),
    ]);
    release();
    await running;
    assert.equal(job.state, "complete");
    assert.equal(job.progress.processedRows, 1);
    assert.equal(job.report.evidence.selectedNotes, 1);
    assert.ok(![...artifacts].some((file) => /\.(db|sqlite|sqlite3)(-|$)/i.test(file)));
    assert.deepEqual(fs.readdirSync(`${f.store.root}.calibration-jobs`), []);
  } finally {
    release();
    job.abortController?.abort();
    await running?.catch(() => {});
    f.close();
  }
});
