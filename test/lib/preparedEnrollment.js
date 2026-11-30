const analysis = require("../../src/helpers/voiceEnrollmentAnalysis");
const { analyzeWav } = require("../../src/helpers/voiceEnrollmentSuitability");
function configure(database, store, extractor) {
  const service = analysis.configure(database, store, {
    modelIdentity: "deterministic-test-speaker",
    scheduleReview: true,
    run: (wav, options) => analyzeWav(wav, extractor, options),
  });
  return service;
}
async function ready(fn, args) {
  const first = fn(...args);
  const db = args[0].db;
  const pending = db
    .prepare("SELECT 1 FROM voice_analysis_sources WHERE state IN ('queued','running') LIMIT 1")
    .get();
  if (!pending) return first;
  await analysis.whenIdle();
  return fn(...args);
}

module.exports = { configure, ready };
