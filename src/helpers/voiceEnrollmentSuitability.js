const { EMBEDDING_DIM, EMBEDDING_VERSION } = require("../constants/speakerDetection.json");
const { pcmIdentity } = require("./voiceRecordingIdentity");
const { durationMatches } = require("./voiceAudioIntegrity");

const RATE = 24000;
const RECIPE = `enrollment-1:pcm24-linear16:three3s:embedding-${EMBEDDING_VERSION}:silero-live-1`;
const calibration = Object.freeze({
  ownSimilarity: { value: 0.65, status: "uncalibrated" },
  minRms: { value: 0.01, status: "uncalibrated" },
  clippingFraction: { value: 0.01, status: "uncalibrated" },
  echoCorrelation: { value: 0.88, status: "uncalibrated" },
});
function unit(values) {
  if (!values || values.length !== EMBEDDING_DIM || [...values].some((v) => !Number.isFinite(v)))
    return null;
  const norm = Math.hypot(...values);
  return norm ? Array.from(Float32Array.from(values, (v) => v / norm)) : null;
}
function cosine(a, b) {
  return a.reduce((sum, v, i) => sum + v * b[i], 0);
}

// The only admission policy. Historical diagnostics never revoke consent;
// callers decide separately whether a historical vector can be migrated.
function evaluateEnrollmentSuitability({
  analysis,
  structuralReason = null,
  purpose = "approval",
}) {
  const answer = (state, reason) => ({ state, reason, recipe: RECIPE });
  if (structuralReason) return answer("ineligible", structuralReason);
  if (!analysis) return answer("pending", "analysing");
  if (analysis.recipe !== RECIPE) return answer("pending", "analysing");
  if (analysis.error) return answer("unavailable", analysis.error);
  if (!Number.isInteger(analysis.samples) || !analysis.canonical || !analysis.coverage)
    return answer("unavailable", "audio");
  if (analysis.samples < RATE * 3) return answer("ineligible", "short");
  if ((analysis.expectedSamples ?? analysis.samples) > RATE * 8)
    return answer("ineligible", "long");
  if (
    !["clear", "echo"].includes(analysis.echo) &&
    !(purpose === "historical" && analysis.echo === "absent")
  )
    return answer("unavailable", "echo_unknown");
  if (analysis.echo === "echo") return answer("ineligible", "overlap");
  if (!Number.isFinite(analysis.rms) || !Number.isFinite(analysis.clippingFraction))
    return answer("unavailable", "audio");
  if (analysis.rms < calibration.minRms.value) return answer("ineligible", "quiet");
  if (analysis.clippingFraction > calibration.clippingFraction.value)
    return answer("ineligible", "clipped");
  if (
    !Array.isArray(analysis.consistency) ||
    analysis.consistency.length !== 3 ||
    analysis.consistency.some((v) => !Number.isFinite(v))
  )
    return answer("unavailable", "embedding_unavailable");
  if (analysis.consistency.some((v) => v < calibration.ownSimilarity.value))
    return answer("ineligible", "inconsistent");
  if (!unit(analysis.embedding)) return answer("unavailable", "embedding_unavailable");
  // VAD is deliberately diagnostic only. Profile compatibility/graduation and
  // historical consent are deliberately outside this function.
  return { ...answer("ready", null), purpose };
}
function resample(wav, start, length) {
  const samples = (wav.length - 44) / 2;
  const mono = new Float32Array(Math.round((length * 16000) / RATE));
  for (let i = 0; i < mono.length; i++) {
    const source = start + (i * RATE) / 16000;
    const lo = Math.floor(source),
      hi = Math.min(samples - 1, lo + 1);
    const a = wav.readInt16LE(44 + lo * 2) / 32768;
    const b = wav.readInt16LE(44 + hi * 2) / 32768;
    mono[i] = a + (b - a) * (source - lo);
  }
  return mono;
}
function echoLike(wav, other) {
  let dot = 0,
    left = 0,
    right = 0;
  for (let i = 44; i < wav.length; i += 48) {
    const a = wav.readInt16LE(i),
      b = other.readInt16LE(i);
    dot += a * b;
    left += a * a;
    right += b * b;
  }
  return left > 0 && right > 0 && dot / Math.sqrt(left * right) > calibration.echoCorrelation.value;
}
async function analyzeWav(
  wav,
  extractor,
  { expectedSamples, other = null, echoRequired = false, vad } = {}
) {
  const result = {
    recipe: RECIPE,
    canonical: false,
    coverage: false,
    echo: echoRequired ? "unknown" : "absent",
    vad: { state: "unavailable", reason: "model_unavailable", recipe: "silero-live-1" },
  };
  try {
    result.pcmHash = pcmIdentity(wav);
    result.canonical = true;
    result.samples = (wav.length - 44) / 2;
    result.expectedSamples = expectedSamples ?? result.samples;
    result.coverage =
      expectedSamples == null || durationMatches(result.samples / 24, expectedSamples);
    if (!result.coverage) return result;
    if (echoRequired && other) {
      result.otherPcmHash = pcmIdentity(other);
      if (other.length === wav.length) result.echo = echoLike(wav, other) ? "echo" : "clear";
    }
    let power = 0,
      clipped = 0;
    for (let i = 44; i < wav.length; i += 2) {
      const a = wav.readInt16LE(i);
      power += a * a;
      if (Math.abs(a) >= 32750) clipped++;
    }
    result.rms = Math.sqrt(power / result.samples) / 32768;
    result.clippedSamples = clipped;
    result.clippingFraction = clipped / result.samples;
    if (vad) {
      const mono = resample(wav, 0, result.samples);
      try {
        result.vad = await vad(mono);
      } catch {
        result.vad = { state: "unavailable", reason: "inference_failed", recipe: "silero-live-1" };
      } finally {
        mono.fill(0);
      }
    }
    if (
      result.samples < RATE * 3 ||
      result.expectedSamples > RATE * 8 ||
      result.rms < calibration.minRms.value ||
      result.clippingFraction > calibration.clippingFraction.value
    )
      return result;
    const windows = [];
    result.windows = [];
    for (let k = 0; k < 3; k++) {
      const start = Math.round(((result.samples - RATE * 3) * k) / 2);
      result.windows.push([start, start + RATE * 3]);
      const mono = resample(wav, start, RATE * 3);
      let normalized;
      try {
        normalized = unit(await extractor.extractEmbeddingFromSamples(mono));
      } finally {
        mono.fill(0);
      }
      if (!normalized) return result;
      windows.push(normalized);
    }
    result.consistency = [
      cosine(windows[0], windows[1]),
      cosine(windows[0], windows[2]),
      cosine(windows[1], windows[2]),
    ];
    result.embedding = unit(
      Float32Array.from(
        { length: EMBEDDING_DIM },
        (_, i) => windows.reduce((sum, w) => sum + w[i], 0) / 3
      )
    );
  } catch {
    result.error = result.canonical ? "embedding_unavailable" : "audio";
  }
  return result;
}
module.exports = { RATE, RECIPE, calibration, evaluateEnrollmentSuitability, analyzeWav, resample };
