const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const createTempDir = require("../lib/tempDir");
let directory;
const load = Module._load;
Module._load = function (request, parent, main) {
  if (request === "electron")
    return {
      app: { getPath: () => directory, getAppPath: () => process.cwd(), isReady: () => false },
    };
  return load.call(this, request, parent, main);
};
process.env.NODE_ENV = "test";
const Database = require("../../src/helpers/database");
const enrollment = require("../../src/helpers/voiceEnrollment");
const analysis = require("../../src/helpers/voiceEnrollmentAnalysis");
const suitability = require("../../src/helpers/voiceEnrollmentSuitability");
const { MeetingAudioStore } = require("../../src/helpers/meetingAudioStore");
const clips = require("../../src/helpers/voiceExemplarAudio");
const codec = require("../lib/fakeAudioCodec");
const encryption = require("../lib/fakeAudioEncryption");
const vector = () => Float32Array.from({ length: 192 }, (_, i) => (i === 0 ? 1 : 0));
function fixture(t, { amplitude = 10000, extract = async () => vector(), comparison = "valid" } = {}) {
  directory = createTempDir(path.join(os.tmpdir(), "b45-analysis-"));
  const root = directory;
  let db = new Database();
  let clock = Date.now();
  let store;
  const makeStore = () => {
    store = new MeetingAudioStore(path.join(root, "audio"), {
      database: db,
      encryption,
      codec,
      now: () => clock,
    });
    store.cancelRecovery();
  };
  makeStore();
  const person = db.createNamedSpeakerProfile("Alex");
  const noteId = db.saveNote("B45", "", "meeting").note.id;
  const pcm = Buffer.alloc(24000 * 2 * 5);
  for (let i = 0; i < pcm.length / 2; i++)
    pcm.writeInt16LE(Math.round(amplitude * Math.sin(i / 24)), i * 2);
  const record = () => {
    store.begin(noteId);
    store.append(noteId, "mic", pcm);
    if (comparison !== "missing") {
      const paired = Buffer.alloc(pcm.length);
      for (let i = 0; i < paired.length / 2; i++)
        paired.writeInt16LE(Math.round(9000 * Math.sin(i / 37)), i * 2);
      store.append(noteId, "system", comparison === "empty" ? Buffer.alloc(0) : paired);
    }
    store.finish(noteId);
  };
  record();
  db.updateNote(noteId, {
    transcript: JSON.stringify({
      version: 2,
      rows: [
        {
          id: "row",
          source: "mic",
          speaker: "s",
          speakerName: "Alex",
          suggestedProfileId: person.id,
          speakerLockSource: "user",
          audioSpan: {
            recordingId: store.status(noteId).recordingId,
            trackId: "mic",
            startSample: 0,
            endSample: 96000,
          },
        },
      ],
    }),
  });
  let calls = 0,
    decodes = 0;
  const options = {
    modelIdentity: "test-assets-1",
    run: (wav, options) =>
      suitability.analyzeWav(
        wav,
        {
          extractEmbeddingFromSamples: async (samples) => {
            calls++;
            return extract(samples);
          },
        },
        options
      ),
  };
  let service = analysis.configure(db, store, options);
  const countDecodes = () => {
    const original = store.spanAsync.bind(store);
    store.spanAsync = (...args) => {
      decodes++;
      return original(...args);
    };
  };
  countDecodes();
  const report = () => enrollment.candidateReport(db, store, person.id);
  const ready = async () => {
    report();
    await analysis.whenIdle();
    return report();
  };
  t.after(async () => {
    store.cancelRecovery();
    await analysis.whenIdle();
    db.db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    get db() {
      return db;
    },
    get store() {
      return store;
    },
    get service() {
      return service;
    },
    person,
    noteId,
    pcm,
    record,
    report,
    ready,
    calls: () => calls,
    decodes: () => decodes,
    changeExtractor: (next) => {
      extract = next;
    },
    advance: () => {
      clock += 5000;
    },
    restart() {
      store.cancelRecovery();
      db.db.close();
      db = new Database();
      makeStore();
      countDecodes();
      service = analysis.configure(db, store, options);
    },
  };
}

for (const change of ["edited", "replaced", "expired"])
  test(`stale ${change} offer actions never prepare an unopened person`, async (t) => {
    const f = fixture(t);
    const other = f.db.createNamedSpeakerProfile("Unopened");
    const noteId = f.db.saveNote("Unopened", "", "meeting").note.id;
    f.store.begin(noteId);
    f.store.append(noteId, "mic", f.pcm);
    f.store.finish(noteId);
    const doc = JSON.parse(f.db.getNote(f.noteId).transcript);
    doc.rows[0].speakerName = "Unopened";
    doc.rows[0].suggestedProfileId = other.id;
    doc.rows[0].audioSpan.recordingId = f.store.status(noteId).recordingId;
    f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
    const audio = f.store.span(noteId, "mic", 0.25, 3.75);
    clips.save(f.db.db, {
      id: "unopened-historical", profileId: other.id, noteId,
      recordingId: f.store.status(noteId).recordingId, rowIds: ["old-row"],
      revision: "old-policy", track: "mic", startSample: 6000, endSample: 90000,
      durationSeconds: 3.5,
    }, audio.wav, clips.seal(f.store, audio.wav), Buffer.from(vector().buffer));
    const [candidate] = (await f.ready()).candidates;
    const played = enrollment.play(f.db, f.store, candidate.id);
    assert.equal(played.state, "available");
    f.advance();
    if (change === "edited") {
      const original = JSON.parse(f.db.getNote(f.noteId).transcript);
      original.rows[0].text = "Edited after offering";
      f.db.updateNote(f.noteId, { transcript: JSON.stringify(original) });
    } else if (change === "replaced") {
      f.record();
    } else {
      f.db.db.prepare("UPDATE voice_enrollment_analysis SET expires_at=0").run();
    }
    const count = () => f.db.db.prepare("SELECT COUNT(*) n FROM voice_analysis_sources").get().n;
    const before = count();
    assert.equal(enrollment.complete(f.db, f.store, candidate.id, played.token).success, false);
    assert.equal((await enrollment.decide(f.db, f.store, null, candidate.id, "approve", played.token)).success, false);
    assert.equal(enrollment.play(f.db, f.store, candidate.id).state, "unavailable");
    assert.equal(enrollment.play(f.db, f.store, "unknown-offer").state, "unavailable");
    assert.equal(f.db.db.prepare("SELECT COUNT(*) n FROM voice_analysis_sources WHERE note_id=? AND sample_id IS NULL").get(noteId).n, 0);
    assert.equal(f.db.db.prepare("SELECT COUNT(*) n FROM voice_analysis_sources WHERE sample_id='unopened-historical'").get().n, 0);
    assert.equal(count(), before, "stale actions must not discover any new sources");
  });

test("cold listing decodes nothing, has no pending rows, and every ready span saves the prepared played PCM", async (t) => {
  const f = fixture(t);
  const coldStarted = performance.now();
  const cold = f.report();
  const coldReportMs = performance.now() - coldStarted;
  assert.deepEqual(cold.candidates, []);
  assert.equal(cold.reasons.analysing, 1);
  assert.equal(f.decodes(), 0);
  await analysis.whenIdle();
  const readyStarted = performance.now();
  const [candidate] = f.report().candidates;
  t.diagnostic(JSON.stringify({ coldReportMs, readyReportMs: performance.now() - readyStarted }));
  assert.ok(candidate.analysisKey);
  const measured = f.service.read(candidate.analysisKey);
  const count = f.calls();
  f.changeExtractor(async () => {
    throw Error("Save must not infer");
  });
  const people = require("../../src/helpers/peopleActions");
  const review = people.listReviewRows(
    f.db,
    f.person.id,
    f.store
  );
  assert.equal(review.length, 1);
  assert.equal(review[0].eligibilityReason, null);
  const page = people.reviewRowsPage(f.db, f.person.id, f.store, false, f.noteId);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].eligibilityReason, null);
  const played = enrollment.play(f.db, f.store, candidate.id);
  assert.equal(played.state, "available");
  f.advance();
  assert.equal(enrollment.complete(f.db, f.store, candidate.id, played.token).success, true);
  const saved = await enrollment.decide(f.db, f.store, null, candidate.id, "approve", played.token);
  assert.equal(saved.success, true);
  assert.equal(f.calls(), count);
  assert.equal(
    require("../../src/helpers/voiceRecordingIdentity").pcmIdentity(played.wav),
    measured.pcmHash
  );
  assert.equal(
    require("../../src/helpers/voiceRecordingIdentity").pcmIdentity(
      enrollment.play(f.db, f.store, candidate.id).wav
    ),
    measured.pcmHash
  );
  assert.equal(
    enrollment.progress(f.db, f.person.id).usable,
    false,
    "one ready span does not graduate the person"
  );
});

