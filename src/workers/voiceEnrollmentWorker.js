const { parentPort } = require("node:worker_threads");
const fs = require("node:fs");
const crypto = require("node:crypto");
const { analyzeWav } = require("../helpers/voiceEnrollmentSuitability");
const { diagnostic } = require("../helpers/voiceVadRuntime");
const { computeFbank, FBANK_NUM_MELS } = require("./speakerFbank");
let ort, speaker, vad, assets, assetHashes;
async function load(paths) {
  const identity = JSON.stringify(paths);
  if (assets === identity) return;
  await speaker?.release();
  await vad?.release();
  speaker = vad = null;
  assets = null;
  ort = require("onnxruntime-node");
  const options = { intraOpNumThreads: 1, interOpNumThreads: 1, executionMode: "sequential" };
  speaker = await ort.InferenceSession.create(paths.speaker, options);
  if (paths.vad && fs.existsSync(paths.vad)) {
    try {
      vad = await ort.InferenceSession.create(paths.vad, options);
    } catch {
      /* diagnostic unavailable */
    }
  }
  assetHashes = Object.fromEntries(
    ["speaker", "vad"].map((name) => {
      const file = paths[name];
      if (!file || !fs.existsSync(file)) return [name, null];
      const bytes = fs.readFileSync(file);
      try {
        return [name, crypto.createHash("sha256").update(bytes).digest("hex")];
      } finally {
        bytes.fill(0);
      }
    })
  );
  assets = identity;
}
parentPort.on("message", async ({ id, wav: bytes, other: otherBytes, options, paths }) => {
  const wav = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const other =
    otherBytes && Buffer.from(otherBytes.buffer, otherBytes.byteOffset, otherBytes.byteLength);
  const started = performance.now();
  try {
    await load(paths);
    const extractor = {
      async extractEmbeddingFromSamples(samples) {
        const fbank = computeFbank(samples);
        if (!fbank) return null;
        try {
          const results = await speaker.run({
            [speaker.inputNames[0]]: new ort.Tensor("float32", fbank.features, [
              1,
              fbank.numFrames,
              FBANK_NUM_MELS,
            ]),
          });
          return new Float32Array(results[Object.keys(results)[0]].data);
        } finally {
          fbank.features.fill(0);
        }
      },
    };
    const result = await analyzeWav(wav, extractor, {
      ...options,
      other,
      vad: vad ? (samples) => diagnostic(vad, ort, samples) : null,
    });
    // Actual asset digests are diagnostic evidence as well as revision inputs.
    result.assets = assetHashes;
    parentPort.postMessage({
      id,
      result,
      metrics: {
        ms: performance.now() - started,
        rss: process.memoryUsage().rss,
        heapUsed: process.memoryUsage().heapUsed,
        arrayBuffers: process.memoryUsage().arrayBuffers,
      },
    });
  } catch {
    parentPort.postMessage({ id, result: { error: "model_unavailable" } });
  } finally {
    wav.fill(0);
    other?.fill(0);
  }
});
