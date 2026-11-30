const { ready: readyEnrollment, configure: configureAnalysis } = require('../lib/preparedEnrollment');
const { EMBEDDING_DIM } = require("../../src/constants/speakerDetection.json");
const createTempDir = require("../lib/tempDir");
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
let dir;
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => dir, getAppPath: () => process.cwd(), isReady: () => false } };
  return originalLoad.call(this, request, parent, isMain);
};
process.env.NODE_ENV = 'test';
const DatabaseManager = require('../../src/helpers/database');
const enrollment = require('../../src/helpers/voiceEnrollment');
const enrollmentTiming = require('../../src/helpers/voiceEnrollmentTiming');
const { listReviewRows, reviewRowsPage, REVIEW_RULES_VERSION } = require('../../src/helpers/peopleActions');

test('all voice guard thresholds carry the same uncalibrated label', () => {
  assert.deepEqual(Object.values(enrollment.calibration).map(item => item.status),
    ['uncalibrated', 'uncalibrated', 'uncalibrated', 'uncalibrated']);
});

test('B45 every offered span can be approved without a late acoustic refusal', async t => {
  const f = fixture(t);
  f.note('quiet');
  const span = f.audio.span;
  f.audio.span = (...args) => {
    const audio = span(...args);
    if (args[1] === 'mic')
      for (let i = 44; i < audio.wav.length; i += 2) audio.wav.writeInt16LE(160, i);
    return audio;
  };
  const candidates = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  for (const candidate of candidates) {
    const playback = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, playback.token);
    const saved = await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', playback.token);
    assert.equal(saved.success, true, `offered span refused at save: ${saved.error}`);
  }
  assert.equal(candidates.length, 0, 'quiet canonical PCM must be excluded before offering');
  assert.equal(enrollment.candidateReport(f.db, f.audio, f.person.id).reasons.quiet, 1);
});

test('decision timing emits one structured debug line after renderer refresh', async t => {
  const logger = require('../../src/helpers/debugLogger');
  const original = logger.debug;
  const lines = [];
  logger.debug = message => lines.push(JSON.parse(message));
  t.after(() => { logger.debug = original; });
  const result = await enrollmentTiming.run('decide', async () => {
    enrollmentTiming.candidateCount(1);
    enrollmentTiming.decoded(12);
    return { success: true };
  }, true);
  assert.equal(lines.length, 0);
  enrollmentTiming.rendererRefresh(result.timingId, 7);
  assert.equal(lines.length, 1);
  assert.deepEqual(Object.keys(lines[0]).sort(), [
    'event', 'action', 'total_ms', 'candidate_scan_ms', 'echo_decode_ms',
    'span_read_ms', 'ffmpeg_decode_ms', 'embed_ms', 'renderer_refresh_ms',
    'candidate_count', 'decode_count',
  ].sort());
  assert.equal(lines[0].renderer_refresh_ms, 7);
  assert.equal(lines[0].event, 'voice_enrollment_ipc_timing');
  assert.equal(lines[0].decode_count, 1);
});

test('review alone queues no candidate or historical analysis; opening enrolment prepares paged and bulk review', async t => {
  const f = fixture(t);
  const { noteId } = f.note('read-only-review');
  const clips = require('../../src/helpers/voiceExemplarAudio');
  const audio = f.audio.span(noteId, 'mic', 0.25, 3.75);
  clips.save(f.db.db, { id: 'historical-review', profileId: f.person.id, noteId,
    recordingId: f.recordingId(noteId), rowIds: ['old-row'], revision: 'old-policy',
    track: 'mic', startSample: 6000, endSample: 90000, durationSeconds: 3.5 },
    audio.wav, clips.seal(f.audio, audio.wav), Buffer.from(new Float32Array(192).fill(1).buffer));
  const analysis = require('../../src/helpers/voiceEnrollmentAnalysis');
  reviewRowsPage(f.db, f.person.id, f.audio, false, noteId);
  const bulk = listReviewRows(f.db, f.person.id, f.audio);
  assert.equal(bulk.length, 1);
  assert.equal(bulk[0].eligibilityReason, 'analysing');
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_analysis_sources').get().n, 0);
  await analysis.whenIdle();
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_analysis_sources').get().n, 0);
  const candidates = await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]);
  assert.equal(candidates.length, 1);
  assert.equal(listReviewRows(f.db, f.person.id, f.audio)[0].eligibilityReason, null);
  assert.equal(reviewRowsPage(f.db, f.person.id, f.audio, false, noteId).rows[0].eligibilityReason, null);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) n FROM voice_analysis_sources WHERE sample_id='historical-review'").get().n, 1);
});

test('review eligibility matches enrolment after owner labels, and changes when audio expires', async t => {
  const f = fixture(t);
  // Begin with unlabelled rows: an ordinary transcript save cannot erase a
  // stored human attribution through the automatic speaker boundary.
  const { noteId } = f.note('review', 5, { labelled: false });
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  for (const row of doc.rows) {
    delete row.speakerName;
    delete row.suggestedProfileId;
    delete row.speakerLockSource;
    row.speakerIsPlaceholder = true;
  }
  doc.rows[1].audioSpan.endSample = doc.rows[1].audioSpan.startSample + 2 * 24000;
  doc.rows[2].overlap = true;
  doc.rows[3].audioSpan.trackId = 'system';
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  f.audio.spanAvailable = (_note, _track, start) => start !== 5 * 24000 + 6000;
  assert.deepEqual(listReviewRows(f.db, null, f.audio).map(row => row.eligibilityReason),
    ['analysing', 'resolution', 'overlap', 'short', 'analysing']);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_analysis_sources').get().n, 0);
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  for (const row of doc.rows) {
    assert.equal(applySpeakerCorrection(f.db, null, {
      type: 'apply', noteId, id: `label-${row.id}`, scope: 'row', rowIds: [row.id],
      name: 'Alex', profileId: f.person.id,
    }).success, true);
  }
  const offered = new Set((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).map(c => c.rowIds[0]));
  const before = listReviewRows(f.db, f.person.id, f.audio);
  const byId = new Map(before.map(row => [row.rowId, row.eligibilityReason]));
  assert.deepEqual([...before.map(row => row.rowId)], ['review-4', 'review-3', 'review-2', 'review-1', 'review-0']);
  assert.equal(byId.get('review-0'), null);
  assert.equal(byId.get('review-1'), 'short');
  assert.equal(byId.get('review-2'), 'overlap');
  assert.equal(byId.get('review-3'), 'resolution');
  assert.equal(byId.get('review-4'), null);
  for (const [rowId, reason] of byId) assert.equal(offered.has(rowId), reason === null, rowId);
  for (const candidate of (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]))) {
    const playback = enrollment.play(f.db, f.audio, candidate.id);
    assert.equal(playback.state, 'available');
    f.completeReview(candidate.id, playback.token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', playback.token)).success, true);
  }
  f.audio.status = () => ({ state: 'expired', bytes: 0 });
  const afterExpiry = new Map(listReviewRows(f.db, f.person.id, f.audio).map(row => [row.rowId, row.eligibilityReason]));
  assert.equal(afterExpiry.get('review-0'), 'reviewed');
  assert.equal(afterExpiry.get('review-4'), 'reviewed');
  assert.equal(afterExpiry.get('review-3'), 'audio');
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 0);
});

test('review and enrolment use the whole shared span, echo guard, and sample cap', async t => {
  const f = fixture(t);
  const { noteId } = f.note('shared', 2);
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[1].audioSpan = { ...doc.rows[0].audioSpan };
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]);
  assert.deepEqual(listReviewRows(f.db, f.person.id, f.audio).map(row => row.eligibilityReason), [null, null]);
  assert.deepEqual((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).map(c => c.rowIds[0]), ['shared-0', 'shared-1']);

  doc.rows[0].recordingId = 'different-recording';
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  assert.deepEqual(listReviewRows(f.db, f.person.id, f.audio).map(row => row.eligibilityReason), [null, 'resolution']);
  assert.deepEqual((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).map(c => c.rowIds[0]), ['shared-1']);
  delete doc.rows[0].recordingId;
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });

  f.audio.status = () => ({ state: 'complete', recordingId: f.recordingId(noteId), tracks: {
    mic: { chunks: [{ startSample: 0, sampleCount: 5 * 24000 }] },
    system: { chunks: [{ startSample: 0, sampleCount: 5 * 24000 }] },
  } });
  const sharedSpan = f.audio.span;
  f.audio.span = (id, _track, ...args) => sharedSpan(id, 'mic', ...args);
  await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]);
  assert.deepEqual(listReviewRows(f.db, f.person.id, f.audio).map(row => row.eligibilityReason), ['overlap', 'overlap']);
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 0);

  f.audio.status = () => ({ state: 'complete', recordingId: f.recordingId(noteId) });
  f.seedCap(noteId);
  assert.deepEqual(listReviewRows(f.db, f.person.id, f.audio).map(row => row.eligibilityReason), ['limit', 'limit']);
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 0);
});