for (const [name, options, reason] of [
  ["quiet", { amplitude: 160 }, "quiet"],
  ["clipped", { amplitude: 32767 }, "clipped"],
  ["wrong-dimension", { extract: async () => [1] }, "embedding_unavailable"],
  ["zero", { extract: async () => new Float32Array(192) }, "embedding_unavailable"],
  [
    "non-finite",
    { extract: async () => Float32Array.from({ length: 192 }, () => NaN) },
    "embedding_unavailable",
  ],
])
  test(`${name} canonical audio is never offered`, async (t) => {
    const f = fixture(t, options);
    if (name === "clipped") {
      // More than 1% of exact canonical PCM samples are clipped.
      f.store.spanAsync = async (...args) => {
        const audio = f.store.span(...args);
        if (args[1] === "mic")
          for (let i = 44; i < audio.wav.length; i += 2) audio.wav.writeInt16LE(32767, i);
        return audio;
      };
    }
    const report = await f.ready();
    assert.deepEqual(report.candidates, []);
    assert.equal(report.reasons[reason], 1);
  });

test("inconsistent three-window embeddings are excluded before playback", async (t) => {
  let index = 0;
  const f = fixture(t, {
    extract: async () => {
      const dim = index++ % 2;
      return Float32Array.from({ length: 192 }, (_, i) => (i === dim ? 1 : 0));
    },
  });
  const report = await f.ready();
  assert.deepEqual(report.candidates, []);
  assert.equal(report.reasons.inconsistent, 1);
});

