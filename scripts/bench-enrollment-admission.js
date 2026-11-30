// Run with the existing speaker and Silero model files (no download or new model).
const { Worker } = require("node:worker_threads");
const { monitorEventLoopDelay } = require("node:perf_hooks");
const path = require("node:path");
const fs = require("node:fs");
const [speaker, vad, speechFile] = process.argv.slice(2);
if (!speaker || !vad)
  throw Error(
    "Usage: node scripts/bench-enrollment-admission.js SPEAKER.onnx SILERO.onnx [canonical-speech.wav]"
  );
function clip(seconds, amplitude = 10000) {
  const bytes = Buffer.alloc(44 + 48000 * seconds);
  bytes.write("RIFF");
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(24000, 24);
  bytes.writeUInt32LE(48000, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  for (let i = 0; i < seconds * 24000; i++)
    bytes.writeInt16LE(Math.round(amplitude * Math.sin(i / 24)), 44 + i * 2);
  return bytes;
}
async function main() {
  const baselineRss = process.memoryUsage().rss;
  let peakRss = baselineRss;
  const memoryTimer = setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage().rss);
  }, 10);
  const worker = new Worker(path.resolve(__dirname, "../src/workers/voiceEnrollmentWorker.js"));
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  const corpus = [
    ["cold-3.5s-tone", clip(3.5)],
    ["warm-3.5s-tone", clip(3.5)],
    ["warm-8s-tone", clip(8)],
    ["silence", clip(3.5, 0)],
  ];
  if (speechFile)
    corpus.push(
      ["speech", fs.readFileSync(speechFile)],
      ["silence-after-speech", clip(3.5, 0)],
      ["speech-repeat", fs.readFileSync(speechFile)]
    );
  const measurements = [];
  try {
    for (const [name, wav] of corpus) {
      const start = performance.now();
      const output = await new Promise((resolve, reject) => {
        const onMessage = (value) => {
          worker.off("error", reject);
          resolve(value);
        };
        worker.once("message", onMessage);
        worker.once("error", reject);
        worker.postMessage({
          id: name,
          wav,
          options: { expectedSamples: (wav.length - 44) / 2 },
          paths: { speaker, vad },
        });
      });
      if (output.result.error) throw Error(output.result.error);
      measurements.push({ name, vad: output.result.vad });
      console.log(
        JSON.stringify({
          name,
          wallMs: performance.now() - start,
          rssDelta: output.metrics?.rss - baselineRss,
          ...output.metrics,
          vad: output.result.vad,
          consistency: output.result.consistency,
          suitability:
            require("../src/helpers/voiceEnrollmentSuitability").evaluateEnrollmentSuitability({
              analysis: output.result,
            }),
          assets: output.result.assets,
        })
      );
    }
    if (speechFile)
      require("node:assert/strict").deepEqual(
        measurements.find((item) => item.name === "speech").vad,
        measurements.find((item) => item.name === "speech-repeat").vad
      );
    console.log(
      JSON.stringify({
        baselineRss,
        peakRss,
        eventLoopP99Ms: lag.percentile(99) / 1e6,
        eventLoopMaxMs: lag.max / 1e6,
        maxDescriptors: 1,
        maxActiveJobs: 1,
        platform: process.platform,
        arch: process.arch,
      })
    );
  } finally {
    clearInterval(memoryTimer);
    lag.disable();
    await worker.terminate();
    for (const [, bytes] of corpus) bytes.fill(0);
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