test('a retained legacy row without a persisted span is offered for review', async (t) => {
  const f = fixture(t);
  const { noteId } = f.note('legacy');
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  const startedAt = 1_700_000_000_000;
  Object.assign(doc.rows[0], { timestamp: startedAt + 5_000, speechStart: startedAt + 1_000,
    speechEnd: startedAt + 5_000, recordingId: noteId, recordingOrigin: startedAt,
    timebase: 'epoch' });
  delete doc.rows[0].audioSpan;
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  f.audio.status = () => ({ state: 'complete', bytes: 100, startedAt, recordingId: noteId,
    tracks: { mic: { chunks: [{ startSample: 0, sampleCount: 24000 * 6 }] } } });
  const report = (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]));
  assert.deepEqual(report.candidates.map(candidate => candidate.rowIds[0]), ['legacy-0']);
  assert.equal(report.reasons.audio, 0);
  const { playbackRange } = await import('../../src/utils/meetingAudioPlayback.ts');
  const { buildCalibrationLabels } = require('../../src/helpers/speakerCalibrationExport');
  const status = f.audio.status(noteId);
  const range = playbackRange(doc.rows[0], doc.rows, noteId, startedAt, status.tracks);
  const label = buildCalibrationLabels({ id: noteId, transcript: JSON.stringify(doc) }, {}, status).rows[0];
  assert.deepEqual([label.from, label.to, label.unavailableReason], [range.from, range.to, null]);
  assert.deepEqual([report.candidates[0].startSample, report.candidates[0].endSample],
    [Math.round((Math.max(range.from, label.start) + .25) * 24000),
      Math.round((Math.min(range.to, label.end) - .25) * 24000)]);

  doc.rows[0].audioSpan = { recordingId: 'old-recording', trackId: 'mic',
    startSample: 24000, endSample: 24000 * 5 };
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 1);

  f.audio.status = () => ({ state: 'expired', bytes: 0 });
  const expired = (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]));
  assert.equal(expired.candidates.length, 0);
  assert.equal(expired.reasons.audio, 1);

  f.audio.status = () => ({ state: 'complete', bytes: 100, startedAt, recordingId: noteId,
    tracks: { mic: { chunks: [{ startSample: 24000 * 20, sampleCount: 24000 * 6 }] } } });
  assert.equal((await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id])).reasons.audio, 1);

  delete doc.rows[0].audioSpan;
  doc.rows[0].timestamp = 5;
  delete doc.rows[0].timebase;
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  f.audio.status = () => ({ state: 'complete', bytes: 100, startedAt, recordingId: noteId,
    tracks: { mic: { chunks: [{ startSample: 0, sampleCount: 24000 * 6 }] } } });
  assert.equal((await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id])).reasons.resolution, 1);

  doc.rows[0].timestamp = startedAt + 5_000;
  doc.rows[0].timebase = 'epoch';
  doc.rows[0].speechEnd = startedAt + 3_000;
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  const short = (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]));
  assert.equal(short.candidates.length, 0);
  assert.equal(short.reasons.short, 1);

  doc.rows[0].overlap = true;
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  const overlap = (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]));
  assert.equal(overlap.candidates.length, 0);
  assert.equal(overlap.reasons.overlap, 1);
});

function fixture(t) {
  dir = createTempDir(path.join(os.tmpdir(), 'ow-enroll-'));
  const db = new DatabaseManager();
  t.after(() => { db.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const person = db.createNamedSpeakerProfile('Alex');
  const wav = Buffer.alloc(44 + 24000 * 2 * 4);
  let reviewClock = Date.now();
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(24000, 24);
  wav.writeUInt32LE(48000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(wav.length - 44, 40);
  for (let i = 0; i < 24000 * 4; i++) wav.writeInt16LE(Math.round(10000 * Math.sin(i / 24)), 44 + i * 2);
  const recordingIds = new Map();
  const audio = { encryption: require('../lib/fakeAudioEncryption'), now: () => reviewClock, status: id => ({ state: 'complete', recordingId: recordingIds.get(id) }), span: (_id, _track, from, to) => {
    // Match the requested trimmed span, as the real store does. A fixed 4s WAV
    // concealed duration disagreement with the approved 3.5s sample bounds.
    const samples = Math.round(to * 24000) - Math.round(from * 24000);
    const spanWav = Buffer.alloc(44 + samples * 2);
    wav.copy(spanWav, 0, 0, 44);
    for (let offset = 44; offset < spanWav.length; offset += wav.length - 44)
      wav.copy(spanWav, offset, 44);
    // Distinct fixture recordings contain distinct PCM; a changed fake voice
    // must not masquerade as the very same cached audio.
    for (let i = 44; i < spanWav.length; i += 2)
      spanWav.writeInt16LE((_track === 'system' ? Math.round(9000 * Math.sin((i - 44) / 2 / 37)) : spanWav.readInt16LE(i)) + Number(_id), i);
    spanWav.writeUInt32LE(spanWav.length - 8, 4);
    spanWav.writeUInt32LE(spanWav.length - 44, 40);
    return { state: 'available', wav: spanWav, partial: false };
  } };
  audio.recordingProvenance = id => ({ noteId: id,
    noteIdentity: db.db.prepare('SELECT client_note_id FROM notes WHERE id = ?').get(id)?.client_note_id,
    status: 'complete', recordingId: recordingIds.get(id), tracks: { mic: { chunks: [{ file: 'retained.opus' }] } } });
  const vector = (x, y = 0) => Float32Array.from({ length: EMBEDDING_DIM }, (_, i) => i === 0 ? x : i === 1 ? y : 0);
  const extractor = { extractEmbeddingFromSamples: async () => vector(1) };
  configureAnalysis(db, audio, extractor);
  // Mock stores have no files to stat. Bind their exact returned PCM so tests
  // can replace audio without changing transcript metadata.
  audio.audioRevision = id => require('node:crypto').createHash('sha256')
    .update(JSON.stringify(audio.status(id)))
    .update(audio.span(id, 'mic', .25, 3.75).wav || Buffer.alloc(0))
    .update(audio.span(id, 'system', .25, 3.75).wav || Buffer.alloc(0)).digest('hex');
  const note = (suffix, count = 1, { labelled = true } = {}) => {
    const saved = db.saveNote(`Meeting ${suffix}`, '', 'meeting');
    const noteId = (saved.note || saved).id;
    const recordingId = require('node:crypto').randomUUID();
    recordingIds.set(noteId, recordingId);
    const rows = Array.from({ length: count }, (_, i) => ({ id: `${suffix}-${i}`, source: 'mic', speaker: 'speaker_0',
      ...(labelled ? { speakerName: 'Alex', speakerLockSource: 'user', suggestedProfileId: person.id }
        : { speakerIsPlaceholder: true }),
      audioSpan: { recordingId, trackId: 'mic', startSample: i * 24000 * 5,
        endSample: (i * 5 + 4) * 24000 } }));
    db.updateNote(noteId, { transcript: JSON.stringify({ version: 2, rows }) });
    return { noteId, rows };
  };
  const completeReview = (candidateId, token, store = audio) => {
    reviewClock += 5000;
    store.now = audio.now;
    assert.equal(enrollment.complete(db, store, candidateId, token).success, true);
  };
  const seedCap = noteId => {
    const clips = require('../../src/helpers/voiceExemplarAudio');
    for (let i = 0; i < 20; i++) {
      const id = `cap-${i}`;
      clips.save(db.db, { id, profileId: person.id, noteId, recordingId: recordingIds.get(noteId),
        rowIds: [id], revision: 'approved', track: 'mic', startSample: 24000 * (100 + i * 5),
        endSample: 24000 * (104 + i * 5), durationSeconds: 4 }, wav, clips.seal(audio, wav), Buffer.from(vector(1).buffer));
      db.db.prepare("INSERT INTO voice_evidence_provenance (sample_id, profile_id, state, recording_id) VALUES (?, ?, 'resolved', ?)")
        .run(id, person.id, recordingIds.get(noteId));
    }
  };
  return { db, person, audio, extractor, vector, note, completeReview, seedCap, recordingId: id => recordingIds.get(id) };
}

test('focused candidate rechecks current evidence and falls back after a revision change', async t => {
  const f = fixture(t);
  const { noteId } = f.note('focused');
  const original = require('../../src/helpers/meetingAudioSpan.mjs').resolveMeetingAudioSpan;
  let resolved = 0;
  f.audio.resolveMeetingAudioSpan = (...args) => { resolved++; return original(...args); };
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  assert.ok(resolved > 0);
  resolved = 0;
  assert.deepEqual(enrollment.play(f.db, f.audio, candidate.id).candidate, candidate);
  assert.ok(resolved > 0, 'eligibility must be recomputed from current evidence');
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[0].text = 'revised';
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  enrollment.play(f.db, f.audio, candidate.id);
  assert.ok(resolved > 0, 'revision mismatch must use the authoritative scan');
});

test('enrolment facts are recomputed for every listing, edits, audio loss, expiry and rules changes', async t => {
  const f = fixture(t);
  const { noteId } = f.note('cached');
  const original = require('../../src/helpers/meetingAudioSpan.mjs').resolveMeetingAudioSpan;
  let resolved = 0;
  f.audio.resolveMeetingAudioSpan = (...args) => { resolved++; return original(...args); };
  const cold = (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]));
  assert.ok(resolved > 0);
  resolved = 0;
  assert.deepEqual((await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id])), cold);
  assert.ok(resolved > 0, 'eligibility must be recomputed from current evidence');
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[0].text = 'edited';
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]));
  assert.ok(resolved > 0);
  resolved = 0;
  f.audio.status = () => ({ state: 'deleted', bytes: 0 });
  assert.equal((await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id])).reasons.audio, 1);
  f.audio.status = () => ({ state: 'expired', bytes: 0 });
  assert.equal((await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id])).reasons.audio, 1);
  f.audio.status = () => ({ state: 'complete', recordingId: f.recordingId(noteId) });
  (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]));
  f.audio.spanAvailable = () => false;
  assert.equal((await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id])).reasons.audio, 1);
  f.audio.spanAvailable = () => true;
  resolved = 0;
  (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id, enrollment.ENROLLMENT_RULES_VERSION + 1]));
  assert.ok(resolved > 0);
});