for (const comparison of ["missing", "empty", "unreadable", "partial", "valid"])
  test(`${comparison} comparison audio fails closed unless complete and non-echo`, async (t) => {
    const f = fixture(t, { comparison });
    const decode = f.store.spanAsync.bind(f.store);
    if (comparison === "unreadable" || comparison === "partial")
      f.store.spanAsync = async (note, track, ...args) => {
        if (track !== "system") return decode(note, track, ...args);
        if (comparison === "unreadable") return { state: "unavailable" };
        return { ...(await decode(note, track, ...args)), partial: true };
      };
    const report = await f.ready();
    if (comparison === "valid") {
      assert.equal(report.candidates.length, 1);
      assert.equal(f.service.read(report.candidates[0].analysisKey).echo, "clear");
    } else {
      assert.deepEqual(report.candidates, []);
      assert.equal(report.reasons.echo_unknown, 1);
    }
  });

test("required unreadable comparison audio is unknown, never no echo", async (t) => {
  const f = fixture(t, { comparison: "missing" });
  f.store.begin(f.noteId);
  f.store.append(f.noteId, "mic", f.pcm);
  f.store.append(f.noteId, "system", f.pcm);
  f.store.finish(f.noteId);
  const doc = JSON.parse(f.db.getNote(f.noteId).transcript);
  doc.rows[0].audioSpan.recordingId = f.store.status(f.noteId).recordingId;
  f.db.updateNote(f.noteId, { transcript: JSON.stringify(doc) });
  const decode = f.store.spanAsync.bind(f.store);
  f.store.spanAsync = (note, track, ...args) =>
    track === "system" ? { state: "unavailable" } : decode(note, track, ...args);
  const report = await f.ready();
  assert.deepEqual(report.candidates, []);
  assert.equal(report.reasons.echo_unknown, 1);
  const row = f.db.db
    .prepare("SELECT analysis_key FROM voice_analysis_sources WHERE note_id=?")
    .get(f.noteId);
  assert.equal(f.service.read(row.analysis_key).echo, "unknown");
  f.store.spanAsync = decode;
  f.db.db.prepare("UPDATE voice_analysis_sources SET next_at=0 WHERE state='error'").run();
  const retried = await f.ready();
  assert.deepEqual(retried.candidates, []);
  assert.equal(retried.reasons.overlap, 1, "a recovered comparison is measured, not assumed clear");
});

