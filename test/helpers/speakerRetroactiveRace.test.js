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
  let evaluations = 0;
  const realRequire = Module.createRequire(path.resolve('src/helpers/ipcHandlers.js'));
  const localRequire = name => {
    if (name === './speakerEmbeddings') return { cosineSimilarity: (a,b) => a.reduce((s,v,i) => s+v*b[i],0) };
    if (name === './speakerRowEvaluation') return { prepareSpeakerRowEvaluations: async () => {
      if (evaluations++ === 0) { entered(); await blocked; } return new Map();
    } };
    return realRequire(name);
  };
  const source = fs.readFileSync('src/helpers/ipcHandlers.js','utf8');
  const method = source.slice(source.indexOf('  _retroactiveMapping('), source.indexOf('  // Stored profiles in the current embedding version'));
  const Job = Function('require','speakerScope','rosterPolicy','isSpeakerLocked','debugLogger',
    'return class {'+method+'}')(localRequire,speakerScope,rosterPolicy,isSpeakerLocked,{warn:console.error});
  const job = new Job(); job.databaseManager = database;
  const results = [];
  const realUpdate = database.updateNote.bind(database);
  database.updateNote = (...args) => { const result = realUpdate(...args); results.push(result); return result; };
  job._retroactiveMapping(profiles[0], noteId);
  await started;
  assert.equal(realUpdate(noteId, { transcript: doc.writeTranscriptDocument([newer, sibling],0) }).success, true);
  resume();
  for (let i=0; i<10; i++) await new Promise(r => setImmediate(r));
  const rows = doc.readTranscriptDocument(database.getNote(noteId).transcript).rows;
  assert.equal(results[0].error, 'transcript_changed', 'production database rejects stale snapshot');
  assert.equal(rows[0].speakerName, 'Bob');
  assert.equal(rows[1].suggestedName, 'Alice', 'eligible sibling is retried against fresh state');
  assert.equal(results.at(-1).success, true);
});

for (const externalCollisions of [0, 2]) {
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
    const source = fs.readFileSync('src/helpers/ipcHandlers.js', 'utf8');
    const methods = source.slice(source.indexOf('  _retroactiveMapping('), source.indexOf('  _applySpeakerClusterMerges('));
    const Job = Function('require','speakerScope','rosterPolicy','isSpeakerLocked','debugLogger',
      'return class {'+methods+'}')(localRequire,speakerScope,rosterPolicy,isSpeakerLocked,{warn:console.error});
    const job = new Job();
    job.databaseManager = database;
    let unavailableReads = 0;
    job.meetingAudioStore = { status: () => { unavailableReads++; return { state: 'expired' }; } };
    const realUpdate = database.updateNote.bind(database);
    let collisions = 0;
    database.updateNote = (id, update, options) => {
      if (options?.expectedTranscript && collisions < externalCollisions &&
          doc.readTranscriptDocument(update.transcript).rows[0].suggestedProfileId === profiles[0].id) {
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
    assert.deepEqual(saved.slice(0, 3).map(row => row.suggestedName), ['Alice', 'Bob', 'Carol']);
    assert.ok(unavailableReads >= 3, 'real stale-row reevaluation yields and retains unavailable-audio veto');
    assert.equal(saved.at(-1).speakerDecision.acceptedProfileId, null);
    assert.equal(job.retroactiveMappingWork.size, 0, 'completed note work is released');
    assert.equal(collisions, externalCollisions);
  });
}