test('changed echo evidence with unchanged recording status invalidates an earlier eligible answer', async t => {
  const f = fixture(t);
  const { noteId } = f.note('echo-change');
  const span = f.audio.span;
  let echo = false;
  f.audio.status = () => ({ state: 'complete', recordingId: f.recordingId(noteId), tracks: {
    mic: { chunks: [{ startSample: 0, sampleCount: 24000 * 5 }] },
    system: { chunks: [{ startSample: 0, sampleCount: 24000 * 5 }] },
  } });
  f.audio.span = (id, track, from, to) => {
    const result = span(id, track === 'system' && echo ? 'mic' : track, from, to);
    if (track === 'system' && !echo) result.wav.fill(0, 44);
    return result;
  };
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 1);
  echo = true;
  const report = (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]));
  assert.equal(report.candidates.length, 0);
  assert.equal(report.reasons.overlap, 1);
});

test('unusable legacy approvals do not consume the current enrollment cap or hide fresh review offers', async t => {
  const f = fixture(t);
  const { noteId } = f.note('reenroll');
  const insert = f.db.db.prepare(`INSERT INTO voice_exemplars
    (id, profile_id, note_id, track, start_sample, end_sample, embedding, approved_at)
    VALUES (?, ?, ?, 'mic', 0, 96000, ?, CURRENT_TIMESTAMP)`);
  for (let i = 0; i < 20; i++) insert.run(`legacy-${i}`, f.person.id, noteId, Buffer.alloc(2048, 1));
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 1);
  assert.equal(enrollment.progress(f.db, f.person.id).cleanSpans, 0);
  assert.equal(f.db.getSpeakerProfiles(true).length, 0);
});

test('listing, repeated play, complete and approve recheck current spans', async t => {
  const f = fixture(t);
  f.note('single-scan');
  const original = require('../../src/helpers/meetingAudioSpan.mjs').resolveMeetingAudioSpan;
  let resolved = 0;
  f.audio.resolveMeetingAudioSpan = (...args) => { resolved++; return original(...args); };
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const listingResolutions = resolved;
  assert.ok(listingResolutions > 0);
  const first = enrollment.play(f.db, f.audio, candidate.id);
  assert.equal(first.state, 'available');
  const second = enrollment.play(f.db, f.audio, candidate.id);
  assert.equal(second.state, 'available');
  f.completeReview(candidate.id, second.token);
  assert.equal((await enrollment.decide(f.db, f.audio, f.extractor,
    candidate.id, 'approve', second.token)).success, true);
  assert.ok(resolved > listingResolutions);
});

test('voice query indexes exist on a fresh database and return after a version 3 upgrade', t => {
  const f = fixture(t);
  const { noteId } = f.note('migration');
  const sql = [
    `SELECT id FROM notes WHERE note_type = 'meeting' AND deleted_at IS NULL ORDER BY id`,
    `SELECT id FROM voice_exemplars WHERE profile_id = ? AND approved_at IS NOT NULL ORDER BY approved_at, id`,
    `SELECT id FROM voice_exemplars WHERE profile_id = ? AND note_id = ? AND track = 'mic'
      AND start_sample < ? AND end_sample > ?`,
    `SELECT id FROM voice_enrollment_candidates WHERE profile_id = ? AND note_id = ?
      AND track = 'mic' AND start_sample = ? AND end_sample = ?`,
  ];
  const args = [[], [f.person.id], [f.person.id, noteId, 120000, 0],
    [f.person.id, noteId, 6000, 90000]];
  const indexNames = ['idx_notes_meeting_live', 'idx_voice_exemplars_profile_approved',
    'idx_voice_exemplars_overlap', 'idx_voice_candidates_overlap',
    'idx_speaker_mappings_profile', 'idx_speaker_run_mappings_profile'];
  for (const name of indexNames)
    assert.ok(f.db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(name));
  for (const name of indexNames) f.db.db.exec(`DROP INDEX ${name}`);
  f.db.db.pragma('user_version = 3');
  const before = sql.map((query, i) => f.db.db.prepare(query).all(...args[i]));
  f.db.db.close();
  const reopened = new DatabaseManager();
  f.db.db = reopened.db;
  assert.equal(f.db.db.pragma('user_version', { simple: true }), 6);
  assert.deepEqual(sql.map((query, i) => f.db.db.prepare(query).all(...args[i])), before);
  for (const name of indexNames)
    assert.ok(f.db.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?")
      .get(name));
});

test('review cache recomputes only edited notes and keeps the person cap live', async t => {
  const f = fixture(t);
  const one = f.note('one', 2).noteId;
  const two = f.note('two', 2).noteId;
  const original = require('../../src/helpers/meetingAudioSpan.mjs').resolveMeetingAudioSpan;
  let resolved = 0;
  f.audio.resolveMeetingAudioSpan = (...args) => { resolved++; return original(...args); };
  await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]);
  const cold = listReviewRows(f.db, f.person.id, f.audio);
  assert.ok(resolved >= 4);
  resolved = 0;
  assert.deepEqual(listReviewRows(f.db, f.person.id, f.audio), cold);
  assert.ok(resolved > 0, 'second open rechecks current evidence');
  const doc = JSON.parse(f.db.getNote(one).transcript);
  doc.rows[0].text = 'edited';
  f.db.updateNote(one, { transcript: JSON.stringify(doc) });
  assert.deepEqual(reviewRowsPage(f.db, f.person.id, f.audio).pending, [one]);
  listReviewRows(f.db, f.person.id, f.audio);
  assert.ok(resolved > 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM review_row_cache').get().n, 2);
  f.seedCap(two);
  resolved = 0;
  assert.deepEqual(listReviewRows(f.db, f.person.id, f.audio).map(row => row.eligibilityReason),
    ['limit', 'limit', 'limit', 'limit']);
  assert.ok(resolved > 0, 'review facts are checked even while the sample cap is live');
  assert.equal(f.db.deleteNote(one).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM review_row_cache WHERE note_id = ?').get(one).n, 0);
});

test('review cache invalidates for removed and expired audio and a rules-version bump', async t => {
  const f = fixture(t);
  const one = f.note('one').noteId;
  const two = f.note('two').noteId;
  await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]);
  listReviewRows(f.db, f.person.id, f.audio);
  f.audio.status = noteId => ({ state: noteId === one ? 'deleted' : 'complete', recordingId: f.recordingId(noteId) });
  assert.deepEqual(reviewRowsPage(f.db, f.person.id, f.audio).pending, [one]);
  listReviewRows(f.db, f.person.id, f.audio);
  assert.equal(listReviewRows(f.db, f.person.id, f.audio).find(row => row.noteId === one).eligibilityReason, 'audio');
  f.audio.status = noteId => ({ state: noteId === two ? 'expired' : 'deleted', recordingId: f.recordingId(noteId) });
  assert.deepEqual(reviewRowsPage(f.db, f.person.id, f.audio).pending, [two]);
  listReviewRows(f.db, f.person.id, f.audio);
  assert.deepEqual(reviewRowsPage(f.db, f.person.id, f.audio, false, null, REVIEW_RULES_VERSION + 1).pending,
    [one, two]);
});

test('twenty-recording review benchmark preserves ordering and grouped reasons on a warm open', async t => {
  const f = fixture(t);
  for (let index = 0; index < 20; index++) {
    const { noteId } = f.note(`note-${String(index).padStart(2, '0')}`);
    const doc = JSON.parse(f.db.getNote(noteId).transcript);
    doc.rows[0].uncertainty = { reason: index % 2 ? 'close_match' : 'overlapping_speech' };
    f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  }
  await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]);
  const original = require('../../src/helpers/meetingAudioSpan.mjs').resolveMeetingAudioSpan;
  let resolved = 0;
  f.audio.resolveMeetingAudioSpan = (...args) => { resolved++; return original(...args); };
  const coldStart = performance.now();
  const cold = listReviewRows(f.db, null, f.audio, true);
  const coldMs = performance.now() - coldStart;
  const coldResolutions = resolved;
  resolved = 0;
  const warmStart = performance.now();
  const warm = listReviewRows(f.db, null, f.audio, true);
  const warmMs = performance.now() - warmStart;
  assert.deepEqual(warm, cold);
  assert.equal(cold.length, 20);
  assert.deepEqual(new Set(cold.map(row => row.reason)),
    new Set(['close_match', 'overlapping_speech']));
  assert.deepEqual(cold.map(row => row.noteId), [...cold.map(row => row.noteId)].sort((a, b) => b - a));
  assert.ok(coldResolutions >= 20);
  assert.ok(coldResolutions <= 40, 'fresh eligibility must use bounded passes, not a rescan per pending note');
  assert.equal(resolved, 20, 'each recording must be rechecked once on the next open');
  console.log(`review cache benchmark: cold ${coldResolutions} span resolutions / ${coldMs.toFixed(1)} ms; warm ${resolved} / ${warmMs.toFixed(1)} ms`);
});

