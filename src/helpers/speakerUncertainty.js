const { effectivePolicy } = require("./speakerDecisionThresholds");
// Reasons are emitted only when the corresponding measurement exists. Keep the
// row payload open-ended so later analyzers can add evidence without migration.
function matchReason(best, runnerUp) {
  if (!best) return null;
  if (runnerUp && best.score - runnerUp.score < effectivePolicy().runnerUpMargin) {
    return { reason: "close_match", candidates: [best.name, runnerUp.name] };
  }
  if (best.score <= effectivePolicy().similarityFloor) return { reason: "not_sure" };
  return null;
}

function shortSpanReason(span) {
  return span &&
    Number.isFinite(span.start) &&
    Number.isFinite(span.end) &&
    span.end - span.start < effectivePolicy().minimumVoicedSeconds
    ? { reason: "too_short" }
    : null;
}

function changedAfterFinalReason(priorName, finalName) {
  return priorName && priorName !== finalName ? { reason: "changed_after_final" } : null;
}

module.exports = { matchReason, shortSpanReason, changedAfterFinalReason };