test("encrypted prepared evidence survives a database restart without new decode or inference", async (t) => {
  const f = fixture(t);
  const [candidate] = (await f.ready()).candidates;
  const calls = f.calls(),
    decodes = f.decodes();
  const sealed = f.db.db
    .prepare("SELECT ciphertext FROM voice_enrollment_analysis")
    .get().ciphertext;
  assert.throws(() => JSON.parse(sealed.toString("utf8")));
  assert.ok(!sealed.includes(Buffer.from("pcmHash")));
  f.restart();
  const [restored] = f.report().candidates;
  assert.equal(restored.analysisKey, candidate.analysisKey);
  assert.equal(f.calls(), calls);
  assert.equal(f.decodes(), decodes);
});

test("source generation changes require reverification; unchanged PCM carries measurements, trim recomputes", async (t) => {
  const f = fixture(t);
  const [candidate] = (await f.ready()).candidates;
  const calls = f.calls(),
    decodes = f.decodes();
  const file = path.join(
    f.store.root,
    String(f.noteId),
    f.store.status(f.noteId).tracks.mic.chunks[0].file
  );
  const before = fs.statSync(file);
  fs.utimesSync(file, before.atime, new Date(before.mtimeMs + 1000));
  assert.deepEqual(f.report().candidates, []);
  await analysis.whenIdle();
  assert.equal(f.report().candidates[0].analysisKey, candidate.analysisKey);
  assert.ok(f.decodes() > decodes);
  assert.equal(f.calls(), calls);
  const doc = JSON.parse(f.db.getNote(f.noteId).transcript);
  doc.rows.push({ ...doc.rows[0], id: "split" });
  f.db.updateNote(f.noteId, { transcript: JSON.stringify(doc) });
  assert.equal(f.report().candidates.length, 2);
  assert.equal(f.calls(), calls, "identical split audio shares analysis");
  doc.rows.pop();
  doc.rows[0].audioSpan.endSample += 12000;
  f.db.updateNote(f.noteId, { transcript: JSON.stringify(doc) });
  assert.deepEqual(f.report().candidates, []);
  await analysis.whenIdle();
  assert.notEqual(f.report().candidates[0].analysisKey, candidate.analysisKey);
  assert.equal(f.calls(), calls + 3);
});

test("erasure waits for in-flight work and late completion cannot resurrect vectors", async (t) => {
  let entered, release;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const blocked = new Promise((resolve) => {
    release = resolve;
  });
  const f = fixture(t, {
    extract: async () => {
      entered();
      await blocked;
      return vector();
    },
  });
  f.report();
  await started;
  let acknowledged = false;
  const erasure = analysis.withVoiceErasure(f.store, () => {
    acknowledged = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(acknowledged, false);
  release();
  await erasure;
  assert.equal(acknowledged, true);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) n FROM voice_enrollment_analysis").get().n, 0);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) n FROM voice_analysis_sources").get().n, 0);
});

