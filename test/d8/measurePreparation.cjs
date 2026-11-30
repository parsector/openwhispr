// The same runner can measure an archived baseline or the assigned checkout.
// Only the fixture directory and the chosen checkout's disposable job scratch
// are written. No production database, model, codec, credentials, or library.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const root = path.resolve(process.argv[2] || path.join(__dirname, "../.."));
const measuredRuns = Number(process.argv[3] || 10);
const unrelatedMiB = Number(process.argv[4] || 16);
const approved = Number(process.argv[5] || 0);
const { fixture } = require(path.join(root, "test/lib/calibrationLivenessFixture"));
const { runJob } = require(path.join(root, "src/helpers/speakerInAppCalibration"));

const deferred = () => {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

async function measure(f, iteration) {
  const entered = deferred(),
    released = deferred();
  const job = { state: "running", progress: {} };
  const artifacts = new Map();
  const base = `${f.store.root}.calibration-jobs`;
  let firstEmbeddingMs = null,
    peakRssBytes = process.memoryUsage().rss;
  const observe = () => {
    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);
    if (!fs.existsSync(base)) return;
    let files;
    try {
      files = fs.readdirSync(base, { recursive: true });
    } catch (error) {
      // Worker cleanup can remove a nested cache directory during traversal.
      if (error.code === "ENOENT") return;
      throw error;
    }
    for (const name of files) {
      const stat = fs.statSync(path.join(base, name), { throwIfNoEntry: false });
      if (stat?.isFile())
        artifacts.set(
          name.replace(/^run-[^/\\]+/, "run"),
          Math.max(artifacts.get(name.replace(/^run-[^/\\]+/, "run")) || 0, stat.size)
        );
    }
  };
  const model = {
    ...f.model,
    async extractEmbeddingFromSamples(samples) {
      if (firstEmbeddingMs === null) firstEmbeddingMs = performance.now() - start;
      entered.resolve();
      await released.promise;
      const vector = await f.model.extractEmbeddingFromSamples(samples);
      return approved
        ? vector.slice(
            0,
            require(path.join(root, "src/constants/speakerDetection.json")).EMBEDDING_DIM
          )
        : vector;
    },
  };
  const timer = setInterval(observe, 5);
  const start = performance.now();
  const day = new Date().toISOString().slice(0, 10);
  const scope = approved ? { kind: "range", from: day, to: day } : { kind: "all" };
  const running = runJob(job, f.database, f.store, scope, { notes: 1, rows: 1 }, model, {
    codecModule: path.join(root, "test/lib/fakeAudioCodec.js"),
  });
  let copiedUnrelatedCiphertextBytes = 0;
  try {
    await Promise.race([
      entered.promise,
      running.then(() => {
        throw new Error("No embedding requested");
      }),
    ]);
    observe();
    // This length-only inspection is benchmark instrumentation, outside the
    // worker, while the releasable model gate is held. It fetches no BLOB.
    const SQLite = require(path.join(root, "node_modules/better-sqlite3"));
    for (const directory of fs.readdirSync(base)) {
      const snapshotPath = path.join(base, directory, "snapshot.db");
      if (!fs.existsSync(snapshotPath)) continue;
      const snapshot = new SQLite(snapshotPath, { readonly: true, fileMustExist: true });
      try {
        copiedUnrelatedCiphertextBytes += snapshot
          .prepare("SELECT length(ciphertext) AS n FROM unrelated_application_ciphertext")
          .get().n;
      } finally {
        snapshot.close();
      }
    }
    released.resolve();
    await running;
    const totalCompletionMs = performance.now() - start;
    assert.equal(job.state, "complete");
    assert.equal(job.progress.processedRows, 1);
    assert.equal(job.report.evidence.selectedNotes, 1);
    return {
      iteration,
      firstEmbeddingMs,
      totalCompletionMs,
      peakRssBytes,
      rowLogicalBytesRead: job.report.evidence.bytesRead,
      preparation:
        job.report.preparation ||
        job.report.diagnostics?.preparation ||
        job.progress.preparation ||
        null,
      copiedUnrelatedCiphertextBytes,
      scratchFiles: Object.fromEntries(artifacts),
      scratchAfterCleanup: fs.readdirSync(base),
      metrics: job.metrics,
    };
  } finally {
    clearInterval(timer);
    released.resolve();
    if (job.state === "running") job.abortController?.abort();
    await running.catch(() => {});
  }
}

const percentile = (values, p) =>
  [...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1];
async function main() {
  assert.ok(Number.isInteger(measuredRuns) && measuredRuns >= 10);
  const f = await fixture(340, approved, root);
  try {
    // Fixture creation crosses wall-clock seconds. Give every series the same
    // deterministic newest note so logical payload comparisons use one row.
    f.database.db.exec(
      "UPDATE notes SET created_at=datetime(date('now'), '+' || id || ' seconds') WHERE note_type='meeting'"
    );
    // Keep genuine, current-space global references outside the analysis scope,
    // so even the one-row series must authenticate them before row embedding.
    if (approved)
      f.database.db.exec(
        `UPDATE voice_exemplar_audio SET meeting_date='1900-01-01', embedding=substr(embedding,1,${require(path.join(root, "src/constants/speakerDetection.json")).EMBEDDING_DIM * 4})`
      );
    f.database.db.exec(
      "CREATE TABLE unrelated_application_ciphertext(id INTEGER PRIMARY KEY, ciphertext BLOB)"
    );
    const ciphertext = f.store.encryption.encryptBytes(Buffer.alloc(unrelatedMiB * 1024 * 1024, 5));
    f.database.db
      .prepare("INSERT INTO unrelated_application_ciphertext VALUES(1, ?)")
      .run(ciphertext);
    console.log(
      JSON.stringify({
        type: "conditions",
        root,
        node: process.version,
        arch: process.arch,
        affinity: fs
          .readFileSync("/proc/self/status", "utf8")
          .match(/^Cpus_allowed_list:\s*(.*)$/m)?.[1],
        selectedNotes: 1,
        selectedRows: 1,
        fixtureNotes: 34,
        fixtureRows: 340,
        approved,
        unrelatedMiB,
        unrelatedCiphertextBytes: ciphertext.length,
        cache:
          "One fixture per series, no OS-cache eviction. Fresh worker/connection per job; subsequent runs use a warm process and OS caches.",
        codec: "test/lib/fakeAudioCodec.js",
        model: "deterministic releasable async stub",
      })
    );
    console.log(JSON.stringify({ type: "startup-warmup", ...(await measure(f, "warmup")) }));
    const results = [];
    for (let i = 0; i < measuredRuns; i++) {
      const result = await measure(f, i + 1);
      results.push(result);
      console.log(JSON.stringify({ type: "measured", ...result }));
    }
    const summary = { type: "summary", measuredRuns };
    for (const key of [
      "firstEmbeddingMs",
      "totalCompletionMs",
      "peakRssBytes",
      "rowLogicalBytesRead",
      "copiedUnrelatedCiphertextBytes",
    ]) {
      const values = results.map((result) => result[key]);
      const ordered = [...values].sort((a, b) => a - b);
      summary[key] = {
        median:
          (ordered[Math.floor((values.length - 1) / 2)] +
            ordered[Math.ceil((values.length - 1) / 2)]) /
          2,
        p95: percentile(values, 0.95),
      };
    }
    console.log(JSON.stringify(summary));
  } finally {
    f.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
