const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const createTempDir = require('../lib/tempDir');
const speakerScope = require('../../src/helpers/noteSpeakerScope');
const rosterPolicy = require('../../src/helpers/speakerRosterPolicy');
const doc = require('../../src/helpers/transcriptDocument');
const { isSpeakerLocked } = require('../../src/helpers/speakerAssignmentPolicy');

let testDirectory;

function mappingJob(localRequire, includeAutoLabel = false) {
  const source = fs.readFileSync('src/helpers/ipcHandlers.js', 'utf8');
  const methods = source.slice(source.indexOf('  _retroactiveMapping('), source.indexOf(includeAutoLabel
    ? '  _applySpeakerClusterMerges(' : '  // Stored profiles in the current embedding version'));
  const Job = Function('require','speakerScope','rosterPolicy','isSpeakerLocked','debugLogger',
    (source.match(/const RETROACTIVE_MAPPING_CONCURRENCY = \d+;/)?.[0] || '') +
    'return class {'+methods+'}')(localRequire,speakerScope,rosterPolicy,isSpeakerLocked,{warn:console.error});
  return new Job();
}

test('bulk retroactive mapping bounds retained-audio decoder concurrency across notes', async t => {
  const directory = createTempDir('retroactive-bulk-');
  testDirectory = directory;
  const load = Module._load;
  Module._load = function(name, ...args) {
    if (name === 'electron') return { app: { getPath: () => testDirectory, getAppPath: () => process.cwd(), isReady: () => false } };
    return load.call(this, name, ...args);
  };
  let Database;
  try { Database = require('../../src/helpers/database'); } finally { Module._load = load; }
  const database = new Database();
  t.after(() => { database.db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const profile = { ...database.createNamedSpeakerProfile('Alice'), voice_usable: 1, sample_count: 1,
    embedding: Buffer.from(Float32Array.of(1, 0).buffer) };
  database.getSpeakerProfiles = () => [profile];
  const noteIds = Array.from({ length: 6 }, (_, i) => {
    const noteId = database.saveNote(`bulk ${i}`, '', 'meeting').note.id;
    const scope = rosterPolicy.resolveSpeakerRoster(database.getNote(noteId), null, [profile]);
    const row = { id: `r${i}`, text: 'voice', source: 'system', speaker: 'speaker_0',
      audioSpan: { recordingId: 'retained', trackId: 'system', startSample: 0, endSample: 96000 },
      speakerDecision: { ...speakerScope.decision(scope, { path: 'final', profiles: [profile],
        rejectionReason: 'retroactive_rejected' }), revision: -1 } };
    assert.equal(database.updateNote(noteId, { transcript: doc.writeTranscriptDocument([row], 0) }).success, true);
    database.db.prepare('INSERT INTO note_speaker_embeddings(note_id,speaker_id,embedding,embedding_version) VALUES(?,?,?,3)')
      .run(noteId, 'speaker_0', profile.embedding);
    return noteId;
  });
  const realRequire = Module.createRequire(path.resolve('src/helpers/ipcHandlers.js'));
  const localRequire = name => name === './speakerEmbeddings' ? {
    isAvailable: () => true,
    cosineSimilarity: (a,b) => a.reduce((s,v,i) => s+v*b[i],0),
  } : realRequire(name);
  const job = mappingJob(localRequire);
  job.databaseManager = database;
  const realGetNote = database.getNote.bind(database);
  const readNotes = new Set();
  database.getNote = noteId => { readNotes.add(noteId); return realGetNote(noteId); };
  let active = 0, peak = 0, release;
  const decoded = [];
  const blocked = new Promise(resolve => { release = resolve; });
  job.meetingAudioStore = {
    status: () => ({ state: 'available', recordingId: 'retained' }),
    spanAsync: async noteId => {
      decoded.push(noteId);
      peak = Math.max(peak, ++active);
      try { await blocked; return { state: 'unavailable' }; } finally { active--; }
    },
  };
  job._retroactiveMapping(profile); // production bulk query, not one call per note
  let startedBeforeRelease, readBeforeRelease;
  try {
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
    startedBeforeRelease = decoded.length;
    readBeforeRelease = readNotes.size;
  } finally {
    release();
  }
  for (let i = 0; i < 100 && job.retroactiveMappingWork.size; i++)
    await new Promise(resolve => setImmediate(resolve));
  assert.equal(job.retroactiveMappingWork.size, 0, 'all note work drains');
  assert.deepEqual([...decoded].sort(), [...noteIds].sort(), 'every retained note reaches the decoder');
  assert.ok(peak <= 2, `decoder peak ${peak} exceeds the shared limit of 2`);
  assert.equal(startedBeforeRelease, 2, 'both slots are used, with remaining decodes deferred');
  assert.equal(readBeforeRelease, 2, 'the entire pass is deferred until a slot is free');
  t.diagnostic(`6 notes drained; retained-audio decoder peak: ${peak}`);
});

test('missing notes release slots and yield between dispatched passes', async () => {
  const profiles = [1, 2, 3].map(id => ({ id, display_name: `Voice ${id}`, sample_count: 1,
    embedding: Buffer.from(Float32Array.of(1, 0).buffer) }));
  const warnings = [];
  const realRequire = Module.createRequire(path.resolve('src/helpers/ipcHandlers.js'));
  const job = mappingJob(name => {
    if (name === './speakerEmbeddings') return {};
    if (name === './speakerRowEvaluation') return { prepareSpeakerRowEvaluations: async () => {
      warnings.push('unexpected evaluation'); return new Map();
    } };
    return realRequire(name);
  });
  let passes = 0;
  job.databaseManager = {
    getNotesWithUnmappedSpeakers: () => [1, 2, 3, 4, 5, 6],
    getSpeakerProfiles: () => { passes++; return profiles; },
    getNote: () => null,
  };
  // Reaching evaluation on a missing note is an error, even with a free slot.
  job.meetingAudioStore = { status: () => { warnings.push('unexpected audio read'); } };
  for (const profile of profiles) job._retroactiveMapping(profile);
  await new Promise(resolve => setImmediate(resolve));
  const firstTurnPasses = passes;
  for (let i = 0; i < 100 && job.retroactiveMappingWork.size; i++)
    await new Promise(resolve => setImmediate(resolve));
  assert.equal(firstTurnPasses, 2, 'synchronous skips cannot dispatch another batch in the same turn');
  assert.equal(passes, 18, 'each missing-note profile pass is skipped safely');
  assert.equal(job.retroactiveMappingWork.size, 0);
  assert.equal(job.retroactiveMappingQueue.size, 0);
  assert.equal(job.retroactiveMappingActive, 0);
  assert.deepEqual(warnings, []);
});

test('A2/R6 real database guard preserves newer acceptance and retries sibling proposal', async t => {
  const directory = createTempDir('retroactive-race-');
  testDirectory = directory;
  const load = Module._load;
  Module._load = function(name, ...args) {
    if (name === 'electron') return { app: { getPath: () => testDirectory, getAppPath: () => process.cwd(), isReady: () => false } };
    return load.call(this, name, ...args);
  };
  let Database;
  try { Database = require('../../src/helpers/database'); } finally { Module._load = load; }
  const database = new Database();
  t.after(() => { database.db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const profiles = ['Alice', 'Bob'].map((name, i) => ({ ...database.createNamedSpeakerProfile(name),
    email: `${name.toLowerCase()}@example.com`, voice_usable: 1, sample_count: 1,
    embedding: Buffer.from(Float32Array.of(i === 0 ? 1 : 0, i === 1 ? 1 : 0).buffer) }));
  database.getSpeakerProfiles = () => profiles; // synthetic acoustic library, real persistence/guard
  const noteId = database.saveNote('race', '', 'meeting').note.id;
  const note = database.getNote(noteId);
  const scope = rosterPolicy.resolveSpeakerRoster(note, null, profiles);
  const row = (name, profile) => ({ id: 'r1', text: 'hello', source: 'system', speaker: 'speaker_0', speakerName: name,
    speakerDecision: speakerScope.decision(scope, { path: 'final', profile, profiles }) });
  const old = row('Alice', profiles[0]), newer = row('Bob', profiles[1]);
  const sibling = { id: 'r2', text: 'other', source: 'system', speaker: 'speaker_1' };
  assert.equal(database.updateNote(noteId, { transcript: doc.writeTranscriptDocument([old, sibling], 0) }).success, true);
  database.db.prepare('INSERT INTO note_speaker_embeddings(note_id,speaker_id,embedding,embedding_version) VALUES(?,?,?,3)')
    .run(noteId, 'speaker_1', profiles[0].embedding);
  let resume, entered;
  const blocked = new Promise(r => { resume = r; }), started = new Promise(r => { entered = r; });
  let evaluations = 0, heartbeat = false, retrySawHeartbeat = false;
  const realRequire = Module.createRequire(path.resolve('src/helpers/ipcHandlers.js'));
  const localRequire = name => {
    if (name === './speakerEmbeddings') return { cosineSimilarity: (a,b) => a.reduce((s,v,i) => s+v*b[i],0) };
    if (name === './speakerRowEvaluation') return { prepareSpeakerRowEvaluations: async () => {
      if (evaluations++ === 0) { entered(); await blocked; }
      else retrySawHeartbeat = heartbeat;
      return new Map();
    } };
    return realRequire(name);
  };
  const job = mappingJob(localRequire); job.databaseManager = database;
  const results = [];
  const realUpdate = database.updateNote.bind(database);
  database.updateNote = (...args) => { const result = realUpdate(...args); results.push(result); return result; };
  job._retroactiveMapping(profiles[0], noteId);
  await started;
  assert.equal(realUpdate(noteId, { transcript: doc.writeTranscriptDocument([newer, sibling],0) }).success, true);
  setImmediate(() => { heartbeat = true; });
  resume();
  for (let i=0; i<10; i++) await new Promise(r => setImmediate(r));
  const rows = doc.readTranscriptDocument(database.getNote(noteId).transcript).rows;
  assert.equal(results[0].error, 'transcript_changed', 'production database rejects stale snapshot');
  assert.equal(rows[0].speakerName, 'Bob');
  assert.equal(rows[1].suggestedName, 'Alice', 'eligible sibling is retried against fresh state');
  assert.equal(results.at(-1).success, true);
  assert.equal(retrySawHeartbeat, true, 'a collision retry yields even when evaluation resolves immediately');
});

for (const externalCollisions of [0, 2, 6]) {
  test(`N2 production three-profile fan-out retains all proposals (${externalCollisions} external collisions)`, async t => {
    const directory = createTempDir('retroactive-fanout-');
    testDirectory = directory;
    const load = Module._load;
    Module._load = function(name, ...args) {
      if (name === 'electron') return { app: { getPath: () => testDirectory, getAppPath: () => process.cwd(), isReady: () => false } };
      return load.call(this, name, ...args);
    };
    let Database;
    try { Database = require('../../src/helpers/database'); } finally { Module._load = load; }
    const database = new Database();
    t.after(() => { database.db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
    const profiles = ['Alice', 'Bob', 'Carol'].map((name, i) => ({ ...database.createNamedSpeakerProfile(name),
      voice_usable: 1, sample_count: 1,
      embedding: Buffer.from(Float32Array.from([0, 1, 2], j => +(i === j)).buffer) }));
    database.getSpeakerProfiles = () => profiles;
    const noteId = database.saveNote('fanout', '', 'meeting').note.id;
    const scope = rosterPolicy.resolveSpeakerRoster(database.getNote(noteId), null, profiles);
    const rejected = { id: 'stale', source: 'system', speaker: 'speaker_3', text: 'unavailable original audio',
      audioSpan: { recordingId: 'missing', trackId: 'system', startSample: 0, endSample: 96000 },
      speakerDecision: { ...speakerScope.decision(scope, { path: 'final', profiles, rejectionReason: 'retroactive_rejected' }), revision: -1 } };
    const rows = profiles.map((_, i) => ({ id: `r${i}`, text: `voice ${i}`, source: 'system', speaker: `speaker_${i}` }));
    assert.equal(database.updateNote(noteId, { transcript: doc.writeTranscriptDocument([...rows, rejected], 0) }).success, true);
    for (let i = 0; i < profiles.length; i++)
      database.db.prepare('INSERT INTO note_speaker_embeddings(note_id,speaker_id,embedding,embedding_version) VALUES(?,?,?,3)')
        .run(noteId, `speaker_${i}`, profiles[i].embedding);
    const realRequire = Module.createRequire(path.resolve('src/helpers/ipcHandlers.js'));
    const localRequire = name => name === './speakerEmbeddings' ? {
      isAvailable: () => true,
      cosineSimilarity: (a,b) => a.reduce((s,v,i) => s+v*b[i],0),
    } : realRequire(name);
    const job = mappingJob(localRequire, true);
    job.databaseManager = database;
    let unavailableReads = 0;
    job.meetingAudioStore = { status: () => { unavailableReads++; return { state: 'expired' }; } };
    const realUpdate = database.updateNote.bind(database);
    let collisions = 0;
    database.updateNote = (id, update, options) => {
      if (options?.expectedTranscript && collisions < externalCollisions &&
          doc.readTranscriptDocument(update.transcript).rows[0].suggestedProfileId === profiles[0].id) {
        if (externalCollisions === 6 && collisions === 0) {
          job._retroactiveMapping({ ...profiles[0], display_name: 'Superseded' }, noteId);
          profiles[0] = { ...profiles[0], display_name: 'Alice updated' };
          job._retroactiveMapping(profiles[0], noteId);
        }
        const fresh = doc.readTranscriptDocument(database.getNote(id).transcript);
        fresh.rows.at(-1).text += ' changed';
        assert.equal(realUpdate(id, { transcript: doc.writeTranscriptDocument(fresh.rows, 0) }).success, true);
        collisions++;
      }
      return realUpdate(id, update, options);
    };
    job._tryAutoLabelOneOnOne(noteId);
    for (let i = 0; i < 60; i++) await new Promise(r => setImmediate(r));
    const saved = doc.readTranscriptDocument(database.getNote(noteId).transcript).rows;
    assert.deepEqual(saved.slice(0, 3).map(row => row.suggestedName),
      [externalCollisions === 6 ? 'Alice updated' : 'Alice', 'Bob', 'Carol']);
    assert.ok(unavailableReads >= 3, 'real stale-row reevaluation yields and retains unavailable-audio veto');
    assert.equal(saved.at(-1).speakerDecision.acceptedProfileId, null);
    assert.equal(job.retroactiveMappingWork.size, 0, 'completed note work is released');
    assert.equal(collisions, externalCollisions);
    if (externalCollisions === 6)
      assert.equal(unavailableReads, 9, 'same-ID updates coalesce and retries preserve the newer profile');
  });
}