for (const amplitude of [160, 10000])
test(`existing approvals retain validity with missing comparison and amplitude ${amplitude}`, async (t) => {
  const f = fixture(t, { amplitude, comparison: "missing" });
  const audio = f.store.span(f.noteId, "mic", 0.25, 3.75);
  const candidate = {
    id: "historical",
    profileId: f.person.id,
    noteId: f.noteId,
    recordingId: f.store.status(f.noteId).recordingId,
    rowIds: ["row"],
    revision: "old-policy",
    track: "mic",
    startSample: 6000,
    endSample: 90000,
    durationSeconds: 3.5,
  };
  clips.save(
    f.db.db,
    candidate,
    audio.wav,
    clips.seal(f.store, audio.wav),
    Buffer.from(vector().buffer)
  );
  f.db.db
    .prepare(
      "INSERT INTO voice_evidence_provenance(sample_id,profile_id,state,recording_id) VALUES (?,?,'resolved',?)"
    )
    .run(candidate.id, f.person.id, candidate.recordingId);
  const before = enrollment.progress(f.db, f.person.id);
  f.report();
  await analysis.whenIdle();
  assert.deepEqual(enrollment.progress(f.db, f.person.id), before);
  assert.equal(
    f.db.db.prepare("SELECT valid FROM voice_exemplar_audio WHERE id=?").get(candidate.id).valid,
    1
  );
  const row = f.db.db
    .prepare("SELECT analysis_key FROM voice_analysis_sources WHERE sample_id=?")
    .get(candidate.id);
  assert.equal(
    suitability.evaluateEnrollmentSuitability({
      analysis: f.service.read(row.analysis_key),
      purpose: "historical",
    }).reason,
    amplitude === 160 ? "quiet" : null
  );
});

test("suitability boundaries preserve current rules and VAD is diagnostic only", () => {
  const good = {
    recipe: suitability.RECIPE,
    canonical: true,
    coverage: true,
    samples: 72000,
    rms: 0.01,
    clippingFraction: 0.01,
    consistency: [0.65, 0.65, 0.65],
    embedding: Array.from(vector()),
    echo: "clear",
    vad: { state: "measured", voicedMilliseconds: 2700 },
  };
  const evaluate = (patch) =>
    suitability.evaluateEnrollmentSuitability({ analysis: { ...good, ...patch } });
  assert.equal(evaluate({}).state, "ready");
  assert.equal(evaluate({ samples: 192000 }).state, "ready");
  for (const [patch, reason] of [
    [{ samples: 71999 }, "short"],
    [{ samples: 192001 }, "long"],
    [{ rms: 0.009999 }, "quiet"],
    [{ clippingFraction: 0.010001 }, "clipped"],
    [{ consistency: [0.65, 0.649999, 1] }, "inconsistent"],
    [{ echo: "unknown" }, "echo_unknown"],
    [{ echo: "absent" }, "echo_unknown"],
  ])
    assert.equal(evaluate(patch).reason, reason);
  assert.equal(evaluate({ vad: { state: "measured", voicedMilliseconds: 0 } }).state, "ready");
  assert.equal(evaluate({ vad: { state: "unavailable" } }).state, "ready");
  assert.equal(suitability.evaluateEnrollmentSuitability({}).state, "pending");
});

