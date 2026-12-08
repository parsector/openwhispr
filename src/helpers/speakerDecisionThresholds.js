const fs = require("node:fs");
const { EMBEDDING_VERSION } = require("../constants/speakerDetection.json");
const { randomUUID } = require("node:crypto");
const {
  hasSupportedAdmission,
  RECOMMENDATION_POLICY,
  validRowEvidence,
} = require("./speakerCalibrationPolicy");

// Guess values until the owner explicitly applies a report from reviewed audio.
const DEFAULTS = Object.freeze({
  similarityFloor: 0.65,
  runnerUpMargin: 0.08,
  minimumVoicedSeconds: 1.6,
  overlapToleranceSeconds: 0.1,
});
const LIMITS = {
  similarityFloor: [0, 1],
  runnerUpMargin: [0, 1],
  minimumVoicedSeconds: [0.1, 10],
  overlapToleranceSeconds: [0, 1],
};
let file = null;
let state = {
  embeddingVersion: EMBEDDING_VERSION,
  values: { ...DEFAULTS },
  status: "uncalibrated",
  statuses: Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, "uncalibrated"])),
  evidence: null,
};

function current() {
  return structuredClone(state);
}
function validAudioFingerprints(evidence, fingerprints) {
  const audio = fingerprints?.audio || {};
  if (evidence.audioFingerprintScope === "row") return validRowEvidence(evidence, fingerprints);
  if (evidence.resultType) return false;
  // Previously applied settings used note aggregates. Preserve their reload path.
  return (
    Object.keys(audio).length === evidence.notes &&
    Object.values(audio).every((hash) => /^[a-f0-9]{64}$/i.test(hash))
  );
}
function validStoredEvidence(evidence) {
  return (
    // Preserve legacy applied settings: invalidating their status would change
    // effectiveFloor() in this claims-only slice. New reports require admission.
    (!evidence?.resultType || hasSupportedAdmission(evidence)) &&
    ["stored-centroid-current-profiles", "reconstructed-row-audio"].includes(evidence?.method) &&
    typeof evidence.reportId === "string" &&
    /^[a-f0-9-]{36}$/i.test(evidence.reportId) &&
    evidence.scope &&
    evidence.reviewedRows >= RECOMMENDATION_POLICY.minimumReviewedRows &&
    evidence.notes >= RECOMMENDATION_POLICY.minimumNotes &&
    evidence.distinctPeople >= RECOMMENDATION_POLICY.minimumPeople &&
    evidence.machineClaims >= RECOMMENDATION_POLICY.minimumMachineClaims &&
    (evidence.calibrationRows ?? evidence.exactClusters) >=
      RECOMMENDATION_POLICY.minimumAnalysisRows &&
    (evidence.method !== "reconstructed-row-audio" || evidence.reconstructedRows > 0) &&
    Array.isArray(evidence.revisions) &&
    evidence.revisions.length === evidence.reviewedRows &&
    Array.isArray(evidence.exclusions) &&
    evidence.exclusions.every((item) => typeof item.reason === "string" && item.reason) &&
    /^[a-f0-9]{64}$/i.test(evidence.fingerprints?.model || "") &&
    /^[a-f0-9]{64}$/i.test(evidence.fingerprints?.profiles || "") &&
    validAudioFingerprints(evidence, evidence.fingerprints)
  );
}
function configure(destination) {
  file = destination;
  state = {
    embeddingVersion: EMBEDDING_VERSION,
    values: { ...DEFAULTS },
    status: "uncalibrated",
    statuses: Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, "uncalibrated"])),
    evidence: null,
  };
  if (!file || !fs.existsSync(file)) return current();
  try {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    validate(saved.values);
    if (saved.embeddingVersion !== EMBEDDING_VERSION) return current();
    const evidenceValid = validStoredEvidence(saved.evidence);
    const statuses = Object.fromEntries(
      Object.keys(DEFAULTS).map((key) => [
        key,
        evidenceValid &&
        saved.statuses?.[key] === "calibrated" &&
        saved.evidence.support?.[key]?.status === "calibrated"
          ? "calibrated"
          : "uncalibrated",
      ])
    );
    state = {
      embeddingVersion: EMBEDDING_VERSION,
      values: {
        ...saved.values,
        // An uncalibrated stored guess must not pin an older default guard.
        runnerUpMargin:
          statuses.runnerUpMargin === "calibrated"
            ? saved.values.runnerUpMargin
            : DEFAULTS.runnerUpMargin,
      },
      status: Object.values(statuses).some((status) => status === "calibrated")
        ? "calibrated"
        : "uncalibrated",
      statuses,
      evidence: evidenceValid ? saved.evidence : null,
    };
    // Make the reset durable too: an older snapshot must not keep supplying
    // the retired guess to another reader of this settings file.
    if (
      statuses.runnerUpMargin !== "calibrated" &&
      saved.values.runnerUpMargin !== DEFAULTS.runnerUpMargin
    ) {
      const temp = `${file}.${randomUUID()}.pending`;
      try {
        fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
        fs.renameSync(temp, file);
      } finally {
        fs.rmSync(temp, { force: true });
      }
    }
  } catch {
    /* corrupt local setting keeps documented guesses */
  }
  return current();
}
function validate(values) {
  if (
    !values ||
    Object.keys(LIMITS).some(
      (key) =>
        !Number.isFinite(values[key]) ||
        values[key] < LIMITS[key][0] ||
        values[key] > LIMITS[key][1]
    )
  )
    throw Error("Invalid speaker decision thresholds");
}
function apply(values, report = null) {
  validate(values);
  const validReport =
    report?.version === 3 &&
    hasSupportedAdmission(report) &&
    report?.synthetic === false &&
    ["stored-centroid-current-profiles", "reconstructed-row-audio"].includes(report?.method) &&
    typeof report.id === "string" &&
    /^[a-f0-9-]{36}$/i.test(report.id) &&
    report.scope &&
    report.evidence?.reviewedRows >= RECOMMENDATION_POLICY.minimumReviewedRows &&
    report.evidence?.notes >= RECOMMENDATION_POLICY.minimumNotes &&
    report.evidence?.distinctPeople >= RECOMMENDATION_POLICY.minimumPeople &&
    report.evidence?.machineClaims >= RECOMMENDATION_POLICY.minimumMachineClaims &&
    (report.evidence?.calibrationRows ?? report.evidence?.exactClusters) >=
      RECOMMENDATION_POLICY.minimumAnalysisRows &&
    (report.method !== "reconstructed-row-audio" || report.evidence?.reconstructedRows > 0) &&
    Array.isArray(report.evidence.revisions) &&
    report.evidence.revisions.length === report.evidence.reviewedRows &&
    Array.isArray(report.evidence.exclusions) &&
    report.evidence.exclusions.every((item) => typeof item.reason === "string" && item.reason) &&
    /^[a-f0-9]{64}$/i.test(report.fingerprints?.model || "") &&
    /^[a-f0-9]{64}$/i.test(report.fingerprints?.profiles || "") &&
    validRowEvidence(report.evidence, report.fingerprints) &&
    report.analyses?.calibration?.winner?.right + report.analyses?.calibration?.winner?.wrong > 0;
  const statuses = Object.fromEntries(
    Object.keys(LIMITS).map((key) => [
      key,
      validReport &&
      ["similarityFloor", "runnerUpMargin"].includes(key) &&
      report.support?.[key]?.status === "calibrated" &&
      report.support[key].method === report.method &&
      report.support[key].rows >= RECOMMENDATION_POLICY.minimumAnalysisRows &&
      report.support[key].machineClaims >= RECOMMENDATION_POLICY.minimumMachineClaims &&
      report.recommended?.[key] === values[key]
        ? "calibrated"
        : "uncalibrated",
    ])
  );
  const next = {
    embeddingVersion: EMBEDDING_VERSION,
    values: Object.fromEntries(Object.keys(LIMITS).map((key) => [key, values[key]])),
    status: Object.values(statuses).some((status) => status === "calibrated")
      ? "calibrated"
      : "uncalibrated",
    statuses,
    evidence: validReport
      ? {
          reportId: report.id,
          method: report.method,
          scope: report.scope,
          ...report.evidence,
          fingerprints: report.fingerprints,
          support: report.support,
          resultType: report.resultType,
          failedCriteria: report.failedCriteria,
          policy: report.policy,
          validation: report.validation,
          evidenceScope: report.evidenceScope,
          uncertainty: report.uncertainty,
        }
      : null,
  };
  if (file) {
    const temp = `${file}.${randomUUID()}.pending`;
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  state = next;
  return current();
}
function restore(previous) {
  validate(previous.values);
  const next =
    previous.embeddingVersion === EMBEDDING_VERSION
      ? structuredClone(previous)
      : {
          embeddingVersion: EMBEDDING_VERSION,
          values: { ...DEFAULTS },
          status: "uncalibrated",
          statuses: Object.fromEntries(Object.keys(DEFAULTS).map((key) => [key, "uncalibrated"])),
          evidence: null,
        };
  // Calibration undo can restore a snapshot saved before the default changed.
  if (next.statuses?.runnerUpMargin !== "calibrated")
    next.values.runnerUpMargin = DEFAULTS.runnerUpMargin;
  if (file) {
    const temp = `${file}.${randomUUID()}.pending`;
    try {
      fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
  }
  state = next;
  return current();
}
function effectivePolicy() {
  // Configured guesses remain effective until the owner applies other values.
  return { ...state.values };
}
function effectiveFloor() {
  return effectivePolicy().similarityFloor;
}
module.exports = { DEFAULTS, configure, current, apply, restore, effectiveFloor, effectivePolicy };
