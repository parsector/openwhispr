const test = require("node:test");
const assert = require("node:assert/strict");
const { Worker } = require("node:worker_threads");
const { fixture } = require("../lib/calibrationLivenessFixture");
for (const corrupt of [false, true]) {
  test(`P2-4 selected recording without exemplar wipes and accounts ${corrupt ? "failed" : "successful"} authentication`, async () => {
    const f = await fixture(34, 0, undefined, { voicedAudio: true });
    let observed;
    class ObservedWorker extends Worker {
      constructor(_file, options) {
        super(require.resolve("../lib/calibrationCryptoWorker"), options);
        this.on("message", (message) => {
          if (message.type === "cryptoScratch") observed = message;
        });
      }
    }
    try {
      const fs = require("node:fs");
      const note = f.database.db
        .prepare(
          "SELECT id FROM notes WHERE note_type='meeting' AND deleted_at IS NULL AND transcript IS NOT NULL ORDER BY created_at DESC LIMIT 1"
        )
        .get().id;
      const chunk = f.store._manifest(note).tracks.mic.chunks[0];
      const file = f.store._chunkFile(note, chunk.file);
      const size = fs.statSync(file).size;
      if (corrupt) {
        const bytes = fs.readFileSync(file);
        bytes[bytes.length - 1] ^= 1;
        fs.writeFileSync(file, bytes);
        bytes.fill(0);
      }
      const job = { state: "running", progress: {} };
      await require("../../src/helpers/calibrationWorkerClient").run(
        job,
        f.database,
        f.store,
        { kind: "all" },
        { notes: 1, rows: 1 },
        f.model,
        { WorkerClass: ObservedWorker, codecModule: require.resolve("../lib/fakeAudioCodec") }
      );
      assert.equal(job.state, "complete");
      assert.ok(observed.count > 0);
      assert.equal(observed.containedData, true);
      assert.equal(observed.wiped, true);
      assert.equal(job.progress.preparation.transientHighWaterBytes, size * 2 - 28);
      assert.equal(job.progress.preparation.ciphertextBytesFetched, 0);
      assert.equal(job.progress.preparation.recordingCiphertextBytesFetched, size);
      assert.equal(
        job.progress.preparation.recordingPlaintextBytesAuthenticated,
        corrupt ? 0 : size - 28
      );
      assert.equal(job.progress.preparation.plaintextBytesAuthenticated, corrupt ? 0 : size - 28);
      assert.ok(job.progress.preparation.filesystemBytesRead >= size);
    } finally {
      f.close();
    }
  });
}
for (const corrupt of [false, true]) {
  test(`D8 ${corrupt ? "failed" : "successful"} authentication wipes cipher API plaintext intermediates`, async () => {
    const f = await fixture(340, 1, undefined, { voicedAudio: true });
    let observed;
    class ObservedWorker extends Worker {
      constructor(_file, options) {
        super(require.resolve("../lib/calibrationCryptoWorker"), options);
        this.on("message", (message) => {
          if (message.type === "cryptoScratch") observed = message;
        });
      }
    }
    try {
      if (corrupt) {
        const bytes = f.database.db
          .prepare("SELECT ciphertext FROM voice_exemplar_audio WHERE id='approval-0'")
          .get().ciphertext;
        bytes[bytes.length - 1] ^= 1;
        f.database.db
          .prepare("UPDATE voice_exemplar_audio SET ciphertext=? WHERE id='approval-0'")
          .run(bytes);
        bytes.fill(0);
      }
      const job = { state: "running", progress: {} };
      await require("../../src/helpers/calibrationWorkerClient").run(
        job,
        f.database,
        f.store,
        { kind: "all" },
        { notes: 1, rows: 1 },
        f.model,
        { WorkerClass: ObservedWorker, codecModule: require.resolve("../lib/fakeAudioCodec") }
      );
      assert.equal(job.state, "complete");
      assert.ok(observed.count > 0);
      assert.equal(observed.containedData, true);
      assert.equal(observed.wiped, true);
      assert.equal(job.progress.preparation.transientHighWaterBytes, 192116);
      if (corrupt)
        assert.ok(
          job.report.evidence.exclusions.some(
            (row) => row.reason === "exemplar_authentication_failed"
          )
        );
    } finally {
      f.close();
    }
  });
}