test('fresh identity stays unenrolled; approval needs playback; rejection is durable', async t => {
  const f = fixture(t);
  const { noteId } = f.note('one');
  assert.equal(f.db.getSpeakerProfiles(true).length, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_exemplars').get().n, 0);
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  assert.equal(candidate.noteId, noteId);
  assert.equal(candidate.track, 'mic');
  assert.deepEqual(candidate.rowIds, ['one-0']);
  assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', null)).success, false);
  const played = enrollment.play(f.db, f.audio, candidate.id);
  assert.equal(played.state, 'available');
  f.completeReview(candidate.id, played.token);
  assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'reject', played.token)).success, true);
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 0);
});

test('a rejected exact span from before shared resolution is not offered again', async (t) => {
  const f = fixture(t);
  const { noteId } = f.note('previously-rejected');
  f.db.db.prepare(`INSERT INTO voice_enrollment_candidates
    (id, profile_id, note_id, track, start_sample, end_sample)
    VALUES (?, ?, ?, ?, ?, ?)`)
    .run('old-rejection', f.person.id, noteId, 'mic', 6000, 90000);
  const report = (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]));
  assert.equal(report.candidates.length, 0);
  assert.equal(report.reasons.reviewed, 1);
});

test("a row corrected to this person is offered, while Unknown and another person are not", async (t) => {
  const f = fixture(t);
  const { noteId } = f.note("first-name", 3);
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  for (const row of doc.rows)
    Object.assign(row, {
      speakerName: undefined,
      suggestedProfileId: undefined,
      speakerLockSource: undefined,
      speakerIsPlaceholder: true,
    });
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  const { applySpeakerCorrection } = require("../../src/helpers/speakerCorrectionTransaction");
  assert.equal(
    applySpeakerCorrection(f.db, null, {
      type: "apply",
      noteId,
      id: "initial",
      scope: "row",
      rowIds: ["first-name-0"],
      name: "Alex",
      profileId: f.person.id,
    }).success,
    true
  );
  assert.equal(
    applySpeakerCorrection(f.db, null, {
      type: "apply",
      noteId,
      id: "unknown",
      scope: "row",
      rowIds: ["first-name-1"],
      name: "",
    }).success,
    true
  );
  assert.equal(
    applySpeakerCorrection(f.db, null, {
      type: "apply",
      noteId,
      id: "other",
      scope: "row",
      rowIds: ["first-name-2"],
      name: "Sam",
    }).success,
    true
  );
  assert.equal(f.db.setSpeakerMapping(noteId, "speaker_0", f.person.id, "Alex").success, true);
  assert.deepEqual(
    (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).map((c) => c.rowIds[0]),
    ["first-name-0"]
  );
  assert.equal(
    applySpeakerCorrection(f.db, null, {
      type: "apply",
      noteId,
      id: "later",
      scope: "row",
      rowIds: ["first-name-0"],
      name: "Alex",
      profileId: f.person.id,
    }).success,
    true
  );
  assert.deepEqual(
    (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).map((c) => c.rowIds[0]),
    ["first-name-0"]
  );
  assert.equal(f.db.db.prepare("SELECT COUNT(*) n FROM voice_exemplars").get().n, 0);
});

test("empty enrolment reports short, expired, and two-person rows separately", async (t) => {
  const f = fixture(t);
  const short = f.note("short", 3);
  const expired = f.note("expired", 2);
  const overlap = f.note("overlap");
  for (const { noteId, change } of [
    {
      noteId: short.noteId,
      change: (row) => {
        row.audioSpan.endSample = row.audioSpan.startSample + 2 * 24000;
      },
    },
    {
      noteId: overlap.noteId,
      change: (row) => {
        row.overlap = true;
      },
    },
  ]) {
    const doc = JSON.parse(f.db.getNote(noteId).transcript);
    doc.rows.forEach(change);
    f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  }
  f.audio.status = (id) =>
    id === expired.noteId ? { state: "expired", bytes: 0 } : { state: "complete", recordingId: f.recordingId(id) };
  const report = (await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]));
  assert.deepEqual(report.candidates, []);
  assert.deepEqual(report.reasons, {
    short: 3,
    long: 0,
    audio: 2,
    overlap: 1,
    uncertain: 0,
    reviewed: 0,
    limit: 0,
    resolution: 0,
    analysing: 0, quiet: 0, clipped: 0, inconsistent: 0, echo_unknown: 0,
    embedding_unavailable: 0, analysis_unavailable: 0, key_unavailable: 0, model_unavailable: 0,
  });
});

test('approval requires server-observed playback completion for the same candidate revision', async t => {
  const f = fixture(t);
  const { noteId } = f.note('playback');
  let clock = 1_700_000_000_000;
  f.audio.now = () => clock;
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  assert.deepEqual(await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token),
    { success: false, error: 'playback_required' });
  assert.equal(enrollment.complete(f.db, f.audio, candidate.id, token).success, false);
  clock += 4000;
  assert.equal(enrollment.complete(f.db, f.audio, candidate.id, token).success, true);
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[0].speakerName = 'Changed after playback';
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  assert.deepEqual(await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token),
    { success: false, error: 'candidate_unavailable' });
});

test("a rolled-back approval reports its statement and permits retry with the completed listen", async (t) => {
  const f = fixture(t);
  f.note("retry");
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  f.db.db.exec(`CREATE TRIGGER deny_enrollment BEFORE INSERT ON voice_exemplars
    BEGIN SELECT RAISE(ABORT, 'write refused'); END`);
  const logger = require("../../src/helpers/debugLogger");
  const warnings = [];
  const originalWarn = logger.warn;
  logger.warn = (message, meta) => warnings.push({ message, meta });
  t.after(() => {
    logger.warn = originalWarn;
  });
  const failed = await enrollment.decide(
    f.db,
    f.audio,
    f.extractor,
    candidate.id,
    "approve",
    token
  );
  assert.deepEqual(
    { success: failed.success, error: failed.error },
    { success: false, error: "persistence_failed" }
  );
  assert.equal(enrollment.progress(f.db, f.person.id).approvedSpans, 0);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0].meta, /\n/);
  const log = JSON.parse(warnings[0].meta);
  assert.match(log.statement, /INSERT INTO voice_exemplars/);
  assert.equal(log.code, "persistence_failed");
  assert.equal(log.noteId, candidate.noteId);
  assert.equal(log.personId, candidate.profileId);
  assert.equal(log.candidateId, candidate.id);
  assert.doesNotMatch(JSON.stringify(warnings), /Alex|RIFF|embedding|Meeting retry/);
  f.db.db.exec("DROP TRIGGER deny_enrollment");
  assert.equal(
    (await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, "approve", token)).success,
    true
  );
});

test("a second Play replaces the completed listening proof", async (t) => {
  const f = fixture(t);
  f.note("replacement");
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const first = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, first.token);
  const second = enrollment.play(f.db, f.audio, candidate.id);
  assert.deepEqual(
    await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, "approve", first.token),
    { success: false, error: "playback_required" }
  );
  assert.equal(enrollment.complete(f.db, f.audio, candidate.id, second.token).success, false);
  f.completeReview(candidate.id, second.token);
  assert.equal(
    (await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, "approve", second.token))
      .success,
    true
  );
});

test("an expired proof refuses approval and exposes its deadline to the listener", async (t) => {
  const f = fixture(t);
  f.note("expiry");
  let now = 1000;
  f.audio.now = () => now;
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const playback = enrollment.play(f.db, f.audio, candidate.id);
  assert.equal(playback.expiresAt, 601000);
  now += 5000;
  assert.deepEqual(enrollment.complete(f.db, f.audio, candidate.id, playback.token), {
    success: true,
    expiresAt: 601000,
  });
  now = 601001;
  assert.deepEqual(
    await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, "approve", playback.token),
    { success: false, error: "playback_required" }
  );
});

test("a candidate already saved is reported as approved", async (t) => {
  const f = fixture(t);
  f.note("prior");
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  f.db.db
    .prepare(
      `INSERT INTO voice_exemplars (id, profile_id, note_id, track,
    start_sample, end_sample, embedding, approved_at, row_ids, meeting_date)
    VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?)`
    )
    .run(
      candidate.id,
      candidate.profileId,
      candidate.noteId,
      candidate.track,
      candidate.startSample,
      candidate.endSample,
      Buffer.alloc((EMBEDDING_DIM * 4)),
      JSON.stringify(candidate.rowIds),
      candidate.meetingDate
    );
  assert.deepEqual(
    await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, "approve", token),
    { success: false, error: "already_approved" }
  );
});

test("a changed meeting is distinguished from an ordinary changed candidate", async (t) => {
  const f = fixture(t);
  f.note("deleted");
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  f.db.db
    .prepare("UPDATE notes SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?")
    .run(candidate.noteId);
  assert.deepEqual(
    await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, "approve", token),
    { success: false, error: "person_or_meeting_changed" }
  );
});

