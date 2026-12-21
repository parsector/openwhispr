// A correction changes a note transcript and its run-scoped mapping in one
// SQLite transaction. The in-memory identifier is changed only after commit.
const FIELDS = [
  "speaker",
  "speakerName",
  "speakerIsPlaceholder",
  "speakerStatus",
  "speakerLocked",
  "speakerLockSource",
  "suggestedName",
  "suggestedProfileId",
  "uncertainty",
  "machineReason",
  "speakerDecision",
  "speakerReviewRequired",
];
const {
  readTranscriptDocument,
  writeTranscriptDocument,
  normalizeRowIds,
} = require("./transcriptDocument");
const {
  readSpeakerActionLog,
  appendAction,
  removeNewestAction,
  newestAvailableAction,
  MAX_ACTION_LOG_BYTES,
} = require("./speakerActionLog");
const globalHistory = require("./speakerGlobalHistory");
const debugLogger = require("./debugLogger");
const MAX_CORRECTION_BYTES = MAX_ACTION_LOG_BYTES;
const rejectFullHistory = (recoverableBy) => {
  const error = new Error("history_full");
  error.code = "history_full";
  error.recoverableBy = recoverableBy;
  throw error;
};
const SPLIT_FIELDS = [
  "speaker",
  "speakerName",
  "speakerIsPlaceholder",
  "speakerStatus",
  "unknownNumber",
  "uncertainty",
  "speakerLocked",
  "speakerLockSource",
  "machineReason",
  "speakerDecision",
];
const mappingKey = (runId, clusterId) => `run:${runId || "legacy"}:${clusterId}`;
const snapshot = (row) =>
  Object.fromEntries(FIELDS.filter((key) => row[key] !== undefined).map((key) => [key, row[key]]));