test("1000 queued source descriptors never overlap decoding/inference or keep waiting PCM", async (t) => {
  const f = fixture(t);
  const wav = f.store.span(f.noteId, "mic", 0.25, 3.75).wav;
  const other = f.store.span(f.noteId, "system", 0.25, 3.75).wav;
  let active = 0,
    peak = 0,
    decoded = 0,
    comparisons = 0;
  f.store.spanAsync = async (_note, track) => {
    active++;
    peak = Math.max(peak, active);
    if (track === "mic") decoded++;
    else comparisons++;
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    return { state: "available", partial: false, wav: Buffer.from(track === "mic" ? wav : other) };
  };
  for (let i = 0; i < 1000; i++)
    f.service.request({
      noteId: f.noteId,
      track: "mic",
      startSample: i * 120000,
      endSample: i * 120000 + 84000,
    });
  assert.equal(decoded, 0, "discovery holds descriptors, never PCM");
  assert.equal(
    f.db.db.prepare("SELECT COUNT(*) n FROM voice_analysis_sources WHERE state='queued'").get().n,
    1000
  );
  await analysis.whenIdle();
  assert.equal(decoded, 1000);
  assert.equal(comparisons, 1000);
  assert.equal(peak, 1);
  assert.equal(analysis.MAX_DESCRIPTORS, 1);
  assert.equal(
    f.calls(),
    3,
    "byte-identical PCM shares one numeric analysis across source references"
  );
  assert.equal(
    f.db.db.prepare("SELECT COUNT(*) n FROM voice_analysis_sources WHERE state='complete'").get().n,
    1000
  );
});

test("expiry withdraws readiness and encrypted cache bytes are bounded", async (t) => {
  const f = fixture(t);
  const [candidate] = (await f.ready()).candidates;
  f.db.db.prepare("UPDATE voice_enrollment_analysis SET expires_at=0").run();
  assert.deepEqual(f.report().candidates, []);
  await analysis.whenIdle();
  assert.equal(f.report().candidates[0].analysisKey, candidate.analysisKey);
  assert.equal(f.calls(), 6);
  const blob = Buffer.alloc(512 * 1024);
  for (let i = 0; i < 40; i++)
    f.db.db
      .prepare("INSERT INTO voice_enrollment_analysis VALUES (?,?,?,?)")
      .run(`size-${i}`, blob, Date.now() + analysis.TTL_MS, i);
  f.service.prune();
  assert.ok(
    f.db.db.prepare("SELECT SUM(length(ciphertext)) n FROM voice_enrollment_analysis").get().n <=
      analysis.MAX_BYTES
  );
});

test("VAD resets recurrent state and excludes EOF padding from voiced samples", async () => {
  const { diagnostic } = require("../../src/helpers/voiceVadRuntime");
  const session = {
    inputNames: ["input", "state", "sr"],
    outputNames: ["output", "stateN"],
    async run(feeds) {
      const prior = feeds.state.data[0];
      return {
        output: { data: [0.9] },
        stateN: { data: Float32Array.from({ length: 128 }, () => prior + 1) },
      };
    },
  };
  const ort = {
    Tensor: class {
      constructor(type, data, dims) {
        Object.assign(this, { type, data, dims });
      }
    },
  };
  const a = await diagnostic(session, ort, new Float32Array(1025));
  const b = await diagnostic(session, ort, new Float32Array(513));
  const alone = await diagnostic(session, ort, new Float32Array(513));
  assert.equal(a.voicedSamples, 1025);
  assert.equal(b.voicedSamples, 513);
  assert.deepEqual(b, alone);
});

test("an expected comparison with a missing index is unavailable rather than absent", async (t) => {
  const f = fixture(t, { comparison: "missing" });
  const status = f.store.status.bind(f.store);
  f.store.status = (id) => {
    const current = status(id);
    current.tracks.system = { sampleCount: 120000, byteLength: 1, chunks: [] };
    return current;
  };
  const report = await f.ready();
  assert.deepEqual(report.candidates, []);
  assert.equal(report.reasons.echo_unknown, 1);
});

