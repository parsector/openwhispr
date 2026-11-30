const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { openCalibrationReader, refusal, abortCodes } = require("./calibrationNativeReader");
const evidenceContexts = require("./calibrationPreparedEvidence");
const Database = require("./database");
const { MeetingAudioStore } = require("./meetingAudioStore");
const filesystemEvidence = require("./calibrationFilesystemEvidence");
const { EMBEDDING_DIM, EMBEDDING_VERSION } = require("../constants/speakerDetection.json");
const { collectRowsAsync } = require("./speakerInAppCalibration");
const { classifyEvidence } = require("./voiceRecordingIdentity");
const enrollment = require("./voiceEnrollment");
const now = () => Number(process.hrtime.bigint()) / 1e6;
const yieldTurn = () => new Promise((resolve) => setImmediate(resolve));
async function freezeFacts(value, boundary) {
  const pending = [value],
    seen = new WeakSet();
  let last = now();
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== "object" || ArrayBuffer.isView(item) || seen.has(item)) continue;
    seen.add(item);
    for (const child of Object.values(item)) {
      if (child && typeof child === "object") pending.push(child);
      if (now() - last >= 10) {
        await boundary();
        last = now();
      }
    }
    Object.freeze(item);
  }
}
const PAYLOAD_LIMIT = 64 * 1024 * 1024;
const BLOB_LIMIT = 32 * 1024 * 1024;
const requiredSchema = {
  notes:
    "id client_note_id note_type deleted_at transcript speaker_action_log created_at account_id space_id",
  voice_exemplar_audio:
    "id profile_id note_id note_identity recording_id note_title row_ids revision track start_sample end_sample duration_ms byte_length codec sample_rate meeting_date approved_at created_at content_hash embedding valid ciphertext",
  voice_exemplars: "id profile_id note_id row_ids approved_at embedding",
  voice_evidence_provenance:
    "sample_id state recording_id reason recovery_expires_at recovery_state recovery_reason",
  speaker_profiles: "id email display_name embedding sample_count voice_needs_reapproval",
  voice_embedding_migrations: "profile_id target_version",
  note_speaker_embeddings: "note_id speaker_id embedding embedding_version",
  note_speaker_completion:
    "note_id had_speaker_embeddings cluster_count vectors_written failure_reason",
  speaker_mappings: "note_id speaker_id display_name",
  spaces: "id kind account_id workspace_id",
  space_accounts: "space_id account_id",
};
const allowedTables = new Set([...Object.keys(requiredSchema), "sqlite_schema", "sqlite_master"]);
const durableColumns = `id, profile_id, note_id, note_identity, recording_id, note_title, row_ids,
  revision, track, start_sample, end_sample, duration_ms, byte_length, codec, sample_rate,
  meeting_date, approved_at, created_at, content_hash, embedding, valid, 1 AS durable_audio`;