const restore = (row, previous) => {
  const next = { ...row };
  for (const key of FIELDS) delete next[key];
  Object.assign(next, previous);
  return next;
};
const parse = (raw, noteId) => normalizeRowIds(readTranscriptDocument(raw).rows, noteId);
function applySpeakerCorrection(database, identifier, request) {
  const { noteId, id } = request;
  if (!noteId || !id || !["apply", "split", "splitTurn", "undo"].includes(request.type))
    return { success: false, error: "invalid_request" };
  let committedMapping = null;
  let committedProfileId = null;
  let anchorInput = null;
  let dismissedReconsideration = null;
  const invalidatedClusters = new Set();
  const run = database.db.transaction(() => {
    const note = database.getNote(noteId);
    if (!note) return { success: false, error: "note_missing" };
    const log = readSpeakerActionLog(note);
    if (log.quarantined) return { success: false, error: "history_quarantined" };
    const unavailable =
      request.type === "undo" && globalHistory.status(database.db, id, noteId)?.unavailable_reason;
    if (unavailable) return { success: false, error: unavailable };
    if (request.type === "undo" && !globalHistory.canUndo(database.db, id, noteId))
      return { success: false, error: "later_change" };
    let nextLog = log;
    const saved = parse(note.transcript, note.client_note_id || noteId);
    const byId = new Map(saved.map((row) => [row.id, row]));
    // Live rows may not have reached the periodic save yet. They are included
    // once, while rows persisted during the IPC await remain in the note.
    for (const row of normalizeRowIds(request.rows || [], note.client_note_id || noteId))
      if (row?.id && !byId.has(row.id)) byId.set(row.id, row);
    let rows = [...byId.values()];
    let splitReport = null;
    let affectedRowIds = [];
    if (
      request.newSpeaker &&
      !saved.some((row) => row.speaker === request.newSpeaker && !row.deleted)
    )
      return { success: false, error: "target_missing" };
    if (request.type === "apply") {
      const { scope, target, name, profileId, email } = request;
      if (
        profileId != null &&
        typeof database.db.prepare === "function" &&
        !database.db.prepare("SELECT 1 FROM speaker_profiles WHERE id = ?").get(profileId)
      )
        return { success: false, error: "person_missing" };
      if (!["row", "selected", "cluster"].includes(scope))
        return { success: false, error: "invalid_request" };
      const ids = new Set(request.rowIds || []);
      const affected = rows.filter(
        (row) =>
          !row.deleted &&
          (scope === "cluster"
            ? row.diarizationRunId === target?.runId && row.speaker === target?.clusterId
            : ids.has(row.id))
      );
      if (!affected.length) return { success: false, error: "target_missing" };
      for (const row of affected)
        if (row.diarizationRunId === identifier?.activeRunId && row.speaker)
          invalidatedClusters.add(row.speaker);
      if (scope === "cluster")
        anchorInput = {
          speakerId: target.clusterId,
          runId: target.runId,
          noteId,
          rows: affected.map((row) => ({ ...row })),
          name,
        };
      // Naming is the only step that links an attendee identity to transcript rows.
      // Register this note first so a speaker can reuse its attendee-only person.
      const canPersistIdentity = name && profileId == null && database.createNamedSpeakerProfile;
      if (canPersistIdentity && note.participants)
        require("./peopleActions").registerAttendees(database, noteId);
      const normalized = (value) =>
        String(value || "")
          .normalize("NFKC")
          .trim()
          .replace(/\s+/g, " ")
          .toLocaleLowerCase();
      const profiles = canPersistIdentity
        ? database.db
            .prepare("SELECT id, display_name, email FROM speaker_profiles ORDER BY id")
            .all()
        : [];
      const emailMatches = profiles.filter(
        (p) => normalized(email) && normalized(p.email) === normalized(email)
      );
      const matches = emailMatches.length
        ? emailMatches
        : profiles.filter(
            (p) =>
              normalized(p.display_name) === normalized(name) && (!normalized(email) || !p.email)
          );
      // An ambiguous label is still a valid note edit. Only an unambiguous
      // identity may link it to a person.
      const existingProfile = matches.length === 1 ? matches[0] : null;
      const createdProfile =
        canPersistIdentity && matches.length === 0
          ? database.createNamedSpeakerProfile(name, email)
          : null;
      const chosenProfileId = profileId ?? existingProfile?.id ?? createdProfile?.id ?? null;
      committedProfileId = chosenProfileId;
      const key = scope === "cluster" ? mappingKey(target.runId, target.clusterId) : null;
      const before = key
        ? database.getSpeakerRunMapping(noteId, target.runId, target.clusterId)
        : null;
      // The empty string is the durable run-mapping sentinel for explicit Unknown.
      const after = key ? { display_name: name ?? "", profile_id: chosenProfileId } : null;
      affectedRowIds = affected.map((row) => row.id);
      const affectedSet = new Set(affectedRowIds);
      const snapshots = {};
      const timestamp = new Date().toISOString();
      const sequence = log.nextSequence;
      const initialAttribution =
        !!name &&
        affected.every(
          (row) =>
            !row.speakerName &&
            !row.speakerLocked &&
            !Number(row.correctionRevision) &&
            !log.actions.some((action) => action.event?.affectedRowIds?.includes(row.id))
        );
      rows = rows.map((row) => {
        if (!affectedSet.has(row.id)) return row;
        const previous = snapshot(row);
        const next = {
          ...row,
          ...(request.newSpeaker ? { speaker: request.newSpeaker } : {}),
          speakerName: name || undefined,
          speakerIsPlaceholder: !name,
          speakerStatus: "locked",
          speakerLocked: true,
          speakerLockSource: "user",
          speakerReviewRequired: false,
          correctionRevision: initialAttribution ? 0 : (Number(row.correctionRevision) || 0) + 1,
          suggestedName: undefined,
          suggestedProfileId: chosenProfileId ?? undefined,
          uncertainty: undefined,
          machineReason: undefined,
        };
        snapshots[row.id] = { previous, next: snapshot(next) };
        return next;
      });
      const event = {
        id,
        noteId,
        rowId: affected[0].id,
        scope,
        actor: "user",
        timestamp,
        sequence,
        diarizationRunId: affected[0].diarizationRunId,
        clusterId: scope === "cluster" ? target.clusterId : undefined,
        target: scope === "cluster" ? target : { rowIds: affectedRowIds },
        affectedRowIds,
        snapshots,
        mappingChanged: !!key,
        initialAttribution,
        afterFinalAnalysis: request.afterFinalAnalysis === true,
        mappingBefore: before && { displayName: before.display_name, profileId: before.profile_id },
        mappingAfter: after && { displayName: after.display_name, profileId: after.profile_id },
        createdProfileId: createdProfile?.id,
      };
      nextLog = appendAction(log, { kind: "correction", id, event });
      if (!nextLog) rejectFullHistory("undo_correction");
      if (key) {
        const result = database.setSpeakerRunMapping(
          noteId,
          target.runId,
          target.clusterId,
          after.profile_id,
          after.display_name
        );
        if (!result?.success) throw Error(result?.error || "mapping_failed");
        committedMapping = { runId: target.runId, clusterId: target.clusterId, value: after };
      }
    } else if (request.type === "splitTurn") {
      const index = saved.findIndex((row) => row.id === request.rowIds?.[0]);
      const row = saved[index];
      const cut = request.splitIndex;
      if (!row || row.deleted || note.deleted_at || row.text !== request.expectedText)
        return { success: false, error: "transcript_changed" };
      if (
        !Number.isSafeInteger(cut) ||
        cut <= 0 ||
        cut >= row.text.length ||
        /[\uDC00-\uDFFF]/u.test(row.text[cut]) ||
        !row.text.slice(0, cut).trim() ||
        !row.text.slice(cut).trim()
      )
        return { success: false, error: "invalid_split" };
      const childId = row.id + "-split-" + id;
      if (byId.has(childId)) return { success: false, error: "invalid_split" };
      const nextCluster =
        request.newSpeaker ||
        "speaker_" +
          require("./speakerIndexBase").resolveSpeakerIndexBase(
            0,
            saved.map((r) => r.speaker)
          );
      const first = {
        ...row,
        text: row.text.slice(0, cut).trimEnd(),
        correctionRevision: (row.correctionRevision || 0) + 1,
      };
      const second = {
        ...first,
        id: childId,
        text: row.text.slice(cut).trimStart(),
        parentRowId: row.id,
        speaker: nextCluster,
        speakerName: request.name || undefined,
        speakerLocked: true,
        speakerLockSource: "user",
        speakerStatus: "locked",
        speakerIsPlaceholder: !request.name,
      };
      // A character boundary does not establish a new audio alignment.
      for (const part of [first, second]) {
        for (const key of [
          "audioSpan",
          "audioContentHash",
          "wordTimings",
          "speechStart",
          "speechEnd",
          "endTimestamp",
        ])
          delete part[key];
      }
      for (const key of [
        "speakerAssignment",
        "speakerDecision",
        "suggestedName",
        "suggestedProfileId",
        "uncertainty",
        "unknownNumber",
        "machineReason",
      ])
        delete second[key];
      rows = saved.slice();
      rows.splice(index, 1, first, second);
      if (row.speaker) invalidatedClusters.add(row.speaker);
      affectedRowIds = [row.id, childId];
      const event = {
        id,
        noteId,
        actor: "user",
        timestamp: new Date().toISOString(),
        sequence: log.nextSequence,
        rowIds: affectedRowIds,
        reviewedRowIds: affectedRowIds,
        newClusterId: nextCluster,
        target: { runId: row.diarizationRunId, clusterId: row.speaker },
        turnSplit: { original: row, childId, firstText: first.text, secondText: second.text },
        snapshots: { [row.id]: snapshot(row), [childId]: snapshot(row) },
      };
      nextLog = appendAction(log, { kind: "split", id, event });
      if (!nextLog) rejectFullHistory();
    } else if (request.type === "split") {
      const { target, rowIds } = request;
      if (request.expectedTranscript != null && request.expectedTranscript !== note.transcript)
        return { success: false, error: "transcript_changed" };
      const cluster = rows.filter(
        (row) =>
          !row.deleted &&
          row.diarizationRunId === target?.runId &&
          row.speaker === target?.clusterId
      );
      const reviewed = new Set(rowIds || []);
      const eligibleEvidence = (request.evidenceRowIds || []).filter((rowId) => {
        const row = cluster.find((candidate) => candidate.id === rowId);
        return row && !row.speakerLocked && row.speakerLockSource !== "user";
      });
      const selected = new Set([...(rowIds || []), ...eligibleEvidence]);
      if (
        cluster.length < 2 ||
        !reviewed.size ||
        selected.size >= cluster.length ||
        [...selected].some((rowId) => !cluster.some((row) => row.id === rowId))
      )
        return { success: false, error: "invalid_split" };
      invalidatedClusters.add(target.clusterId);
      const used = [
        ...rows.map((row) => row.speaker),
        ...(database.getSpeakerMappings?.(noteId) || []).map((mapping) => mapping.speaker_id),
      ]
        .map((speaker) => /^speaker_(\d+)$/.exec(speaker || "")?.[1])
        .filter((number) => number != null)
        .map(Number);
      const nextCluster = `speaker_${Math.max(-1, ...used) + 1}`;
      const snapshots = {};
      const changed = [];
      rows = rows.map((row) => {
        if (!selected.has(row.id)) return row;
        snapshots[row.id] = Object.fromEntries(
          SPLIT_FIELDS.filter((field) => row[field] !== undefined).map((field) => [
            field,
            row[field],
          ])
        );
        const next = {
          ...row,
          speaker: nextCluster,
          unknownNumber: undefined,
          correctionRevision: (Number(row.correctionRevision) || 0) + 1,
        };
        // A machine name inherited from the mixed cluster is no longer evidence
        // for the new one. Human locks and explicit Unknown remain authoritative.
        if (!row.speakerLocked && row.speakerLockSource !== "user") {
          next.speakerName = undefined;
          next.speakerIsPlaceholder = true;
          next.speakerStatus = "provisional";
          next.uncertainty = { reason: "possible_mixed_speakers" };
          next.machineReason = undefined;
        }
        changed.push(next);
        return next;
      });
      affectedRowIds = [...selected];
      const event = {
        id,
        noteId,
        actor: "user",
        timestamp: new Date().toISOString(),
        sequence: log.nextSequence,
        target,
        rowIds: [...selected],
        reviewedRowIds: [...reviewed],
        newClusterId: nextCluster,
        afterFinalAnalysis: request.afterFinalAnalysis === true,
        snapshots,
      };
      nextLog = appendAction(log, { kind: "split", id, event });
      if (!nextLog) rejectFullHistory();
      splitReport = {
        movedRows: selected.size,
        retainedRows: cluster.length - selected.size,
        acousticRows: selected.size - reviewed.size,
        newClusterId: nextCluster,
        evidence: selected.size > reviewed.size ? "voice_embeddings" : "selected_rows",
      };
    } else {
      const action = newestAvailableAction(log);
      if (
        !log.actions.some(
          (entry) =>
            ["correction", "split", "reconsideration"].includes(entry.kind) && entry.id === id
        )
      )
        return { success: false, error: "correction_missing" };
      if (!action)
        return { success: false, error: log.actions.at(-1)?.unavailableReason || "later_change" };
      if (!["correction", "split", "reconsideration"].includes(action.kind) || action.id !== id)
        return { success: false, error: "later_change" };
      if (note.deleted_at)
        database.db
          .prepare("UPDATE notes SET deleted_at = NULL, sync_status = 'pending' WHERE id = ?")
          .run(noteId);
      const event = action.event;
      affectedRowIds = event.affectedRowIds || event.rowIds || Object.keys(event.snapshots || {});
      if (event.clusterId) invalidatedClusters.add(event.clusterId);
      for (const row of rows)
        if (event.affectedRowIds?.includes(row.id) || event.rowIds?.includes(row.id))
          if (row.diarizationRunId === identifier?.activeRunId && row.speaker)
            invalidatedClusters.add(row.speaker);
      nextLog = removeNewestAction(log);
      if (action.kind === "split" && event.turnSplit) {
        const { original, childId, firstText, secondText } = event.turnSplit;
        if (byId.get(original.id)?.text !== firstText || byId.get(childId)?.text !== secondText)
          return { success: false, error: "transcript_changed" };
        rows = saved
          .filter((row) => row.id !== childId)
          .map((row) => (row.id === original.id ? original : row));
      } else if (action.kind === "split") {
        rows = rows.map((row) => {
          const previous = event.snapshots?.[row.id];
          if (!previous) return row;
          const next = { ...row };
          for (const field of SPLIT_FIELDS) delete next[field];
          Object.assign(next, previous);
          next.correctionRevision = (Number(row.correctionRevision) || 0) + 1;
          return next;
        });
      } else {
        rows = rows.map((row) => {
          if (!event.snapshots?.[row.id]) return row;
          const next = restore(row, event.snapshots[row.id].previous);
          next.correctionRevision = (Number(row.correctionRevision) || 0) + 1;
          return next;
        });
        if (event.mappingChanged && event.clusterId) {
          const before = event.mappingBefore;
          const result = before
            ? database.setSpeakerRunMapping(
                noteId,
                event.diarizationRunId,
                event.clusterId,
                before.profileId ?? null,
                before.displayName
              )
            : database.removeSpeakerRunMapping(noteId, event.diarizationRunId, event.clusterId);
          if (!result?.success) throw Error(result?.error || "mapping_failed");
          committedMapping = {
            runId: event.diarizationRunId,
            clusterId: event.clusterId,
            value: before || null,
          };
        }
        if (action.kind === "reconsideration") {
          committedMapping = {
            runId: event.diarizationRunId,
            clusterId: event.clusterId,
            value: null,
          };
          dismissedReconsideration = event.clusterId;
        }
      }
    }
    // Old notes may still contain the pre-log row copy. This write moves its
    // events into the log and removes every duplicate in the same transaction.
    require("./noteSpeakerScope").enforceRows(database, noteId, rows, {
      storedRows: saved,
      restorationRowIds: affectedRowIds,
    });
    const transcript = writeTranscriptDocument(
      rows.map(({ corrections, ...row }) => row),
      readTranscriptDocument(note.transcript).unknownNumberHighWater
    );
    const result = database.updateNote(
      noteId,
      {
        transcript,
        speaker_action_log: JSON.stringify(nextLog),
        speaker_label_undo: null,
      },
      { speakerRestorationRowIds: affectedRowIds }
    );
    if (!result?.success) throw Error(result?.error || "transcript_failed");
    if (request.type !== "undo") {
      const changedRows =
        request.type === "apply"
          ? nextLog.actions.at(-1)?.event?.affectedRowIds || []
          : nextLog.actions.at(-1)?.event?.rowIds || [];
      require("./voiceEnrollment").rowCorrected(database.db, noteId, changedRows);
    }
    if (request.type !== "undo")
      globalHistory.add(database.db, {
        id,
        kind: request.type === "splitTurn" ? "split" : request.type,
        profileId: committedProfileId,
        noteId,
        label: request.type === "split" ? "Split cluster" : request.name || "Unknown",
      });
    else globalHistory.remove(database.db, id, noteId);
    if (request.type === "undo" && newestAvailableAction(log)?.event?.createdProfileId)
      database.removeUnusedNamedSpeakerProfile?.(newestAvailableAction(log).event.createdProfileId);
    if (
      committedMapping &&
      identifier &&
      (identifier.activeRunId === undefined || identifier.activeRunId === committedMapping.runId)
    ) {
      const { clusterId, value } = committedMapping;
      if (value?.display_name || value?.displayName)
        identifier.mapSpeaker(
          clusterId,
          value.profile_id ?? value.profileId ?? null,
          value.display_name ?? value.displayName,
          noteId
        );
      else identifier.unmapSpeaker?.(clusterId, noteId);
    }
    return {
      success: true,
      rows: readTranscriptDocument(
        result.note?.transcript ?? database.getNote(noteId)?.transcript ?? transcript
      ).rows,
      affectedRowIds,
      mapping: committedMapping,
      report: splitReport,
    };
  });
  const caches =
    identifier &&
    ["transientDisplayNames", "transientProfileIds", "transientNoteIds"].map((key) => [
      key,
      identifier[key] && new Map(identifier[key]),
    ]);
  try {
    const result = run();
    if (result.success) {
      result.anchorInvalidated = [...invalidatedClusters].some(
        (cluster) => !!identifier?.getAnchorState?.(cluster)
      );
      for (const cluster of invalidatedClusters) identifier?.invalidateAnchor?.(cluster);
    }
    if (result.success) {
      try {
        identifier?.revalidateAnchors?.();
      } catch {
        identifier?.invalidateAnchor?.();
      }
    }
    if (result.success && anchorInput && identifier?.activateAnchor) {
      try {
        result.anchor = anchorInput.name
          ? identifier.activateAnchor({ ...anchorInput, profileId: committedProfileId })
          : { state: "refused", reason: "explicit_unknown" };
      } catch (error) {
        debugLogger.warn("Live speaker anchor measurement failed", { error: error.message });
        result.anchor = { state: "refused", reason: "unavailable" };
      }
    }
    if (result.success && dismissedReconsideration)
      identifier?.dismissReconsideration?.(dismissedReconsideration);
    return result;
  } catch (error) {
    for (const [key, snapshot] of caches || []) {
      if (snapshot) identifier[key] = snapshot;
    }
    if (error.code === "history_full")
      return {
        success: false,
        error: "history_full",
        ...(error.recoverableBy ? { recoverableBy: error.recoverableBy } : {}),
      };
    throw error;
  }
}
module.exports = { applySpeakerCorrection, mappingKey, MAX_CORRECTION_BYTES };
