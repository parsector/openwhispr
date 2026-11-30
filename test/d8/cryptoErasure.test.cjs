const test = require("node:test");
const assert = require("node:assert/strict");
const { Worker } = require("node:worker_threads");
const { fixture } = require("../lib/calibrationLivenessFixture");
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