test("a busy database refuses save without consuming completed playback", async (t) => {
  const f = fixture(t);
  f.note("busy");
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  const Sqlite = require("better-sqlite3");
  const blocker = new Sqlite(f.db.db.name, {
    nativeBinding: require("../../src/helpers/calibrationNativeReader").bindingPath(),
  });
  t.after(() => blocker.close());
  f.db.db.pragma("busy_timeout = 1");
  blocker.exec("BEGIN IMMEDIATE");
  const failed = await enrollment.decide(
    f.db,
    f.audio,
    f.extractor,
    candidate.id,
    "approve",
    token
  );
  assert.deepEqual(
    { success: failed.success, error: failed.error },
    { success: false, error: "database_busy" }
  );
  blocker.exec("ROLLBACK");
  assert.equal(
    (await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, "approve", token)).success,
    true
  );
});

test("a schema constraint refuses save without consuming completed playback", async (t) => {
  const f = fixture(t);
  f.note("constraint", 2);
  const [first, second] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const firstPlay = enrollment.play(f.db, f.audio, first.id);
  f.completeReview(first.id, firstPlay.token);
  assert.equal(
    (await enrollment.decide(f.db, f.audio, f.extractor, first.id, "approve", firstPlay.token))
      .success,
    true
  );
  f.db.db.exec("CREATE UNIQUE INDEX only_one_voice_per_note ON voice_exemplars(note_id)");
  const { token } = enrollment.play(f.db, f.audio, second.id);
  f.completeReview(second.id, token);
  const failed = await enrollment.decide(f.db, f.audio, f.extractor, second.id, "approve", token);
  assert.deepEqual(
    { success: failed.success, error: failed.error },
    { success: false, error: "constraint_failed" }
  );
  f.db.db.exec("DROP INDEX only_one_voice_per_note");
  assert.equal(
    (await enrollment.decide(f.db, f.audio, f.extractor, second.id, "approve", token)).success,
    true
  );
});

test("a span whose recording changed reports the mismatch", async (t) => {
  const f = fixture(t);
  const { noteId } = f.note("mismatch");
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[0].audioSpan.recordingId = "different-recording";
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  assert.deepEqual(
    await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, "approve", token),
    { success: false, error: "span_mismatch" }
  );
});

test("echo from the other track refuses approval", async (t) => {
  const f = fixture(t);
  const { noteId } = f.note("echo");
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token, wav } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  // The other track's span only becomes readable after the eligibility recheck,
  // so the decide-time echo backstop must catch it.
  let otherReads = 0;
  f.audio.status = () => ({
    state: "complete",
    recordingId: f.recordingId(noteId),
    tracks: {
      // Chunk larger than span+margin keeps the candidate revision stable.
      mic: { chunks: [{ startSample: 0, sampleCount: 24000 * 10 }] },
      system: { chunks: [{ startSample: 0, sampleCount: 24000 * 10 }] },
    },
  });
  f.audio.span = (id, track) => {
    if (track !== "system") return { state: "available", wav, partial: false };
    otherReads += 1;
    return otherReads <= 1
      ? { state: "missing" }
      : { state: "available", wav, partial: false };
  };
  assert.deepEqual(
    await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, "approve", token),
    { success: false, error: "candidate_unavailable" }
  );
});

test('elapsed time and a forged completion cannot replace audible playback in the requesting window', async t => {
  const f = fixture(t);
  f.note('audible');
  let clock = 1000;
  const store = { ...f.audio, now: () => clock };
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, store, f.person.id]));
  const sender = new EventEmitter();
  let audible = false;
  sender.isCurrentlyAudible = () => audible;
  const otherWindow = new EventEmitter();
  otherWindow.isCurrentlyAudible = () => false;
  const first = enrollment.play(f.db, store, candidate.id, sender);
  clock += 5000;
  assert.deepEqual(enrollment.complete(f.db, store, candidate.id, first.token, sender),
    { success: false, error: 'playback_required' });
  const second = enrollment.play(f.db, store, candidate.id, sender);
  audible = true;
  sender.emit('audio-state-changed', { audible: true });
  clock += 4000;
  audible = false;
  sender.emit('audio-state-changed', { audible: false });
  assert.deepEqual(enrollment.complete(f.db, store, candidate.id, second.token, otherWindow),
    { success: false, error: 'playback_required' });
  assert.deepEqual(enrollment.complete(f.db, store, candidate.id, second.token, sender),
    { success: true, expiresAt: 606000 });
  assert.equal((await enrollment.decide(f.db, store, f.extractor, candidate.id, 'reject', second.token, otherWindow)).success, false);
  assert.equal((await enrollment.decide(f.db, store, f.extractor, candidate.id, 'reject', second.token, sender)).success, true);
});

test('three approved corrected spans across two recordings graduate without naming rows; a later correction demotes', async t => {
  const f = fixture(t);
  f.note('one', 2); f.note('two');
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  for (const suffix of ['one', 'two']) {
    const noteId = f.db.db.prepare('SELECT id FROM notes WHERE title = ?').get(`Meeting ${suffix}`).id;
    const rowIds = suffix === 'one' ? ['one-0', 'one-1'] : ['two-0'];
    assert.equal(applySpeakerCorrection(f.db, null, { type: 'apply', noteId, id: `label-${suffix}`,
      scope: 'row', rowIds, name: 'Alex', profileId: f.person.id }).success, true);
  }
  const transcriptsBeforeApproval = f.db.db.prepare("SELECT id, transcript FROM notes WHERE title IN ('Meeting one', 'Meeting two') ORDER BY id").all();
  const candidates = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  assert.equal(candidates.length, 3);
  assert.ok(candidates.every(candidate => candidate.everCorrected));
  for (const candidate of candidates) {
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token)).success, true);
  }
  assert.equal(enrollment.progress(f.db, f.person.id).usable, true);
  assert.equal(f.db.getSpeakerProfiles(true).length, 1);
  assert.deepEqual(f.db.db.prepare("SELECT id, transcript FROM notes WHERE title IN ('Meeting one', 'Meeting two') ORDER BY id").all(), transcriptsBeforeApproval);
  const note = f.db.db.prepare("SELECT id FROM notes WHERE title = 'Meeting one'").get().id;
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'apply', noteId: note, id: 'fix-one',
    scope: 'row', rowIds: ['one-0'], name: 'Bob' }).success, true);
  assert.equal(enrollment.progress(f.db, f.person.id).usable, false);
  assert.equal(f.db.getSpeakerProfiles(true).length, 0);
});

test('three legacy spans across two labelled meetings graduate only after each full review', async (t) => {
  const f = fixture(t);
  const first = f.note('legacy-one', 2);
  const second = f.note('legacy-two');
  const startedAt = 1_700_000_000_000;
  for (const { noteId } of [first, second]) {
    const doc = JSON.parse(f.db.getNote(noteId).transcript);
    for (const [index, row] of doc.rows.entries()) {
      delete row.audioSpan;
      Object.assign(row, { timebase: 'epoch', recordingId: noteId, recordingOrigin: startedAt,
        speechStart: startedAt + index * 5_000,
        speechEnd: startedAt + index * 5_000 + 4_000,
        timestamp: startedAt + index * 5_000 + 4_000 });
    }
    f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  }
  f.audio.status = (noteId) => ({ state: 'complete', bytes: 100, recordingId: noteId,
    startedAt, tracks: { mic: { chunks: [{ startSample: 0, sampleCount: 24000 * 15 }] } } });
  const candidates = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  assert.equal(candidates.length, 3, 'synthetic two-meeting fixture offers three rows');
  assert.equal(enrollment.progress(f.db, f.person.id).usable, false);
  for (const candidate of candidates) {
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id,
      'approve', null)).success, false);
    const playback = enrollment.play(f.db, f.audio, candidate.id);
    assert.equal(playback.state, 'available');
    f.completeReview(candidate.id, playback.token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id,
      'approve', playback.token)).success, true);
  }
  assert.equal(enrollment.progress(f.db, f.person.id).usable, true);
  assert.equal((await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id])).reasons.reviewed, 3);
});

test('cloud label adoption demotes a profile backed by changed rows', async t => {
  const f = fixture(t);
  f.note('adopt-one', 2); f.note('adopt-two');
  for (const candidate of (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]))) {
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token)).success, true);
  }
  assert.equal(enrollment.progress(f.db, f.person.id).usable, true);
  const noteId = f.db.db.prepare("SELECT id FROM notes WHERE title = 'Meeting adopt-one'").get().id;
  const cloud = JSON.parse(f.db.getNote(noteId).transcript);
  cloud.rows[0].speakerName = 'Cloud name';
  f.db.db.prepare('UPDATE notes SET cloud_transcript = ? WHERE id = ?').run(JSON.stringify(cloud), noteId);
  assert.equal(f.db.takeCloudSpeakerLabels(noteId).success, true);
  assert.equal(enrollment.progress(f.db, f.person.id).usable, false);
  assert.equal(f.db.getSpeakerProfiles(true).length, 0);
});

test('a direct transcript attribution change invalidates contributing evidence', async t => {
  const f = fixture(t);
  f.note('direct-one', 2); f.note('direct-two');
  for (const candidate of (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]))) {
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token)).success, true);
  }
  const noteId = f.db.db.prepare("SELECT id FROM notes WHERE title = 'Meeting direct-one'").get().id;
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[0].speakerName = 'Sam';
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  assert.equal(f.db.getSpeakerProfiles(true).length, 0);
});

