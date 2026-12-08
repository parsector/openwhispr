const { createHash, randomUUID } = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs");
const { Worker } = require("node:worker_threads");
const { RECIPE, evaluateEnrollmentSuitability } = require("./voiceEnrollmentSuitability");
const crypto = require("./secretCrypto");
const TTL_MS = 7 * 86400000;
const MAX_BYTES = 16 * 1024 * 1024;
const MAX_BINDINGS = 10000;
const MAX_ATTEMPTS = 3;
// No waiting PCM or JS job queue: SQLite owns the backlog. One descriptor is
// dispatched at a time globally (below the owner's maximum of 32).
const MAX_DESCRIPTORS = 1;
const services = new WeakMap();
const scheduled = new Set();
const registered = new Set();
let pumping = null,
  worker = null,
  idleTimer = null,
  requestId = 0;
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function open(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS voice_analysis_epoch (id INTEGER PRIMARY KEY CHECK(id=1), epoch INTEGER NOT NULL);
    INSERT OR IGNORE INTO voice_analysis_epoch VALUES (1,0);
    CREATE TABLE IF NOT EXISTS voice_enrollment_analysis (
      key TEXT PRIMARY KEY, ciphertext BLOB NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS voice_analysis_sources (
      id TEXT PRIMARY KEY, note_id INTEGER REFERENCES notes(id) ON DELETE CASCADE,
      sample_id TEXT REFERENCES voice_exemplar_audio(id) ON DELETE CASCADE,
      track TEXT NOT NULL, start_sample INTEGER NOT NULL, end_sample INTEGER NOT NULL,
      source_revision TEXT NOT NULL, model_revision TEXT NOT NULL,
      analysis_key TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0, failure_reason TEXT, session TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_voice_analysis_queue ON voice_analysis_sources(session,state,next_at);
    CREATE TRIGGER IF NOT EXISTS erase_person_prepared_analysis AFTER DELETE ON speaker_profiles BEGIN
      DELETE FROM voice_analysis_sources; DELETE FROM voice_enrollment_analysis;
      UPDATE voice_analysis_epoch SET epoch=epoch+1;
    END;
    CREATE TRIGGER IF NOT EXISTS erase_unreferenced_prepared_analysis AFTER DELETE ON voice_analysis_sources BEGIN
      DELETE FROM voice_enrollment_analysis WHERE key=OLD.analysis_key AND NOT EXISTS
        (SELECT 1 FROM voice_analysis_sources WHERE analysis_key=OLD.analysis_key);
    END;
    CREATE TRIGGER IF NOT EXISTS erase_replaced_prepared_analysis AFTER UPDATE OF analysis_key ON voice_analysis_sources BEGIN
      DELETE FROM voice_enrollment_analysis WHERE key=OLD.analysis_key AND OLD.analysis_key IS NOT NEW.analysis_key AND NOT EXISTS
        (SELECT 1 FROM voice_analysis_sources WHERE analysis_key=OLD.analysis_key);
    END;`);
  if (
    !db
      .prepare("PRAGMA table_info(voice_analysis_sources)")
      .all()
      .some((column) => column.name === "failure_reason")
  )
    db.exec("ALTER TABLE voice_analysis_sources ADD COLUMN failure_reason TEXT");
}
function erase(db, noteId = null) {
  open(db);
  db.prepare("UPDATE voice_analysis_epoch SET epoch=epoch+1").run();
  db.prepare("UPDATE voice_analysis_sources SET state='queued' WHERE state='running'").run();
  if (noteId == null) {
    db.prepare("DELETE FROM voice_analysis_sources").run();
    db.prepare("DELETE FROM voice_enrollment_analysis").run();
  } else db.prepare("DELETE FROM voice_analysis_sources WHERE note_id=?").run(noteId);
}
function statIdentity(file) {
  try {
    const s = fs.statSync(file, { bigint: true });
    return [file, String(s.size), String(s.mtimeNs), String(s.ctimeNs), String(s.ino)];
  } catch {
    return [file, "missing"];
  }
}
function modelPaths() {
  return {
    speaker: require("./speakerEmbeddings").getModelPath(),
    vad: new (require("./diarization"))().getVadModelPath(),
  };
}
function sourceRevision(store, noteId) {
  return store.audioRevision ? store.audioRevision(noteId) : digest(store.status(noteId));
}
async function runWorker(wav, other, options, paths, revision) {
  clearTimeout(idleTimer);
  if (!worker)
    worker = new Worker(path.join(__dirname, "../workers/voiceEnrollmentWorker.js"), {
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 128 },
    });
  const active = worker;
  active.ref();
  const id = ++requestId;
  try {
    return await new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(timer);
        active.off("message", message);
        active.off("error", failed);
        active.off("exit", exited);
        error ? reject(error) : resolve(result);
      };
      const failed = async (error) => {
        await active.terminate();
        if (worker === active) worker = null;
        finish(error);
      };
      const exited = () => {
        if (worker === active) worker = null;
        finish(Error("Analysis worker exited"));
      };
      const message = (value) => {
        if (value.id === id) finish(null, value);
      };
      const timer = setTimeout(async () => {
        await active.terminate();
        if (worker === active) worker = null;
        finish(Error("Analysis timeout"));
      }, 30000);
      active.on("message", message);
      active.once("error", failed);
      active.once("exit", exited);
      // Dedicated copies; worker wipes them. The main copies are wiped by job().
      active.postMessage({ id, wav, other, options, paths: { ...paths, revision } });
    });
  } finally {
    active.unref();
    idleTimer = setTimeout(() => {
      if (worker === active) {
        worker = null;
        active.terminate();
      }
    }, 30000);
    idleTimer.unref?.();
  }
}
function schedule(service) {
  scheduled.add(service);
  if (!pumping) {
    // Return listing IPC before any decode starts.
    pumping = new Promise((resolve) => setImmediate(resolve))
      .then(async () => {
        while (scheduled.size) {
          const service = scheduled.values().next().value;
          scheduled.delete(service);
          if (!service.db.open || service.blocked || service.store.active?.size) continue;
          const next = service.db
            .prepare(
              `SELECT * FROM voice_analysis_sources WHERE session=? AND state='queued' AND next_at<=? ORDER BY sample_id IS NOT NULL, created_at, id LIMIT 1`
            )
            .get(service.session, Date.now());
          if (next) {
            service.active = service.job(next);
            try {
              await service.active;
            } catch {
              /* A database write can fail even while recording the failure. Retry on the next request. */
            } finally {
              service.active = null;
            }
            scheduled.add(service);
            await new Promise((resolve) => setImmediate(resolve));
          }
        }
      })
      .catch(() => {
        // Background discovery must not become an unhandled main-process
        // rejection. Missing results stay closed and retry on the next open.
      })
      .finally(() => {
        pumping = null;
      });
  }
}
class Analysis {
  constructor(database, store, options = {}) {
    this.db = database.db;
    this.database = database;
    this.store = store;
    this.options = options;
    this.session = randomUUID();
    this.metrics = [];
    this.migrations = new Set();
    open(this.db);
    registered.add(this);
    this.db
      .prepare(
        `UPDATE voice_analysis_sources SET
      state=CASE WHEN attempts>=? THEN 'error' ELSE 'queued' END,
      failure_reason='analysis_interrupted' WHERE state='running'`
      )
      .run(MAX_ATTEMPTS);
    this.prune();
  }
  prune() {
    this.db.prepare("DELETE FROM voice_enrollment_analysis WHERE expires_at<=?").run(Date.now());
    this.db
      .prepare("DELETE FROM voice_analysis_sources WHERE created_at<=?")
      .run(Date.now() - TTL_MS);
    this.db
      .prepare(
        `DELETE FROM voice_analysis_sources WHERE id IN (SELECT id FROM voice_analysis_sources ORDER BY created_at DESC LIMIT -1 OFFSET ?)`
      )
      .run(MAX_BINDINGS);
    let bytes = this.db
      .prepare("SELECT COALESCE(SUM(length(ciphertext)),0) n FROM voice_enrollment_analysis")
      .get().n;
    while (bytes > MAX_BYTES) {
      const oldest = this.db
        .prepare(
          "SELECT key,length(ciphertext) bytes FROM voice_enrollment_analysis ORDER BY created_at,key LIMIT 1"
        )
        .get();
      this.db.prepare("DELETE FROM voice_enrollment_analysis WHERE key=?").run(oldest.key);
      bytes -= oldest.bytes;
    }
  }
  models() {
    if (this.options.modelIdentity) return this.options.modelIdentity;
    return digest(Object.values(modelPaths()).map(statIdentity));
  }
  binding(span) {
    const revision = span.sampleId
      ? span.contentHash
      : span.sourceRevision || sourceRevision(this.store, span.noteId);
    const model = this.models();
    return {
      id: digest([
        RECIPE,
        span.sampleId || span.noteId,
        span.track,
        span.startSample,
        span.endSample,
        revision,
        model,
      ]),
      revision,
      model,
    };
  }
  read(key) {
    if (!key) return null;
    const row = this.db
      .prepare("SELECT ciphertext FROM voice_enrollment_analysis WHERE key=? AND expires_at>?")
      .get(key, Date.now());
    if (!row) return null;
    let bytes;
    try {
      bytes = (this.store.encryption || crypto).decryptBytes(row.ciphertext);
      return JSON.parse(bytes.toString("utf8"));
    } catch {
      return { recipe: RECIPE, error: "key_unavailable" };
    } finally {
      bytes?.fill(0);
    }
  }
  request(span, enqueue = true) {
    const purpose = span.sampleId ? "historical" : "approval";
    const { id, revision, model } = this.binding(span);
    let row = this.db.prepare("SELECT * FROM voice_analysis_sources WHERE id=?").get(id);
    let analysis = ["complete", "error"].includes(row?.state) ? this.read(row.analysis_key) : null;
    // A replacement binding can temporarily reference old numeric evidence for
    // reuse after verification. A failed verification must never inherit ready.
    if (row?.state === "error")
      analysis = {
        ...analysis,
        recipe: RECIPE,
        error: row.failure_reason || "analysis_unavailable",
      };
    if (this.blocked)
      return { state: "unavailable", reason: "analysis_unavailable", analysis: null };
    if (!enqueue)
      return {
        id,
        key: row?.analysis_key,
        analysis,
        ...evaluateEnrollmentSuitability({ analysis, purpose }),
      };
    if (!row) {
      if (this.db.prepare("SELECT COUNT(*) n FROM voice_analysis_sources").get().n >= MAX_BINDINGS)
        return { state: "unavailable", reason: "analysis_unavailable", analysis: null };
      // Keep an old numeric result referenced while verifying replacement
      // bytes, but never read that queued binding as ready. Identical decoded
      // PCM can then reuse analysis without retaining orphan candidate vectors.
      const previous = this.db
        .prepare(
          `SELECT analysis_key FROM voice_analysis_sources WHERE note_id IS ? AND sample_id IS ? AND track=? AND start_sample=? AND end_sample=? LIMIT 1`
        )
        .get(
          span.sampleId ? null : span.noteId,
          span.sampleId || null,
          span.track,
          span.startSample,
          span.endSample
        );
      this.db
        .prepare(
          `INSERT INTO voice_analysis_sources(id,note_id,sample_id,track,start_sample,end_sample,source_revision,model_revision,analysis_key,state,session,created_at) VALUES (?,?,?,?,?,?,?,?,?,'queued',?,?)`
        )
        .run(
          id,
          span.sampleId ? null : span.noteId,
          span.sampleId || null,
          span.track,
          span.startSample,
          span.endSample,
          revision,
          model,
          previous?.analysis_key || null,
          this.session,
          Date.now()
        );
      this.db
        .prepare(
          `DELETE FROM voice_analysis_sources WHERE note_id IS ? AND sample_id IS ? AND track=? AND start_sample=? AND end_sample=? AND id<>?`
        )
        .run(
          span.sampleId ? null : span.noteId,
          span.sampleId || null,
          span.track,
          span.startSample,
          span.endSample,
          id
        );
      row = { state: "queued", attempts: 0 };
      this.prune();
    }
    if (row.state === "running" && !this.active) {
      this.db.prepare("UPDATE voice_analysis_sources SET state='queued' WHERE id=?").run(id);
      row.state = "queued";
    }
    this.db.prepare("UPDATE voice_analysis_sources SET session=? WHERE id=?").run(this.session, id);
    if (!analysis && row.state === "complete")
      this.db
        .prepare("UPDATE voice_analysis_sources SET state='queued',attempts=0 WHERE id=?")
        .run(id);
    if (row.state === "error" && row.attempts < MAX_ATTEMPTS && row.next_at <= Date.now()) {
      this.db
        .prepare("UPDATE voice_analysis_sources SET state='queued',failure_reason=NULL WHERE id=?")
        .run(id);
      row.state = "queued";
      analysis = null;
    }
    if (!analysis) schedule(this);
    return {
      id,
      key: row.analysis_key,
      analysis,
      ...evaluateEnrollmentSuitability({
        purpose,
        analysis:
          analysis ||
          (row.state === "error"
            ? { recipe: RECIPE, error: row.failure_reason || "analysis_unavailable" }
            : null),
      }),
    };
  }
  async job(row) {
    const purpose = row.sample_id ? "historical" : "approval";
    const epoch = this.db.prepare("SELECT epoch FROM voice_analysis_epoch").get().epoch;
    const started = performance.now();
    let wav, other;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    try {
      this.db
        .prepare("UPDATE voice_analysis_sources SET state='running',attempts=attempts+1 WHERE id=?")
        .run(row.id);
      let options = { expectedSamples: row.end_sample - row.start_sample };
      if (row.sample_id) {
        const audio = require("./voiceExemplarAudio").play(this.db, this.store, row.sample_id);
        if (audio?.state !== "available")
          throw Object.assign(Error("Historical audio unavailable"), { code: "audio" });
        wav = audio.wav;
      } else {
        const decode = this.store.spanAsync?.bind(this.store) || this.store.span.bind(this.store);
        const audio = await decode(
          row.note_id,
          row.track,
          row.start_sample / 24000,
          row.end_sample / 24000,
          { signal }
        );
        if (audio.state !== "available" || audio.partial)
          throw Object.assign(Error("Audio unavailable"), {
            code: audio.state === "key_unavailable" ? "key_unavailable" : "audio",
          });
        wav = audio.wav;
        const otherTrack = row.track === "mic" ? "system" : "mic";
        options.echoRequired = true;
        try {
          const paired = await decode(
            row.note_id,
            otherTrack,
            row.start_sample / 24000,
            row.end_sample / 24000,
            { signal }
          );
          if (paired.state === "available" && !paired.partial) other = paired.wav;
        } catch {
          signal.throwIfAborted();
          // Missing/unreadable comparison remains unknown for new admission.
        }
      }
      if (
        wav.length > 44 + (8 * 24000 + 24) * 2 ||
        (other && other.length > 44 + (8 * 24000 + 24) * 2)
      )
        throw Error("Invalid decoded size");
      signal.throwIfAborted();
      const { pcmIdentity } = require("./voiceRecordingIdentity");
      const pcmHash = pcmIdentity(wav);
      let otherPcmHash = null;
      try {
        if (other) otherPcmHash = pcmIdentity(other);
      } catch {
        /* unknown comparison */
      }
      const key = digest([
        RECIPE,
        pcmHash,
        otherPcmHash,
        !!options.echoRequired,
        options.expectedSamples,
        row.model_revision,
      ]);
      const cached = this.read(key);
      const reusable = ["ready", "ineligible"].includes(
        evaluateEnrollmentSuitability({ analysis: cached, purpose }).state
      );
      const output =
        cached && reusable
          ? { result: cached, metrics: { reused: true } }
          : this.options.run
            ? { result: await this.options.run(wav, { ...options, other }) }
            : await runWorker(wav, other, options, modelPaths(), row.model_revision);
      signal.throwIfAborted();
      const result = { ...output.result, recipe: RECIPE };
      if (!this.db.open) return;
      if (
        !this.db.prepare("SELECT 1 FROM voice_analysis_sources WHERE id=?").get(row.id) ||
        this.db.prepare("SELECT epoch FROM voice_analysis_epoch").get().epoch !== epoch
      )
        return;
      if (
        row.sample_id &&
        this.db
          .prepare("SELECT content_hash FROM voice_exemplar_audio WHERE id=?")
          .get(row.sample_id)?.content_hash !== row.source_revision
      ) {
        this.db.prepare("DELETE FROM voice_analysis_sources WHERE id=?").run(row.id);
        return;
      }
      if (!row.sample_id && sourceRevision(this.store, row.note_id) !== row.source_revision) {
        this.db.prepare("DELETE FROM voice_analysis_sources WHERE id=?").run(row.id);
        return;
      }
      if (this.models() !== row.model_revision) {
        this.db.prepare("DELETE FROM voice_analysis_sources WHERE id=?").run(row.id);
        return;
      }
      if (result.error) throw Object.assign(Error(result.error), { code: result.error });
      const plaintext = Buffer.from(JSON.stringify(result));
      let ciphertext;
      try {
        ciphertext = Buffer.from((this.store.encryption || crypto).encryptBytes(plaintext));
      } finally {
        plaintext.fill(0);
      }
      this.db.transaction(() => {
        this.db
          .prepare("INSERT OR REPLACE INTO voice_enrollment_analysis VALUES (?,?,?,?)")
          .run(key, ciphertext, Date.now() + TTL_MS, Date.now());
        const unavailable =
          evaluateEnrollmentSuitability({ analysis: result, purpose }).state === "unavailable";
        this.db
          .prepare(
            "UPDATE voice_analysis_sources SET state=?,analysis_key=?,next_at=?,failure_reason=? WHERE id=?"
          )
          .run(
            unavailable ? "error" : "complete",
            key,
            unavailable ? Date.now() + 30000 : 0,
            unavailable
              ? evaluateEnrollmentSuitability({ analysis: result, purpose }).reason
              : null,
            row.id
          );
        this.db.prepare("DELETE FROM review_row_cache").run();
      })();
      this.prune();
      this.metrics.push({ ...output.metrics, totalMs: performance.now() - started });
      if (this.metrics.length > 32) this.metrics.shift();
      this.store.onChanged?.({ noteId: row.note_id, enrollmentAnalysis: true });
    } catch (error) {
      if (this.db.open)
        this.db
          .prepare(
            "UPDATE voice_analysis_sources SET state='error',next_at=?,failure_reason=? WHERE id=?"
          )
          .run(
            Date.now() + 30000 * (row.attempts + 1),
            error.code || "analysis_unavailable",
            row.id
          );
    } finally {
      wav?.fill(0);
      other?.fill(0);
      this.abortController = null;
    }
  }
  backfill(profileId) {
    const samples = this.db
      .prepare(
        "SELECT id,content_hash,track,start_sample,end_sample,length(embedding) vector_bytes FROM voice_exemplar_audio WHERE profile_id=?"
      )
      .all(profileId);
    for (const sample of samples)
      this.request({
        sampleId: sample.id,
        contentHash: sample.content_hash,
        track: sample.track,
        startSample: sample.start_sample,
        endSample: sample.end_sample,
      });
    if (
      samples.some((sample) => sample.vector_bytes !== 192 * 4) &&
      !this.migrations.has(profileId)
    ) {
      this.migrations.add(profileId);
      setImmediate(async () => {
        try {
          await whenIdle();
          if (this.db.open && !this.blocked)
            await require("./voiceEmbeddingMigration").migrate(this.database, this.store, {
              profileId,
              prepare: false,
            });
        } catch {
          /* Retained approval remains retryable on next open. */
        } finally {
          this.migrations.delete(profileId);
        }
      });
    }
  }
}
function get(database, store) {
  for (const service of registered) if (!service.db.open) registered.delete(service);
  if (!services.has(database.db)) services.set(database.db, new Analysis(database, store));
  const service = services.get(database.db);
  service.store = store;
  return service;
}
function configure(database, store, options) {
  const service = new Analysis(database, store, options);
  services.set(database.db, service);
  return service;
}
async function withVoiceErasure(store, eraseAction) {
  const affected = [...registered].filter(
    (service) =>
      service.db.open &&
      (service.store === store || (store.root && service.store.root === store.root))
  );
  for (const service of affected) {
    service.blocked = (service.blocked || 0) + 1;
    scheduled.delete(service);
    erase(service.db);
    service.abortController?.abort();
  }
  try {
    if (affected.some((service) => service.active) && worker) {
      const active = worker;
      worker = null;
      await active.terminate();
    }
    await Promise.all(affected.map((service) => service.active));
    return await eraseAction();
  } finally {
    for (const service of affected) service.blocked--;
  }
}
async function whenIdle() {
  while (pumping) await pumping;
}
async function whenPersonIdle(database, profileId) {
  const service = services.get(database.db);
  await whenIdle();
  while (service?.migrations.has(profileId)) await new Promise((resolve) => setImmediate(resolve));
}
async function shutdown() {
  scheduled.clear();
  await whenIdle();
  clearTimeout(idleTimer);
  const active = worker;
  worker = null;
  await active?.terminate();
}
module.exports = {
  open,
  get,
  configure,
  erase,
  sourceRevision,
  whenIdle,
  whenPersonIdle,
  shutdown,
  withVoiceErasure,
  TTL_MS,
  MAX_BYTES,
  MAX_BINDINGS,
  MAX_DESCRIPTORS,
};