test("same-length replaced PCM with unchanged manifest and mtime invalidates completed listening proof", async (t) => {
  const f = fixture(t);
  const [candidate] = (await f.ready()).candidates;
  const playback = enrollment.play(f.db, f.store, candidate.id);
  f.advance();
  assert.equal(enrollment.complete(f.db, f.store, candidate.id, playback.token).success, true);
  const file = path.join(
    f.store.root,
    String(f.noteId),
    f.store.status(f.noteId).tracks.mic.chunks[0].file
  );
  const stat = fs.statSync(file);
  const packet = encryption.decryptBytes(fs.readFileSync(file));
  const start = 4 + packet.readUInt32LE(0);
  const pcm = codec.decode(packet.subarray(start));
  pcm[24000] ^= 127;
  fs.writeFileSync(
    file,
    encryption.encryptBytes(Buffer.concat([packet.subarray(0, start), codec.encode(pcm)]))
  );
  fs.utimesSync(file, stat.atime, stat.mtime);
  const refused = await enrollment.decide(
    f.db,
    f.store,
    null,
    candidate.id,
    "approve",
    playback.token
  );
  assert.equal(refused.success, false);
  assert.equal(refused.error, "candidate_unavailable");
  assert.deepEqual(f.report().candidates, []);
  await analysis.whenIdle();
  const [replacement] = f.report().candidates;
  assert.equal(replacement.id, candidate.id);
  assert.notEqual(replacement.analysisKey, candidate.analysisKey);
  assert.notEqual(replacement.revision, candidate.revision);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) n FROM voice_exemplar_audio").get().n, 0);
});

test("failed replacement verification cannot inherit the prior binding ready result", async (t) => {
  const f = fixture(t);
  const [candidate] = (await f.ready()).candidates;
  const file = path.join(
    f.store.root,
    String(f.noteId),
    f.store.status(f.noteId).tracks.mic.chunks[0].file
  );
  const stat = fs.statSync(file);
  fs.utimesSync(file, stat.atime, new Date(stat.mtimeMs + 1000));
  f.store.spanAsync = async () => ({ state: "temporary_failure" });
  assert.deepEqual(f.report().candidates, []);
  await analysis.whenIdle();
  const failed = f.report();
  assert.deepEqual(failed.candidates, []);
  assert.equal(failed.reasons.audio, 1);
  const row = f.db.db.prepare("SELECT * FROM voice_analysis_sources WHERE note_id=?").get(f.noteId);
  assert.equal(
    row.analysis_key,
    candidate.analysisKey,
    "old numbers may remain referenced for later reverification"
  );
  assert.equal(
    f.service.request(
      { noteId: f.noteId, track: "mic", startSample: 6000, endSample: 90000 },
      false
    ).state,
    "unavailable"
  );
  f.db.db
    .prepare("UPDATE voice_analysis_sources SET state='running',attempts=3 WHERE id=?")
    .run(row.id);
  f.restart();
  const exhausted = f.report();
  assert.deepEqual(exhausted.candidates, []);
  assert.equal(exhausted.reasons.analysis_interrupted, 1);
  await analysis.whenIdle();
  assert.equal(
    f.db.db.prepare("SELECT attempts FROM voice_analysis_sources WHERE id=?").get(row.id).attempts,
    3
  );
});

test("a cached PCM result cannot certify a different expected interval length", async (t) => {
  const f = fixture(t);
  await f.ready();
  const old = f.store.span(f.noteId, "mic", 0.25, 3.75).wav;
  const doc = JSON.parse(f.db.getNote(f.noteId).transcript);
  doc.rows[0].audioSpan.endSample -= 12000;
  f.db.updateNote(f.noteId, { transcript: JSON.stringify(doc) });
  f.store.spanAsync = async () => ({ state: "available", partial: false, wav: Buffer.from(old) });
  assert.deepEqual(f.report().candidates, []);
  await analysis.whenIdle();
  const report = f.report();
  assert.deepEqual(report.candidates, []);
  assert.equal(report.reasons.audio, 1);
});