test('changing a contributing speaker mapping demotes the old identity', async t => {
  const f = fixture(t);
  const first = f.note('mapped-one', 2), second = f.note('mapped-two');
  for (const { noteId } of [first, second]) {
    const doc = JSON.parse(f.db.getNote(noteId).transcript);
    for (const row of doc.rows) { delete row.speakerLockSource; delete row.suggestedProfileId; }
    f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
    assert.equal(f.db.setSpeakerMapping(noteId, 'speaker_0', f.person.id, 'Alex').success, true);
  }
  for (const candidate of (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]))) {
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token)).success, true);
  }
  assert.equal(f.db.getSpeakerProfiles(true).length, 1);
  const bob = f.db.createNamedSpeakerProfile('Bob');
  assert.equal(f.db.setSpeakerMapping(first.noteId, 'speaker_0', bob.id, 'Bob').success, true);
  assert.equal(f.db.getSpeakerProfiles(true).length, 0);
});

test('two spans in one meeting stay provisional; an odd approved vector is surfaced', async t => {
  const f = fixture(t);
  f.note('one', 2);
  for (const candidate of (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]))) {
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token);
  }
  assert.equal(enrollment.progress(f.db, f.person.id).usable, false);
  assert.equal(enrollment.progress(f.db, f.person.id).meetings, 1);
  f.note('two');
  f.extractor.extractEmbeddingFromSamples = async () => f.vector(0, 1);
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token);
  assert.equal(enrollment.progress(f.db, f.person.id).conflict, true);
  const samples = enrollment.listSamples(f.db, f.person.id);
  assert.equal(samples.find(sample => sample.noteTitle === 'Meeting two').odd, true);
  assert.equal(enrollment.progress(f.db, f.person.id).usable, false);
  assert.equal(f.db.getSpeakerProfiles(true).length, 0);
  assert.equal(enrollment.removeSample(f.db, samples.find(sample => sample.odd).id).success, true);
  assert.equal(enrollment.progress(f.db, f.person.id).conflict, false);
});

test('overlapping rows cannot count the same audio twice', async t => {
  const f = fixture(t);
  const { noteId } = f.note('same-audio', 2);
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[1].audioSpan.startSample = 24000;
  doc.rows[1].audioSpan.endSample = 24000 * 5;
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  assert.ok(candidate);
  assert.equal((await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id])).reasons.short, 1);
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  const decision = await enrollment.decide(f.db, f.audio, f.extractor,
    candidate.id, 'approve', token);
  assert.equal(decision.success, true);
  assert.equal(decision.offers.candidates.length, 0);
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 0);
  assert.equal(enrollment.play(f.db, f.audio, candidate.id).state, 'available');
});

test('reset and clear voice data remove approved samples; deleted audio cannot leave an offer', async t => {
  const f = fixture(t);
  f.note('one');
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_enrollment_fact_cache').get().n, 1);
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token);
  const people = require('../../src/helpers/peopleActions');
  assert.equal(people.applyPersonAction(f.db, { type: 'reset', profileId: f.person.id }).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_enrollment_fact_cache').get().n, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_exemplars').get().n, 0);
  f.audio.status = () => ({ state: 'deleted', bytes: 0 });
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 0);
  assert.equal(people.clearVoiceData(f.db, people.previewClearVoiceData(f.db)).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_enrollment_fact_cache').get().n, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_exemplars').get().n, 0);
});

test('enrolment decisions undo in the same ordered action history', async t => {
  const f = fixture(t);
  f.note('one');
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  const action = await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'reject', token);
  assert.equal(require('../../src/helpers/peopleActions').listPeopleActions(f.db)[0].id, action.id);
  assert.equal(enrollment.undo(f.db, action.id).success, true);
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 1);
});

test('deleting recording audio preserves approved audio and vectors and blocks recording-owned undo', async t => {
  const f = fixture(t);
  const { noteId } = f.note('one');
  const { MeetingAudioStore, RATE } = require('../../src/helpers/meetingAudioStore');
  const store = new MeetingAudioStore(path.join(dir, 'retained-audio'), { database: f.db,
    encryption: { encryptBytes: bytes => bytes, decryptBytes: bytes => bytes },
    codec: require('../lib/fakeAudioCodec') });
  const pcm = Buffer.alloc(RATE * 2 * 4);
  for (let i = 0; i < RATE * 4; i++) pcm.writeInt16LE(Math.round(10000 * Math.sin(i / 24)), i * 2);
  const startedAt = Date.now();
  store.begin(noteId, startedAt);
  store.append(noteId, 'mic', pcm, startedAt);
  const comparison = Buffer.alloc(pcm.length);
  for (let i = 0; i < RATE * 4; i++) comparison.writeInt16LE(Math.round(9000 * Math.sin(i / 37)), i * 2);
  store.append(noteId, 'system', comparison, startedAt);
  store.finish(noteId);
  const transcript = JSON.parse(f.db.getNote(noteId).transcript);
  transcript.rows[0].audioSpan.recordingId = store.status(noteId).recordingId;
  f.db.updateNote(noteId, { transcript: JSON.stringify(transcript) });
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, store, f.person.id]));
  assert.ok(candidate);
  const playback = enrollment.play(f.db, store, candidate.id);
  assert.equal(playback.state, 'available', JSON.stringify({ state: playback.state, status: store.status(noteId) }));
  const { token, wav } = playback;
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  f.completeReview(candidate.id, token, store);
  const decision = await enrollment.decide(f.db, store, f.extractor, candidate.id, 'approve', token);
  assert.equal(decision.success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_exemplars').get().n, 1);
  listReviewRows(f.db, f.person.id, store);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM review_row_cache WHERE note_id = ?').get(noteId).n, 1);
  store.delete(noteId);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM review_row_cache WHERE note_id = ?').get(noteId).n, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_exemplars').get().n, 0);
  assert.equal(f.db.db.prepare('SELECT length(embedding) n FROM speaker_profiles WHERE id = ?').get(f.person.id).n, (EMBEDDING_DIM * 4));
  assert.deepEqual(enrollment.play(f.db, store, candidate.id).wav, wav);
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, store, f.person.id])).length, 0);
  assert.equal(enrollment.undo(f.db, decision.id).success, false);
});

test('retention expiry makes a persisted review fact stale before the audio sweep', async t => {
  const f = fixture(t);
  const { noteId } = f.note('retention');
  const { MeetingAudioStore, RATE } = require('../../src/helpers/meetingAudioStore');
  const startedAt = Date.now();
  let now = startedAt;
  const store = new MeetingAudioStore(path.join(dir, 'review-retention'), { database: f.db,
    now: () => now, encryption: { encryptBytes: bytes => bytes, decryptBytes: bytes => bytes },
    codec: require('../lib/fakeAudioCodec') });
  store.begin(noteId, startedAt);
  store.append(noteId, 'mic', Buffer.alloc(RATE * 2 * 4), startedAt);
  store.finish(noteId);
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[0].audioSpan.recordingId = store.status(noteId).recordingId;
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  await readyEnrollment(enrollment.listCandidates, [f.db, store, f.person.id]);
  listReviewRows(f.db, f.person.id, store);
  assert.deepEqual(reviewRowsPage(f.db, f.person.id, store).pending, []);
  now += 3 * 86400000;
  assert.equal(store.status(noteId).state, 'expired');
  assert.deepEqual(reviewRowsPage(f.db, f.person.id, store).pending, [noteId]);
  assert.equal(listReviewRows(f.db, f.person.id, store)[0].eligibilityReason, 'audio');
  store.purgeAll();
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM review_row_cache').get().n, 0);
});

test('deleting source audio scrubs older clear-voice embedding snapshots', t => {
  const f = fixture(t);
  const { noteId } = f.note('snapshot');
  f.db.db.prepare('INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, ?, ?)')
    .run(noteId, 'speaker_0', Buffer.from([1, 2, 3, 4]));
  const people = require('../../src/helpers/peopleActions');
  const action = people.clearVoiceData(f.db, people.previewClearVoiceData(f.db));
  assert.equal(action.success, true);
  const { MeetingAudioStore } = require('../../src/helpers/meetingAudioStore');
  const store = new MeetingAudioStore(path.join(dir, 'snapshot-audio'), { database: f.db,
    encryption: { encryptBytes: bytes => bytes, decryptBytes: bytes => bytes },
    codec: require('../lib/fakeAudioCodec') });
  store.begin(noteId); store.finish(noteId);
  store.delete(noteId);
  assert.equal(people.undoClearVoiceData(f.db, action.id).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM note_speaker_embeddings WHERE note_id = ?').get(noteId).n, 0);
});

test('fresh install can delete its first recording before any enrolment action', t => {
  const f = fixture(t);
  const { noteId } = f.note('first');
  const { MeetingAudioStore } = require('../../src/helpers/meetingAudioStore');
  const store = new MeetingAudioStore(path.join(dir, 'fresh-audio'), { database: f.db,
    encryption: { encryptBytes: bytes => bytes, decryptBytes: bytes => bytes },
    codec: require('../lib/fakeAudioCodec') });
  store.begin(noteId);
  store.finish(noteId);
  assert.equal(store.delete(noteId).state, 'deleted');
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_exemplars').get().n, 0);
});

function assertRecordingDiversityRequired(f) {
  f.db.db.exec("UPDATE voice_exemplars SET recording_id = 'same-recording'; UPDATE voice_exemplar_audio SET recording_id = 'same-recording'");
  // Cached IDs and mutable transcripts cannot change an approval's provenance.
  assert.equal(enrollment.progress(f.db, f.person.id).usable, true);
  f.db.db.exec("UPDATE voice_evidence_provenance SET recording_id = 'same-recording' WHERE state = 'resolved'");
  assert.equal(enrollment.progress(f.db, f.person.id).meetings, 1);
  assert.equal(enrollment.progress(f.db, f.person.id).usable, false);
  f.db.db.exec("UPDATE voice_exemplars SET recording_id = NULL; UPDATE voice_exemplar_audio SET recording_id = NULL; UPDATE notes SET transcript = replace(transcript, 'recordingId', 'unknownRecordingId')");
  f.db.db.exec("DELETE FROM voice_evidence_provenance");
  assert.equal(enrollment.progress(f.db, f.person.id).meetings, 0);
  assert.equal(enrollment.progress(f.db, f.person.id).usable, false);
  assert.equal(enrollment.resolveProfile(f.db.db, f.person.id).embedding.length, 0);
}

test('note FK deletion preserves a profile and its person-owned approved meetings', async t => {
  const f = fixture(t);
  const first = f.note('one', 2), second = f.note('two');
  for (const candidate of (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]))) {
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token)).success, true);
  }
  assert.equal(enrollment.progress(f.db, f.person.id).meetings, 2);
  assert.equal(new Set(f.db.db.prepare('SELECT recording_id FROM voice_exemplar_audio').all().map(row => row.recording_id)).size, 2);
  assert.equal(f.db.getSpeakerProfiles(true).length, 1);
  f.db.db.prepare('DELETE FROM notes WHERE id = ?').run(first.noteId);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_exemplars').get().n, 1);
  assert.equal(f.db.getSpeakerProfiles(true).length, 1);
  assert.equal(f.db.db.prepare('SELECT voice_usable FROM speaker_profiles WHERE id = ?').get(f.person.id).voice_usable, 1);
  assert.equal(enrollment.progress(f.db, f.person.id).approvedSpans, 3);
  assert.equal(enrollment.progress(f.db, f.person.id).meetings, 2);
  assert.equal(enrollment.progress(f.db, f.person.id).usable, true);
  assert.ok(f.db.db.prepare('SELECT 1 FROM notes WHERE id = ?').get(second.noteId));
  assertRecordingDiversityRequired(f);
});

