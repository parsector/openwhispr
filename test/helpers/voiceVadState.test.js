const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { probability, diagnostic } = require(path.resolve(process.cwd(), "src/helpers/voiceVadRuntime"));

class Tensor {
  constructor(type, data, dims) {
    Object.assign(this, { type, data, dims });
  }
}

for (const [inputs, outputs] of [
  [["h", "c"], ["new_h", "new_c"]],
  [["h", "c"], ["hN", "cN"]],
  [["state"], ["stateN"]],
]) {
  for (const array of [true, false]) {
    test("Silero " + outputs.join("/") + " carries per stream and resets per clip with " +
      (array ? "array" : "object") + " metadata", async () => {
      const dims = [2, 1, 128];
      const seen = [];
      const session = {
        inputNames: ["speech_chunk", "sr", ...inputs],
        outputNames: ["speech_probs", ...outputs],
        inputMetadata: array
          ? inputs.map((name) => ({ name, shape: dims }))
          : Object.fromEntries(inputs.map((name) => [name, { dimensions: dims }])),
        async run(feeds) {
          assert.deepEqual(feeds.speech_chunk.dims, [1, 512]);
          assert.equal(feeds.sr.data[0], 16000n);
          const result = { speech_probs: { data: [0.92] } };
          seen.push(inputs.map((name) => feeds[name].data[0]));
          for (const [index, name] of inputs.entries()) {
            assert.deepEqual(feeds[name].dims, dims);
            assert.equal(feeds[name].data.length, 256);
            result[outputs[index]] = { data: new Float32Array(256).fill(index + 1) };
          }
          return result;
        },
      };
      const mic = new Map();
      const system = new Map();
      for (const states of [mic, system, mic, system]) {
        assert.equal(await probability(session, { Tensor }, states, new Float32Array(512)), 0.92);
      }
      for (let i = 0; i < 2; i++) {
        const result = await diagnostic(session, { Tensor }, new Float32Array(1024));
        assert.equal(result.voicedSamples, 1024);
      }
      const reset = inputs.map(() => 0);
      const carried = inputs.map((_, i) => i + 1);
      assert.deepEqual(seen, [reset, reset, carried, carried, reset, carried, reset, carried]);
    });
  }
}
