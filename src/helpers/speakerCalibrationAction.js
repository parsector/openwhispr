const { randomUUID } = require("node:crypto");
const thresholds = require("./speakerDecisionThresholds");
const history = require("./speakerGlobalHistory");
const { hasSupportedAdmission, validRowEvidence } = require("./speakerCalibrationPolicy");
function ensure(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS speaker_calibration_actions (
    id TEXT PRIMARY KEY, snapshot TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
}
function apply(database, report) {
  const { marker, validations, modelGuards } = require("./calibrationValidationMarker");
  if (report?.preparationVersion === 1) {
    const expected = validations.get(report);
    validations.delete(report);
    const checkModel = modelGuards.get(report);
    modelGuards.delete(report);
    if (!expected) throw Error("Run calibration validation before applying");
    const db = database.db;
    const timeout = db.pragma("busy_timeout", { simple: true });
    const previous = thresholds.current();
    let applied = false;
    try {
      db.pragma("busy_timeout=0");
      return db
        .transaction(() => {
          if (marker(database) !== expected)
            throw Error("Calibration evidence changed; run calibration again");
          checkModel?.();
          const result = applyReserved(database, report);
          applied = true;
          return result;
        })
        .immediate();
    } catch (error) {
      if (applied) thresholds.restore(previous);
      if (/^SQLITE_(BUSY|LOCKED)/.test(error.code || ""))
        throw Object.assign(
          require("./calibrationNativeReader").refusal("calibration_db_busy", error),
          { phase: "finishing" }
        );
      throw error;
    } finally {
      db.pragma(`busy_timeout=${timeout}`);
    }
  }
  return applyReserved(database, report);
}
function applyReserved(database, report) {
  const db = database.db;
  ensure(db);
  if (
    !report ||
    report.version !== 3 ||
    !hasSupportedAdmission(report) ||
    !validRowEvidence(report.evidence, report.fingerprints) ||
    !["stored-centroid-current-profiles", "reconstructed-row-audio"].includes(report.method) ||
    !Object.keys(report.recommended || {}).length ||
    Object.keys(report.recommended).some(
      (key) => !["similarityFloor", "runnerUpMargin"].includes(key)
    )
  )
    throw Error("No supported in-app calibration recommendation");
  const previous = thresholds.current();
  const values = { ...previous.values, ...report.recommended };
  const id = randomUUID();
  let next;
  try {
    next = db.transaction(() => {
      const applied = thresholds.apply(values, report);
      const snapshot = {
        previous,
        next: applied,
        reportId: report.id,
        revisions: report.evidence.revisions,
        fingerprints: report.fingerprints,
        exclusions: report.evidence.exclusions,
      };
      db.prepare("INSERT INTO speaker_calibration_actions (id, snapshot) VALUES (?, ?)").run(
        id,
        JSON.stringify(snapshot)
      );
      history.add(db, { id, kind: "calibration", label: "Speaker calibration" });
      return applied;
    })();
  } catch (error) {
    thresholds.restore(previous);
    throw error;
  }
  return { success: true, id, ...next };
}
function undo(database, id) {
  const db = database.db;
  ensure(db);
  if (history.latest(db)?.id !== id || !history.canUndo(db, id))
    return { success: false, error: "later_change" };
  const action = db
    .prepare("SELECT snapshot FROM speaker_calibration_actions WHERE id = ?")
    .get(id);
  if (!action) return { success: false, error: "action_missing" };
  const snapshot = JSON.parse(action.snapshot);
  const beforeUndo = thresholds.current();
  let result;
  try {
    result = db.transaction(() => {
      const restored = thresholds.restore(snapshot.previous);
      db.prepare("DELETE FROM speaker_calibration_actions WHERE id = ?").run(id);
      history.remove(db, id);
      return restored;
    })();
  } catch (error) {
    thresholds.restore(beforeUndo);
    throw error;
  }
  return { success: true, ...result };
}
module.exports = { apply, undo };