test('audio deletion preserves all four durable samples and profile eligibility', async t => {
  const f = fixture(t);
  const first = f.note('remove-one'); f.note('keep-two', 2); f.note('keep-three');
  for (const candidate of (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]))) {
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token)).success, true);
  }
  assert.equal(new Set(f.db.db.prepare('SELECT recording_id FROM voice_exemplar_audio').all().map(row => row.recording_id)).size, 3);
  assert.equal(f.db.getSpeakerProfiles(true).length, 1);
  assert.equal(enrollment.progress(f.db, f.person.id).approvedSpans, 4);
  enrollment.removeNoteEvidence(f.db.db, first.noteId);
  assert.equal(enrollment.progress(f.db, f.person.id).approvedSpans, 4);
  assert.equal(enrollment.progress(f.db, f.person.id).meetings, 3);
  assert.equal(enrollment.progress(f.db, f.person.id).usable, true);
  assert.equal(f.db.db.prepare('SELECT voice_usable FROM speaker_profiles WHERE id = ?').get(f.person.id).voice_usable, 1);
  assert.equal(f.db.getSpeakerProfiles(true).length, 1);
  assertRecordingDiversityRequired(f);
});

test('hard note deletion scrubs note-owned actions and preserves durable audio and vectors', async t => {
  const f = fixture(t);
  const { noteId } = f.note('gone');
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token);
  assert.equal(f.db.hardDeleteNote(noteId).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_exemplars').get().n, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_enrollment_actions').get().n, 0);
  assert.equal(f.db.db.prepare('SELECT length(embedding) n FROM speaker_profiles WHERE id = ?').get(f.person.id).n, (EMBEDDING_DIM * 4));
  assert.equal(enrollment.play(f.db, f.audio, candidate.id).state, 'available');
});

test('merging two approved voices preserves samples and flags the mixed profile', async t => {
  const f = fixture(t);
  f.note('one', 2); f.note('two');
  for (const candidate of (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]))) {
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token);
  }
  const bob = f.db.createNamedSpeakerProfile('Bob');
  const { noteId } = f.note('bob');
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[0].suggestedProfileId = bob.id;
  doc.rows[0].speakerName = 'Bob';
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  f.extractor.extractEmbeddingFromSamples = async () => f.vector(0, 1);
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, bob.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token);
  const people = require('../../src/helpers/peopleActions');
  const merged = people.applyPersonAction(f.db, { type: 'merge', profileId: bob.id, survivorId: f.person.id });
  assert.equal(merged.success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_exemplars').get().n, 4);
  assert.equal(enrollment.progress(f.db, f.person.id).conflict, true);
  assert.equal(f.db.getSpeakerProfiles(true).length, 0);
  assert.equal(people.undoPersonAction(f.db, merged.id).success, true);
  assert.equal(enrollment.progress(f.db, f.person.id).conflict, false);
  assert.equal(enrollment.listSamples(f.db, bob.id).length, 1);
});

test('merge and reset retain rejected candidate tombstones', async t => {
  const f = fixture(t);
  f.note('rejected');
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'reject', token)).success, true);
  const survivor = f.db.createNamedSpeakerProfile('Bob');
  const people = require('../../src/helpers/peopleActions');
  assert.equal(people.applyPersonAction(f.db, { type: 'merge', profileId: f.person.id,
    survivorId: survivor.id }).success, true);
  assert.equal(f.db.db.prepare('SELECT profile_id FROM voice_enrollment_candidates WHERE id = ?').get(candidate.id)?.profile_id, survivor.id);
  assert.equal(people.applyPersonAction(f.db, { type: 'reset', profileId: survivor.id }).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_enrollment_candidates WHERE id = ?').get(candidate.id).n, 1);
});

test('merge does not reoffer transferred spans and restores source ownership after recording deletion and undo', async t => {
  const f = fixture(t);
  const source = f.note('source');
  const survivor = f.db.createNamedSpeakerProfile('Bob');
  const target = f.note('survivor');
  const doc = JSON.parse(f.db.getNote(target.noteId).transcript);
  doc.rows[0].suggestedProfileId = survivor.id;
  f.db.updateNote(target.noteId, { transcript: JSON.stringify(doc) });
  for (const profileId of [f.person.id, survivor.id]) {
    const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, profileId]));
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token)).success, true);
  }
  const people = require('../../src/helpers/peopleActions');
  const merged = people.applyPersonAction(f.db, { type: 'merge', profileId: f.person.id, survivorId: survivor.id });
  assert.equal(merged.success, true);
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, survivor.id])).length, 0);
  const clips = f.db.db.prepare('SELECT id, note_id, ciphertext FROM voice_exemplar_audio ORDER BY id').all();
  assert.equal(clips.length, 2);
  enrollment.removeNoteEvidence(f.db.db, target.noteId);
  assert.equal(people.undoPersonAction(f.db, merged.id).success, true);
  const survivorProfile = f.db.db.prepare('SELECT length(embedding) n, sample_count FROM speaker_profiles WHERE id = ?').get(survivor.id);
  assert.equal(survivorProfile.n, (EMBEDDING_DIM * 4));
  assert.equal(survivorProfile.sample_count, 1);
  assert.equal(enrollment.listSamples(f.db, survivor.id).length, 1);
  assert.equal(enrollment.listSamples(f.db, f.person.id).length, 1);
  for (const clip of clips) {
    const restored = f.db.db.prepare('SELECT profile_id, ciphertext FROM voice_exemplar_audio WHERE id = ?').get(clip.id);
    assert.equal(restored.profile_id, clip.note_id === source.noteId ? f.person.id : survivor.id);
    assert.deepEqual(restored.ciphertext, clip.ciphertext);
  }
  assert.equal(f.db.db.prepare('SELECT profile_id FROM voice_enrollment_actions WHERE note_id = ?').get(source.noteId).profile_id, f.person.id);
  assert.equal(f.db.db.prepare("SELECT profile_id FROM speaker_global_actions WHERE kind = 'enrollment' AND note_id = ?").get(source.noteId).profile_id, f.person.id);
  assert.ok(f.db.db.prepare('SELECT id FROM notes WHERE id = ?').get(source.noteId));
});

test('renaming a person keeps approved acoustic provenance clean', async t => {
  const f = fixture(t);
  f.note('one', 2); f.note('two');
  for (const candidate of (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]))) {
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token);
  }
  const people = require('../../src/helpers/peopleActions');
  assert.equal(people.applyPersonAction(f.db, { type: 'rename', profileId: f.person.id, name: 'Alex Rivera' }).success, true);
  assert.equal(enrollment.progress(f.db, f.person.id).usable, true);
  assert.equal(f.db.getSpeakerProfiles(true).length, 1);
});

test('overlapping speech and canonical clipped audio are excluded before offering', async t => {
  const f = fixture(t);
  const { noteId } = f.note('quality');
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[0].uncertainty = { reason: 'overlapping_speech' };
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 0);
  assert.equal(enrollment.candidateReport(f.db, f.audio, f.person.id).reasons.overlap, 1);
  delete doc.rows[0].uncertainty;
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  const span = f.audio.span;
  f.audio.span = (...args) => {
    const audio = span(...args);
    if (args[1] === 'mic')
      for (let i = 44; i < audio.wav.length; i += 2) audio.wav.writeInt16LE(32767, i);
    return audio;
  };
  const report = await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]);
  assert.deepEqual(report.candidates, []);
  assert.equal(report.reasons.clipped, 1);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM voice_exemplars').get().n, 0);
});