// This is the only live-DB preparation boundary. The result contains facts and
// narrow lookup functions over maps; no connection or statement escapes.
async function prepareCalibrationInputs(request, control = {}) {
  const started = now();
  const preparation = {
    databaseCopyBytes: 0,
    metadataVectorLogicalBytes: 0,
    ciphertextBytesFetched: 0,
    recordingCiphertextBytesFetched: 0,
    recordingPlaintextBytesAuthenticated: 0,
    plaintextBytesAuthenticated: 0,
    filesystemBytesRead: 0,
    provenanceReads: 0,
    distinctVerifications: 0,
    repeatedVerifications: 0,
    payloadHighWaterBytes: 0,
    retainedHeapHighWaterBytes: 0,
    transientHighWaterBytes: 0,
    globalApprovals: 0,
    profiles: 0,
    suppressionEntries: 0,
    selectedCandidates: 0,
    selectedRows: 0,
    timeToFirstEmbeddingMs: null,
    dbOpenMs: 0,
    inventoryMs: 0,
    referenceVerificationMs: 0,
    fingerprintMs: 0,
  };
  let reader,
    failure,
    db,
    pinStarted,
    result,
    lastProgress = 0,
    lastProgressStage,
    lastYield = now(),
    retainedBytes = 0;
  const verifications = new Map(),
    provenance = new Map();
  const manifests = new Map(),
    protections = new Map(),
    identities = new Map();
  const deadlineNs = control.deadlineNs ?? process.hrtime.bigint() + 15000n * 1000000n;
  const check = () => {
    if (failure) throw failure;
    try {
      const reason = control.flag && Atomics.load(new Int32Array(control.flag), 0);
      if (reason) {
        reader?.check();
        throw refusal(
          reason === 1 ? "calibration_cancelled" : "calibration_preparation_timeout",
          null,
          preparation
        );
      }
      if (process.hrtime.bigint() >= deadlineNs)
        throw refusal("calibration_preparation_timeout", null, preparation);
      reader?.check();
      preparation.retainedHeapHighWaterBytes = Math.max(
        preparation.retainedHeapHighWaterBytes,
        process.memoryUsage().heapUsed
      );
    } catch (error) {
      failure = error;
      throw error;
    }
  };
  // Reused projections deliberately catch read errors. Once preparation has
  // refused, every later boundary must preserve that first refusal.
  const guarded = (operation) => {
    if (failure) throw failure;
    try {
      return operation();
    } catch (error) {
      failure ||= error;
      throw failure;
    }
  };
  const memoryLimit = () => {
    failure ||= refusal("calibration_preparation_memory_limit", null, preparation);
    throw failure;
  };
  const boundary = async () => {
    check();
    if (preparation.stage !== lastProgressStage || now() - lastProgress >= 100) {
      control.onProgress?.(preparation);
      lastProgress = now();
      lastProgressStage = preparation.stage;
      check();
    }
    if (now() - lastYield >= 10) {
      await yieldTurn();
      lastYield = now();
      check();
    }
  };
  const bytesOf = (value) => Buffer.byteLength(JSON.stringify(value) ?? "null");
  const retain = (value) => {
    retainedBytes += bytesOf(value);
    preparation.payloadHighWaterBytes = Math.max(preparation.payloadHighWaterBytes, retainedBytes);
    if (retainedBytes > PAYLOAD_LIMIT) memoryLimit();
  };
  const digest = async (values) => {
    const hash = createHash("sha256");
    for (const value of values) {
      const bytes = Buffer.from(JSON.stringify(value) + "\n");
      for (let offset = 0; offset < bytes.length; offset += 65536) {
        hash.update(bytes.subarray(offset, offset + 65536));
        await boundary();
      }
    }
    return hash.digest("hex");
  };
  const store = Object.create(request.store);
  try {
    check();
    const opened = now();
    reader = openCalibrationReader(request.databasePath, {
      flag: control.flag,
      deadlineNs,
      nativeBinding: control.nativeBinding,
    });
    preparation.dbOpenMs = now() - opened;
    pinStarted = now();
    reader.pin();
    // Central read allowlist and accounting, including transitive projections.
    db = {
      prepare(sql) {
        if (!/^\s*(SELECT|PRAGMA table_info\()/i.test(sql))
          throw Error("Preparation read contract violation");
        for (const match of sql.matchAll(/\b(?:FROM|JOIN)\s+(\w+)/gi))
          if (!allowedTables.has(match[1])) throw Error("Preparation table outside read inventory");
        const statement = guarded(() => reader.prepare(sql));
        const account = (value) => {
          check();
          const size = bytesOf(value);
          preparation.metadataVectorLogicalBytes += size;
          if (retainedBytes + size > PAYLOAD_LIMIT) {
            preparation.payloadHighWaterBytes = Math.max(
              preparation.payloadHighWaterBytes,
              retainedBytes + size
            );
            memoryLimit();
          }
          return value;
        };
        return {
          get: (...args) => guarded(() => account(statement.get(...args))),
          all: (...args) =>
            guarded(() => {
              const rows = [];
              let size = 0;
              for (const row of statement.iterate(...args)) {
                rows.push(account(row));
                size += bytesOf(row);
                preparation.payloadHighWaterBytes = Math.max(
                  preparation.payloadHighWaterBytes,
                  retainedBytes + size
                );
                if (retainedBytes + size > PAYLOAD_LIMIT) memoryLimit();
              }
              return rows;
            }),
          *iterate(...args) {
            try {
              for (const row of statement.iterate(...args)) yield guarded(() => account(row));
            } catch (error) {
              failure ||= error;
              throw failure;
            }
          },
        };
      },
    };
    for (const [table, names] of Object.entries(requiredSchema)) {
      const columns = new Set(
        db
          .prepare(`PRAGMA table_info(${table})`)
          .all()
          .map((column) => column.name)
      );
      if (names.split(" ").some((name) => !columns.has(name)))
        throw refusal("calibration_schema_unsupported", null, preparation);
      await boundary();
    }
    const database = Object.assign(Object.create(Database.prototype), {
      db,
      activeAccountId: request.activeAccountId,
    });
    store.database = database;
    store._authenticateChunk = (file) =>
      guarded(() => {
        let fd, ciphertext, plaintext;
        try {
          fd = fs.openSync(file, "r");
          const size = fs.fstatSync(fd).size;
          if (size > BLOB_LIMIT) memoryLimit();
          ciphertext = Buffer.alloc(size);
          preparation.transientHighWaterBytes = Math.max(preparation.transientHighWaterBytes, size);
          let offset = 0;
          while (offset < size) {
            check();
            const count = fs.readSync(
              fd,
              ciphertext,
              offset,
              Math.min(65536, size - offset),
              offset
            );
            preparation.filesystemBytesRead += count;
            preparation.recordingCiphertextBytesFetched += count;
            if (!count)
              throw Object.assign(Error("Truncated audio chunk"), { code: "audio_corrupt" });
            offset += count;
          }
          try {
            plaintext = store.encryption.decryptBytes(ciphertext);
          } catch (error) {
            preparation.transientHighWaterBytes = Math.max(
              preparation.transientHighWaterBytes,
              size + (error.decryptedBytes || 0)
            );
            // Authentication failure is an evidence verdict, not a preparation
            // refusal. Return it only after the owned allocations are wiped.
            return error;
          }
          preparation.transientHighWaterBytes = Math.max(
            preparation.transientHighWaterBytes,
            size + plaintext.length
          );
          preparation.plaintextBytesAuthenticated += plaintext.length;
          preparation.recordingPlaintextBytesAuthenticated += plaintext.length;
          check();
        } finally {
          plaintext?.fill(0);
          ciphertext?.fill(0);
          if (fd !== undefined) fs.closeSync(fd);
        }
      });
    store._readJson = (file, strictIO = false) => {
      try {
        const bytes = fs.readFileSync(file);
        preparation.filesystemBytesRead += bytes.length;
        return JSON.parse(bytes.toString("utf8"));
      } catch (error) {
        if (strictIO && error.code && error.code !== "ENOENT") {
          failure ||= error;
          throw failure;
        }
        return null;
      }
    };
    // Invoke read methods with this preparation's receiver; instance wrappers
    // supplied by a caller must not retain a different database connection.
    store.recordingProvenance = (...args) => {
      preparation.provenanceReads++;
      return MeetingAudioStore.prototype.recordingProvenance.apply(store, args);
    };
    store._noteIdentity = (noteId) => {
      if (!identities.has(noteId))
        identities.set(
          noteId,
          db.prepare("SELECT client_note_id FROM notes WHERE id=?").get(noteId)?.client_note_id ||
            null
        );
      return identities.get(noteId);
    };
    const revisions = new Map();
    const handoffEvidence = [];
    const captureFile = (file, identity) => {
      const evidence = [file, identity];
      retain(evidence);
      handoffEvidence.push(evidence);
    };
    const manifestIdentity = (noteId) => filesystemEvidence.capture(store._manifestPath(noteId));
    const revision = (receiver, noteId) =>
      JSON.stringify([
        manifestIdentity(noteId),
        MeetingAudioStore.prototype.audioRevision.call(receiver, noteId),
      ]);
    store._manifest = (noteId) =>
      guarded(() => {
        if (!manifests.has(noteId)) {
          const before = manifestIdentity(noteId);
          const value = request.store._manifest.call(store, noteId, true);
          if (manifestIdentity(noteId) !== before) throw refusal("calibration_evidence_changed");
          manifests.set(noteId, value);
          retain(value);
          captureFile(store._manifestPath(noteId), before);
          for (const track of ["mic", "system"])
            for (const chunk of value?.tracks?.[track]?.chunks || []) {
              const file = store._chunkFile(noteId, chunk.file);
              captureFile(file, filesystemEvidence.capture(file));
            }
          const captured = revision(store, noteId);
          revisions.set(noteId, captured);
          retain([noteId, captured]);
        }
        return manifests.get(noteId);
      });
    store.legacyRecovery = {
      protects(noteId) {
        if (!protections.has(noteId))
          protections.set(
            noteId,
            Boolean(
              db
                .prepare(
                  `
        SELECT 1 FROM voice_evidence_provenance p
        LEFT JOIN voice_exemplars e ON e.id=p.sample_id
        LEFT JOIN voice_exemplar_audio a ON a.id=p.sample_id
        WHERE COALESCE(a.note_id,e.note_id)=? AND p.recovery_expires_at>?
        AND ((p.recovery_state='recovered' AND p.recovery_reason='source_repaired') OR
        (a.id IS NULL AND (p.state IN ('pending_recovery','recovery_failed') OR
        (p.state='resolved' AND COALESCE(p.recovery_state,'pending_recovery') IN ('pending_recovery','recovery_failed'))))) LIMIT 1`
                )
                .get(noteId, request.store.now())
            )
          );
        return protections.get(noteId);
      },
    };
    const inventoryStarted = now();
    preparation.stage = "inventory";
    const inventory = [],
      durableIds = new Set();
    for (const sample of db
      .prepare(`SELECT ${durableColumns} FROM voice_exemplar_audio ORDER BY approved_at,id`)
      .iterate()) {
      retain(sample);
      inventory.push(sample);
      durableIds.add(sample.id);
      await boundary();
    }
    for (const sample of db
      .prepare(
        "SELECT * FROM voice_exemplars WHERE approved_at IS NOT NULL ORDER BY approved_at,id"
      )
      .iterate()) {
      if (!durableIds.has(sample.id)) {
        retain(sample);
        inventory.push(sample);
      }
      await boundary();
    }
    for (const sample of inventory) {
      provenance.set(sample.id, classifyEvidence(db, sample));
      retain(provenance.get(sample.id));
      await boundary();
    }
    preparation.globalApprovals = preparation.suppressionEntries = inventory.length;
    preparation.inventoryMs = now() - inventoryStarted;
    await control.afterInventory?.();
    check();
    const scope = request.validateReport?.scope || request.scope;
    const budget = request.validateReport
      ? {
          notes: request.validateReport.evidence.noteBudget,
          rows: request.validateReport.evidence.rowBudget,
        }
      : request.budget;
    const required = new Set(
      (request.validateReport?.evidence.revisions || [])
        .map((row) => row.exemplarId)
        .filter(Boolean)
    );
    const origins = new Set();
    for (const sample of inventory) {
      const classified = provenance.get(sample.id);
      if (sample.durable_audio && sample.valid !== 0 && classified.state === "resolved") {
        if (sample.embedding?.length === EMBEDDING_DIM * 4) required.add(sample.id);
        const inScope =
          scope.kind !== "range" ||
          (sample.meeting_date?.slice(0, 10) >= scope.from &&
            sample.meeting_date?.slice(0, 10) <= scope.to);
        if (inScope && (origins.has(classified.recordingId) || origins.size < budget.notes)) {
          origins.add(classified.recordingId);
          required.add(sample.id);
        }
      }
      await boundary();
    }
    // Authenticate global profile inputs and selected candidates once. Invalid
    // or otherwise suppression-only approvals retain metadata, without BLOB I/O.
    const authenticationStarted = now();
    preparation.stage = "reference_verification";
    for (const sample of inventory.filter((sample) => sample.durable_audio)) {
      await boundary();
      if (!required.has(sample.id)) {
        const fact = Object.freeze({ state: "not_required" });
        verifications.set(sample.id, fact);
        retain(fact);
        continue;
      }
      const length = db
        .prepare("SELECT length(ciphertext) AS n FROM voice_exemplar_audio WHERE id=?")
        .get(sample.id);
      if (!length)
        throw refusal(
          "calibration_db_unavailable",
          new Error("Approval disappeared inside pinned transaction")
        );
      if (length.n > BLOB_LIMIT)
        throw refusal("calibration_preparation_memory_limit", null, preparation);
      let ciphertext, plaintext;
      let fact = { state: "unavailable", error: "exemplar_audio_truncated" };
      try {
        ciphertext = reader
          .prepare("SELECT ciphertext FROM voice_exemplar_audio WHERE id=?")
          .get(sample.id)?.ciphertext;
        if (!ciphertext)
          throw refusal("calibration_db_unavailable", new Error("Missing pinned ciphertext"));
        preparation.ciphertextBytesFetched += ciphertext.length;
        preparation.transientHighWaterBytes = Math.max(
          preparation.transientHighWaterBytes,
          ciphertext.length
        );
        if (ciphertext.length >= 28) {
          try {
            plaintext = store.encryption.decryptBytes(ciphertext);
          } catch (cause) {
            preparation.transientHighWaterBytes = Math.max(
              preparation.transientHighWaterBytes,
              ciphertext.length + (cause.decryptedBytes || 0)
            );
            fact = {
              state: cause.code === "audio_key_unavailable" ? "key_unavailable" : "unavailable",
              error:
                cause.code === "audio_key_unavailable"
                  ? "exemplar_key_unavailable"
                  : "exemplar_authentication_failed",
            };
          }
          if (plaintext) {
            preparation.transientHighWaterBytes = Math.max(
              preparation.transientHighWaterBytes,
              plaintext.length + ciphertext.length
            );
            const hash = createHash("sha256");
            for (let offset = 0; offset < plaintext.length; offset += 65536) {
              hash.update(plaintext.subarray(offset, offset + 65536));
              await boundary();
            }
            const verifiedHash = hash.digest("hex");
            preparation.plaintextBytesAuthenticated += plaintext.length;
            fact =
              plaintext.length === sample.byte_length && verifiedHash === sample.content_hash
                ? { state: "available", verifiedHash, byteLength: plaintext.length }
                : { state: "unavailable", error: "exemplar_integrity_failed" };
          }
        }
        check();
      } finally {
        plaintext?.fill(0);
        ciphertext?.fill(0);
      }
      verifications.set(sample.id, Object.freeze(fact));
      retain(fact);
      preparation.distinctVerifications++;
    }
    preparation.referenceVerificationMs = now() - authenticationStarted;
    evidenceContexts.set(db, { inventory, verifications, check, preparation });
    const profiles = [],
      profileInputs = [];
    preparation.stage = "profiles";
    for (const profile of db
      .prepare(
        `SELECT id,display_name,email,voice_needs_reapproval,voice_usable,sample_count,created_at,updated_at FROM speaker_profiles WHERE EXISTS
      (SELECT 1 FROM voice_exemplar_audio WHERE profile_id=speaker_profiles.id) OR
      (sample_count>0 AND length(embedding)=${EMBEDDING_DIM * 4} AND EXISTS
      (SELECT 1 FROM voice_exemplars WHERE profile_id=speaker_profiles.id)) ORDER BY id`
      )
      .iterate()) {
      const { result, embedding } = enrollment.resolveProfile(db, profile.id);
      profileInputs.push([
        profile.id,
        profile.voice_needs_reapproval,
        result.legacy,
        result.invalid,
        result.conflict,
      ]);
      retain(profileInputs.at(-1));
      if (result.cleanSpans > 0 && embedding.length === EMBEDDING_DIM * 4) {
        const resolved = {
          ...profile,
          embedding,
          embedding_version: EMBEDDING_VERSION,
          sample_count: result.cleanSpans,
          voice_usable: Number(result.usable),
        };
        profiles.push(resolved);
        retain(resolved);
      }
      await boundary();
    }
    // Read projections request usable profiles; calibration scoring separately
    // includes provisional references. Preserve the projection's original set.
    database.getSpeakerProfiles = (_includeEmbedding, { includeProvisional = false } = {}) =>
      profiles.filter((profile) => includeProvisional || profile.voice_usable === 1);
    preparation.stage = "selection";
    const collected = await collectRowsAsync(
      [database, store, scope, budget, control.onRows],
      boundary
    );
    retain(collected);
    const notes = new Map(),
      vectors = new Map(),
      completions = new Map();
    const noteIds = new Set([
      ...collected.diagnosticNotes.map((note) => note.id),
      ...collected.rows.map((row) => row.noteId),
      ...(request.validateReport?.evidence.revisions || []).map((row) => row.noteId),
      ...Object.keys(request.validateReport?.fingerprints.noteEmbeddings || {}).map(Number),
    ]);
    for (const id of noteIds) {
      notes.set(id, database.getNote(id));
      vectors.set(id, database.getNoteSpeakerEmbeddings(id));
      completions.set(id, database.getNoteSpeakerCompletion(id));
      store._manifest(id);
      store.legacyRecovery.protects(id);
      retain([notes.get(id), vectors.get(id), completions.get(id)]);
      await boundary();
    }
    const fingerprintStarted = now();
    preparation.stage = "fingerprinting";
    const fingerprints = {
      referenceEvidence: await digest([
        ...inventory.map((sample) => [
          sample,
          provenance.get(sample.id),
          verifications.get(sample.id) || null,
        ]),
        ...profileInputs,
      ]),
      suppression: await digest(
        inventory.map((sample) => [
          sample.id,
          sample.profile_id,
          sample.note_id,
          sample.note_identity,
          sample.row_ids,
          sample.track,
          sample.start_sample,
          sample.end_sample,
          sample.valid,
          provenance.get(sample.id),
        ])
      ),
    };
    const scoringProfiles = profiles.map((p) => ({
      id: p.id,
      name: p.display_name,
      vector: Array.from(
        new Float32Array(p.embedding.buffer, p.embedding.byteOffset, p.embedding.byteLength / 4)
      ),
      embedding_version: p.embedding_version,
    }));
    fingerprints.profiles = createHash("sha256")
      .update(JSON.stringify(scoringProfiles.map((p) => [p.id, p.name, p.vector])))
      .digest("hex");
    retain(scoringProfiles);
    retain(fingerprints);
    preparation.fingerprintMs = now() - fingerprintStarted;
    preparation.profiles = profiles.length;
    preparation.selectedCandidates = collected.consideredCount;
    preparation.selectedRows = collected.rows.length;
    check();
    // Replace every lazy store lookup with captured values before publication.
    const lookup = (map, id) => {
      if (!map.has(id)) throw Error("Unprepared note access");
      return map.get(id);
    };
    store._manifest = (id) => lookup(manifests, id);
    store._noteIdentity = (id) => lookup(identities, id);
    store.legacyRecovery = { protects: (id) => lookup(protections, id) };
    store.database = undefined;
    // Later status reads belong to measurement/validation, after reader close.
    // Keep their cleanup, but never call the preparation guard on a closed DB.
    store._authenticateChunk = MeetingAudioStore.prototype._authenticateChunk;
    const liveStore = Object.create(store);
    liveStore._manifest = (id) => MeetingAudioStore.prototype._manifest.call(liveStore, id, true);
    const verifyFilesystem = async () => {
      const before = preparation.filesystemBytesRead;
      try {
        for (const [id, captured] of revisions) {
          if (revision(liveStore, id) !== captured)
            throw Object.assign(refusal("calibration_evidence_changed"), { phase: "finishing" });
          await yieldTurn();
        }
      } finally {
        preparation.filesystemRecheckBytesRead = preparation.filesystemBytesRead - before;
      }
    };
    await freezeFacts(collected, boundary);
    await freezeFacts(scoringProfiles, boundary);
    await freezeFacts(fingerprints, boundary);
    await freezeFacts(handoffEvidence, boundary);
    check();
    result = {
      collected,
      fingerprints,
      preparation,
      verifyFilesystem,
      filesystemEvidence: handoffEvidence,
      store,
      verifications: Object.freeze({ get: (id) => verifications.get(id) }),
      provenance: Object.freeze({ get: (id) => provenance.get(id) }),
      profiles: scoringProfiles,
      database: Object.freeze({
        getNote: (id) => lookup(notes, id),
        getNoteSpeakerEmbeddings: (id) => lookup(vectors, id),
        getNoteSpeakerCompletion: (id) => lookup(completions, id),
        getVoiceExemplarAudio: () => inventory.filter((s) => s.durable_audio),
      }),
    };
  } catch (error) {
    error.preparation = preparation;
    throw error;
  } finally {
    const cleanupStarted = now();
    if (db) evidenceContexts.delete(db);
    if (reader) {
      const { filesystemBytesRead: walBytes, ...diagnostics } = reader.close();
      Object.assign(preparation, diagnostics);
      preparation.walMonitorFilesystemBytesRead = walBytes;
      preparation.filesystemBytesRead += walBytes;
    }
    preparation.pinnedReadMs = pinStarted ? now() - pinStarted : 0;
    preparation.cleanupMs = now() - cleanupStarted;
    preparation.preparationMs = now() - started;
    control.onClosed?.(preparation);
  }
  if (preparation.reason) throw refusal(abortCodes[preparation.reason], null, preparation);
  return result;
}

module.exports = { prepareCalibrationInputs };
