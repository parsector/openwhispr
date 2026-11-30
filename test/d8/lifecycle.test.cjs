const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture } = require("../lib/calibrationLivenessFixture");
const client = require("../../src/helpers/calibrationWorkerClient");

test("D8 terminal cancellation waits for reader close and PCM release", async () => {
  const f = await fixture(34, 0, undefined, { voicedAudio: true });
  let entered, release, held;
  const extracting = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const job = { state: "running", progress: {} };
  const model = {
    ...f.model,
    extractEmbeddingFromSamples(samples) {
      held = samples;
      assert.ok(samples.some((value) => value !== 0));
      entered();
      return gate;
    },
  };
  const running = client.run(
    job,
    f.database,
    f.store,
    { kind: "all" },
    { notes: 1, rows: 1 },
    model,
    { codecModule: require.resolve("../lib/fakeAudioCodec") }
  );
  try {
    await Promise.race([
      extracting,
      running.then(() => {
        throw Error("No embedding");
      }),
    ]);
    assert.equal(job.readerClosed, true);
    assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    let erased = false;
    const erasure = client.withVoiceErasure(f.store, () => {
      erased = true;
      return { success: true };
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(erased, false);
    assert.equal(job.state, "running");
    release(null);
    assert.deepEqual(await erasure, { success: true });
    await running;
    assert.equal(job.state, "cancelled");
    assert.equal(job.workerStopped, true);
    assert.equal(held.buffer.detached, true);
  } finally {
    release(null);
    job.abortController?.abort();
    await running;
    f.close();
  }
});