test('B1 shared machine cluster cannot enrol overlapping human owners', async t => {
  const f = fixture(t);
  const { noteId } = f.note('two-owners', 2);
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  doc.rows[1].audioSpan = { ...doc.rows[0].audioSpan };
  f.db.updateNote(noteId, { transcript: JSON.stringify(doc) });
  const bob = f.db.createNamedSpeakerProfile('Bob');
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'apply', noteId, id: 'bob-owner',
    scope: 'row', rowIds: [doc.rows[1].id], name: 'Bob', profileId: bob.id }).success, true);
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 0);
  assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, bob.id])).length, 0);
});

test('B2 removing an odd or surplus sample restores sufficient approved evidence', async t => {
  const f = fixture(t);
  f.note('clean-a', 2);
  f.note('clean-b', 1);
  for (const candidate of (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]))) {
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token)).success, true);
  }
  assert.equal(enrollment.progress(f.db, f.person.id).usable, true);
  for (const odd of [true, false]) {
    f.note(`surplus-${odd}`);
    f.extractor.extractEmbeddingFromSamples = async () => odd ? f.vector(0, 1) : f.vector(1);
    const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    assert.equal((await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token)).success, true);
    assert.equal(enrollment.removeSample(f.db, candidate.id).success, true);
    assert.equal(enrollment.progress(f.db, f.person.id).usable, true, `remaining evidence after odd=${odd}`);
    assert.equal(enrollment.progress(f.db, f.person.id).cleanSpans, 3);
  }
});

test('B3 a post-commit candidate refresh failure remains committed success', async t => {
  const f = fixture(t);
  f.note('post-commit');
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  const status = f.audio.status;
  f.audio.status = (...args) => {
    if (f.db.db.prepare('SELECT 1 FROM voice_exemplar_audio').get()) throw Error('refresh failed');
    return status(...args);
  };
  const result = await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token);
  assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM voice_exemplar_audio').get().n, 1);
  assert.equal(result.success, true);
  assert.equal(result.refreshFailed, true);
});

test('B6 expired audio reports availability before recording identity mismatch', async t => {
  const f = fixture(t);
  f.note('expired-after-listen');
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const { token } = enrollment.play(f.db, f.audio, candidate.id);
  f.completeReview(candidate.id, token);
  f.audio.status = () => ({ state: 'expired', bytes: 0 });
  assert.deepEqual(await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token),
    { success: false, error: 'audio_unavailable' });
});

test('B6 missing samples have a specific translated error', t => {
  const f = fixture(t);
  const result = enrollment.removeSample(f.db, 'already-removed');
  assert.equal(result.error, 'sample_missing');
  assert.equal(require('../../src/locales/en/translation.json').people.enrollmentErrors[result.error],
    'This sample was already removed. Refresh the list.');
});

test('B6 changed source integrity withdraws a ready offer before playback', async t => {
  const f = fixture(t);
  f.note('integrity');
  const [candidate] = await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]);
  const span = f.audio.span;
  f.audio.span = (noteId, track, from, to) => span(noteId, track, from, to + 0.5);
  assert.equal(enrollment.play(f.db, f.audio, candidate.id).state, 'unavailable');
  const report = await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]);
  assert.deepEqual(report.candidates, []);
  assert.equal(report.reasons.audio, 1);
  assert.equal(f.db.db.prepare('SELECT count(*) n FROM voice_exemplar_audio').get().n, 0);
  assert.equal(f.db.db.prepare('SELECT count(*) n FROM voice_exemplars').get().n, 0);
});

test('B7 starting another candidate invalidates the sender previous proof', async t => {
  const f = fixture(t);
  f.note('competing-playback', 2);
  let now = 1000;
  f.audio.now = () => now;
  const sender = new EventEmitter();
  const [first, second] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const a = enrollment.play(f.db, f.audio, first.id, sender);
  const b = enrollment.play(f.db, f.audio, second.id, sender);
  sender.emit('audio-state-changed', { audible: true });
  now += 5000;
  sender.emit('audio-state-changed', { audible: false });
  assert.equal(enrollment.complete(f.db, f.audio, first.id, a.token, sender).success, false);
  assert.equal(enrollment.complete(f.db, f.audio, second.id, b.token, sender).success, true);
});

test('B7 a muted sender cannot complete a listening proof', async t => {
  const f = fixture(t);
  f.note('muted-playback');
  let now = 1000;
  f.audio.now = () => now;
  const sender = new EventEmitter();
  sender.isAudioMuted = () => true;
  const [candidate] = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id]));
  const playback = enrollment.play(f.db, f.audio, candidate.id, sender);
  sender.emit('audio-state-changed', { audible: true });
  now += 5000;
  sender.emit('audio-state-changed', { audible: false });
  assert.equal(enrollment.complete(f.db, f.audio, candidate.id, playback.token, sender).success, false);
});

for (const origin of ['approved', 'mapping', 'confirmed']) {
  test(`R5 mixed ${origin} and user owners refuse shared audio in listing and save`, async t => {
    const f = fixture(t);
    const { noteId } = f.note('mixed-owners', 2);
    const doc = JSON.parse(f.db.getNote(noteId).transcript);
    const bob = f.db.createNamedSpeakerProfile('Bob');
    doc.rows[1].audioSpan = { ...doc.rows[0].audioSpan };
    doc.rows[1].speaker = doc.rows[0].speaker;
    // Alice's attribution is authoritative without the exact user-lock marker.
    delete doc.rows[0].speakerLockSource;
    doc.rows[0].speakerStatus = 'confirmed';
    if (origin === 'mapping') {
      delete doc.rows[0].suggestedProfileId;
      f.db.db.prepare('INSERT OR REPLACE INTO speaker_mappings(note_id,speaker_id,profile_id,display_name) VALUES(?,?,?,?)')
        .run(noteId, doc.rows[0].speaker, f.person.id, 'Alex');
    }
    if (origin === 'confirmed') doc.rows[0].speakerLockSource = 'cluster';
    f.db.db.prepare('UPDATE notes SET transcript=? WHERE id=?').run(JSON.stringify(doc), noteId);
    assert.equal(JSON.parse(f.db.getNote(noteId).transcript).rows[0].speakerLockSource, origin === 'confirmed' ? 'cluster' : undefined);
    const candidate = (await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).find(c => c.rowIds.includes(doc.rows[0].id));
    assert.ok(candidate);
    const { token } = enrollment.play(f.db, f.audio, candidate.id);
    f.completeReview(candidate.id, token);
    // Race after locate and sealing, before the transaction rechecks context.
    const clips = require('../../src/helpers/voiceExemplarAudio');
    const seal = clips.seal;
    t.after(() => { clips.seal = seal; });
    clips.seal = (...args) => {
      const ciphertext = seal(...args);
      const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
      assert.equal(applySpeakerCorrection(f.db, null, { type: 'apply', noteId, id: `mixed-${origin}`,
        scope: 'row', rowIds: [doc.rows[1].id], name: 'Bob', profileId: bob.id }).success, true);
      return ciphertext;
    };
    const result = await enrollment.decide(f.db, f.audio, f.extractor, candidate.id, 'approve', token);
    assert.equal(result.success, false, 'focused save refuses mixed ownership');
    assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, f.person.id])).length, 0, 'Alice listing refuses');
    assert.equal((await readyEnrollment(enrollment.listCandidates, [f.db, f.audio, bob.id])).length, 0, 'Bob listing refuses');
    assert.equal(f.db.db.prepare('SELECT count(*) n FROM voice_exemplar_audio').get().n, 0);
  });
}

test('N3 mapped owner lookups grow linearly across 1000 eligible rows', async t => {
  const f = fixture(t);
  const { noteId } = f.note('owner-scale', 1000, { labelled: false });
  const doc = JSON.parse(f.db.getNote(noteId).transcript);
  for (const row of doc.rows) row.speakerStatus = 'confirmed';
  f.db.db.prepare('UPDATE notes SET transcript=? WHERE id=?').run(JSON.stringify(doc), noteId);
  f.db.db.prepare('INSERT INTO speaker_mappings(note_id,speaker_id,profile_id,display_name) VALUES(?,?,?,?)')
    .run(noteId, 'speaker_0', f.person.id, 'Alex');
  await readyEnrollment(enrollment.candidateReport, [f.db, f.audio, f.person.id]);
  // Count real synchronous mapping statements, including prepare and get.
  const prepare = f.db.db.prepare.bind(f.db.db);
  let prepares = 0, gets = 0;
  f.db.db.prepare = sql => {
    const statement = prepare(sql);
    if (/SELECT profile_id FROM speaker_(run_)?mappings/.test(sql)) {
      prepares++;
      const get = statement.get.bind(statement);
      statement.get = (...args) => { gets++; return get(...args); };
    }
    return statement;
  };
  const report = enrollment.candidateReport(f.db, f.audio, f.person.id);
  assert.equal(report.candidates.length, 1000);
  console.log(JSON.stringify({ ownerRows: 1000, mappingPrepares: prepares, mappingGets: gets }));
  assert.ok(gets <= 1000, `owner lookups should be at most one per row, got ${gets}`);
  assert.ok(prepares <= 2, `mapping statements should be reused, got ${prepares}`);
});
