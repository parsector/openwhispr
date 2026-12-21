const createTempDir = require("../lib/tempDir");
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
let dir;
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'electron') return { app: { getPath: () => dir, getAppPath: () => process.cwd(), isReady: () => false } };
  return originalLoad.call(this, request, parent, isMain);
};
process.env.NODE_ENV = 'test';
const DatabaseManager = require('../../src/helpers/database.js');
const { skipOrFail } = require('./harness/db.js');
const { listPeople, backfillPeopleIdentities, listPeopleActions, listReviewRows, previewPersonAction, applyPersonAction, undoPersonAction, previewClearVoiceData, clearVoiceData, undoClearVoiceData } = require('../../src/helpers/peopleActions');
const { readTranscriptDocument } = require('../../src/helpers/transcriptDocument');
const { readSpeakerActionLog } = require('../../src/helpers/speakerActionLog');
function fixture(t) {
  dir = createTempDir(path.join(os.tmpdir(), 'openwhispr-people-'));
  let db;
  try { db = new DatabaseManager(); } catch (error) { skipOrFail(t, error); return null; }
  t.after(() => { db.db.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  // Seed the exact legacy bytes used in the erasure and undo assertions.
  const person = (name, byte) => {
    const { lastInsertRowid } = db.db.prepare("INSERT INTO speaker_profiles (display_name, embedding, embedding_version) VALUES (?, ?, ?)").run(name, Buffer.alloc(2048, byte), require("../../src/constants/speakerDetection.json").EMBEDDING_VERSION);
    return db.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(lastInsertRowid);
  };
  const note = (title, rows, mappings) => {
    const saved = db.saveNote(title, '', 'meeting');
    const id = (saved.note || saved).id;
    db.updateNote(id, { transcript: JSON.stringify({ version: 2, unknownNumberHighWater: 2, rows }) });
    for (const [speaker, profile] of mappings) db.db.prepare('INSERT INTO speaker_mappings (note_id, speaker_id, profile_id, display_name) VALUES (?, ?, ?, ?)').run(id, speaker, profile.id, profile.display_name);
    return id;
  };
  const rows = (id) => readTranscriptDocument(db.getNote(id).transcript).rows;
  return { db, person, note, rows };
}
test('permanent note deletion retires its correction and a trashed note says so', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const older = applyPersonAction(f.db, { type: 'reset', profileId: alex.id });
  const note = f.note('correction', [{ id: 'a', speaker: 'speaker_0' }], []);
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'apply', noteId: note, id: 'correction-delete', scope: 'row', rowIds: ['a'], name: 'Someone' }).success, true);
  assert.equal(f.db.deleteNote(note).success, true);
  assert.equal(listPeopleActions(f.db).find(a => a.id === 'correction-delete').noteInTrash, 1);
  assert.equal(f.db.hardDeleteNote(note).success, true);
  assert.equal(listPeopleActions(f.db).some(a => a.id === 'correction-delete'), false);
  assert.equal(undoPersonAction(f.db, older.id).success, true);
});
test('a local note with mapping history stays in trash until its mapping is undone', t => {
  const f = fixture(t); if (!f) return;
  const note = f.note('mapped', [{ id: 'a', speaker: 'speaker_0' }], []);
  assert.equal(f.db.setSpeakerMapping(note, 'speaker_0', null, 'Alex').success, true);
  const action = listPeopleActions(f.db)[0];
  assert.equal(f.db.deleteNote(note).success, true);
  assert.equal(listPeopleActions(f.db).find(a => a.id === action.id).noteInTrash, 1);
  assert.equal(f.db.undoSpeakerMapping(note).success, true);
  assert.equal(f.db.getNote(note).deleted_at, null);
  assert.equal(f.db.getSpeakerMappings(note).length, 0);
});
test('local folder deletion retires note corrections and exposes older undo', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const older = applyPersonAction(f.db, { type: 'reset', profileId: alex.id });
  const folder = f.db.createFolder('Disposable').folder;
  const note = f.note('inside', [{ id: 'a', speaker: 'speaker_0' }], []);
  f.db.db.prepare('UPDATE notes SET folder_id = ? WHERE id = ?').run(folder.id, note);
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'apply', noteId: note, id: 'folder-correction', scope: 'row', rowIds: ['a'], name: 'Someone' }).success, true);
  assert.equal(f.db.deleteFolder(folder.id).success, true);
  assert.equal(listPeopleActions(f.db).some(a => a.id === 'folder-correction'), false);
  assert.equal(undoPersonAction(f.db, older.id).success, true);
});
test('deleting one note retires a multi-note global rename without stranding older undo', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1), bob = f.person('Bob', 2);
  const older = applyPersonAction(f.db, { type: 'reset', profileId: alex.id });
  const doomed = f.note('doomed', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Bob' }], [['speaker_0', bob]]);
  const survivor = f.note('survivor', [{ id: 'b', speaker: 'speaker_1', speakerName: 'Bob' }], [['speaker_1', bob]]);
  const rename = applyPersonAction(f.db, { type: 'rename', profileId: bob.id, name: 'Robert' });
  assert.equal(rename.success, true);
  assert.equal(f.db.hardDeleteNote(doomed).success, true);
  assert.equal(listPeopleActions(f.db).find(a => a.id === rename.id).unavailableReason, 'action_missing');
  assert.equal(readSpeakerActionLog(f.db.getNote(survivor)).actions.at(-1).unavailableReason, 'action_missing');
  assert.equal(undoPersonAction(f.db, older.id).success, true);
});
test('undoing a correction in trash restores the note before changing its transcript', t => {
  const f = fixture(t); if (!f) return;
  const note = f.note('trashed', [{ id: 'a', speaker: 'speaker_0' }], []);
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'apply', noteId: note, id: 'correction-trash', scope: 'row', rowIds: ['a'], name: 'Alex' }).success, true);
  assert.equal(f.db.deleteNote(note).success, true);
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'undo', noteId: note, id: 'correction-trash' }).success, true);
  assert.equal(f.db.getNote(note).deleted_at, null);
  assert.equal(f.rows(note)[0].speakerName, undefined);
});
test('unavailable note markers cannot strand an older person action', t => {
  const f = fixture(t); if (!f) return;
  const bob = f.person('Bob', 1), alex = f.person('Alex', 2);
  const note = f.note('Bob', [{ id: 'b', speaker: 'speaker_0', speakerName: 'Bob' }], [['speaker_0', bob]]);
  const rename = applyPersonAction(f.db, { type: 'rename', profileId: bob.id, name: 'Robert' });
  assert.equal(rename.success, true);
  assert.equal(clearVoiceData(f.db, previewClearVoiceData(f.db)).success, true);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: alex.id }).success, true);
  assert.equal(listPeopleActions(f.db).find(a => a.id === rename.id).unavailableReason, null);
  assert.equal(undoPersonAction(f.db, rename.id).success, true);
  assert.equal(f.rows(note)[0].speakerName, 'Bob');
});
test('deletion removes unmapped name-only biometric bytes from clear snapshots', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const note = f.note('name only', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alex' }], []);
  f.db.db.prepare('INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, ?, ?)').run(note, 'speaker_0', Buffer.alloc(2048, 3));
  const clear = clearVoiceData(f.db, previewClearVoiceData(f.db));
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: alex.id }).success, true);
  const saved = JSON.parse(f.db.db.prepare('SELECT snapshot FROM speaker_voice_clear_actions WHERE id = ?').get(clear.id).snapshot);
  assert.equal(saved.noteEmbeddings.some(row => row.note_id === note && row.speaker_id === 'speaker_0'), false);
  assert.equal(saved.profiles.some(row => row.id === alex.id), false);
  assert.equal(JSON.stringify(saved).includes(Buffer.alloc(2048, 3).toString('base64')), false);
  assert.equal(JSON.stringify(saved).includes(Buffer.alloc(2048, 1).toString('base64')), false);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM note_speaker_embeddings').get().n, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM speaker_profiles WHERE id = ?').get(alex.id).n, 0);
});
test('deleted identity names are purged from persisted history across restart', t => {
  const f = fixture(t); if (!f) return;
  const secret = 'Private Person Name';
  const person = f.person(secret, 1);
  assert.equal(applyPersonAction(f.db, { type: 'rename', profileId: person.id, name: 'Private New Name' }).success, true);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: person.id }).success, true);
  const reopened = new DatabaseManager();
  t.after(() => reopened.db.close());
  const actions = listPeopleActions(reopened);
  assert.equal(actions[0].kind, 'delete');
  assert.equal(actions[0].label, 'deleted_person');
  assert.equal(JSON.stringify(actions).includes(secret), false);
  assert.equal(JSON.stringify(actions).includes('Private New Name'), false);
  assert.equal(JSON.stringify(reopened.db.prepare('SELECT * FROM speaker_global_actions').all()).includes(secret), false);
  reopened.db.prepare("UPDATE speaker_global_actions SET label = ? WHERE kind = 'delete'").run(secret);
  assert.equal(JSON.stringify(listPeopleActions(reopened)).includes(secret), false);
});
test('history compacts 200 renames and displays the newest undoable action', t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Alex', 1), deleted = f.person('Deleted', 2);
  const older = applyPersonAction(f.db, { type: 'rename', profileId: person.id, name: 'Alec' });
  let newest;
  for (let i = 0; i < 200; i++) newest = applyPersonAction(f.db, { type: 'rename', profileId: deleted.id, name: `Deleted ${i}` });
  assert.equal(listPeopleActions(f.db).find(a => !a.unavailableReason).id, newest.id);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: deleted.id }).success, true);
  const actions = listPeopleActions(f.db);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM speaker_global_actions').get().n <= 100, true);
  assert.equal(actions.find(a => !a.unavailableReason).id, older.id);
  assert.equal(undoPersonAction(f.db, older.id).success, true);
});
test('people list counts notes and segments and flags near duplicates and used once', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alexandra', 1), typo = f.person('Alexndra', 2);
  f.note('one', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alexandra' }, { id: 'b', speaker: 'speaker_0', speakerName: 'Alexandra' }], [['speaker_0', alex]]);
  f.note('two', [{ id: 'c', speaker: 'speaker_1', speakerName: 'Alexndra' }], [['speaker_1', typo]]);
  const people = listPeople(f.db);
  assert.equal(people.find(p => p.id === alex.id).segmentCount, 2);
  assert.equal(people.find(p => p.id === typo.id).noteCount, 1);
  assert.equal(people.find(p => p.id === typo.id).usedOnce, true);
  assert.ok(people.find(p => p.id === typo.id).duplicates.some(d => d.id === alex.id));
  assert.equal(people.find(p => p.id === alex.id).legacyVoice, true);
});
test('calendar and manual attendees become identity-only people, deduped against a speaker email', t => {
  const f = fixture(t); if (!f) return;
  const known = f.db.createNamedSpeakerProfile('Alex Rivera', 'alex@example.test');
  const id = f.note('Planning', [], []);
  f.db.updateNote(id, { participants: JSON.stringify([
    { email: 'ALEX@example.test', displayName: 'Alex Rivera', addedByEvent: 'event-1' },
    { email: 'maya@example.test', displayName: 'Maya Chen', addedByEvent: 'event-1' },
    { email: 'sam@example.test', displayName: 'Sam Lee' },
    { email: 'room@example.test', displayName: 'Meeting room', resource: true },
  ]) });
  const people = listPeople(f.db);
  assert.equal(people.length, 3);
  assert.equal(people.find(p => p.id === known.id).noteCount, 1);
  for (const email of ['maya@example.test', 'sam@example.test']) {
    const person = people.find(p => p.email === email);
    assert.ok(person, email);
    assert.equal(person.noteCount, 1);
    assert.equal(person.meetingCount, 1);
    assert.equal(person.hasVoice, false);
    assert.equal(person.segmentCount, 0);
    assert.ok(person.lastSeen);
  }
  assert.equal(f.rows(id).length, 0);
});
test('upgrade backfills three meeting notes once and People finds picker contacts by name and email', t => {
  const f = fixture(t); if (!f) return;
  for (const [title, attendees] of [
    ['One', [{ email: 'kostas@example.test', displayName: 'Kostas Rapantzikos' }, { email: 'as@workable.com', displayName: null }]],
    ['Two', [{ email: 'KOSTAS@example.test', displayName: 'Kostas Rapantzikos' }, { email: 'nikos@example.test', displayName: 'Níkos Pappas' }]],
    ['Three', [{ email: 'zach@example.test', displayName: 'Kostas Zacharakis' }, { email: 'contact@workable.com', displayName: 'Different note name' }]],
  ]) {
    const id = f.note(title, [], []);
    f.db.db.prepare('UPDATE notes SET participants = ? WHERE id = ?').run(JSON.stringify(attendees), id);
  }
  f.db.upsertContacts([
    { email: 'kostas@example.test', displayName: 'Kostas Rapantzikos' },
    { email: 'as@workable.com', displayName: null },
    { email: 'nikos@example.test', displayName: 'Níkos Pappas' },
    { email: 'zach@example.test', displayName: 'Kostas Zacharakis' },
    { email: 'contact@workable.com', displayName: 'Asa Contact' },
  ]);
  f.db.db.prepare('DELETE FROM person_identity_backfill WHERE version = 1').run();
  const transcriptsBefore = f.db.db.prepare('SELECT id, transcript FROM notes ORDER BY id').all();
  const upgraded = new DatabaseManager();
  t.after(() => upgraded.db.close());
  assert.equal(upgraded.peopleBackfillCount, 5);
  assert.equal(backfillPeopleIdentities(upgraded).created, 0);
  const people = listPeople(upgraded);
  assert.equal(people.length, 5);
  assert.equal(people.find(p => p.email === 'kostas@example.test').meetingCount, 2);
  assert.equal(people.find(p => p.email === 'contact@workable.com').meetingCount, 1);
  assert.deepEqual(upgraded.db.prepare('SELECT id, transcript FROM notes ORDER BY id').all(), transcriptsBefore);
  const matched = people.filter(p => `${p.displayName} ${p.email || ''}`.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().includes('as'));
  const picker = upgraded.searchContacts('as');
  assert.deepEqual(new Set(matched.map(p => p.email)), new Set(picker.map(p => p.email)));
  assert.ok(upgraded.searchContacts('nikos').some(p => p.email === 'nikos@example.test'));
  assert.ok(people.filter(p => require('../../src/utils/personSearch').matchesPerson(p, 'nikos'))
    .some(p => p.email === 'nikos@example.test'));
  assert.ok(people.every(p => !p.hasVoice && p.segmentCount === 0));
  const attendee = people.find(p => p.email === 'kostas@example.test');
  upgraded.db.prepare('UPDATE speaker_profiles SET embedding = ?, sample_count = 1 WHERE id = ?').run(Buffer.alloc(2048, 1), attendee.id);
  assert.equal(listPeople(upgraded).find(p => p.id === attendee.id).hasVoice, false);
});
test('one attendee across two meetings is one person with two meetings', t => {
  const f = fixture(t); if (!f) return;
  for (const title of ['One', 'Two']) {
    const id = f.note(title, [], []);
    f.db.updateNote(id, { participants: JSON.stringify([{ email: 'maya@example.test', displayName: 'Maya Chen' }]) });
  }
  const people = listPeople(f.db);
  assert.equal(people.length, 1);
  assert.equal(people[0].meetingCount, 2);
  assert.equal(people[0].noteCount, 2);
});
test('picker-only contacts keep merge undo and explicit deletion across restart', t => {
  const f = fixture(t); if (!f) return;
  f.db.upsertContacts([
    { email: 'asa@example.test', displayName: 'Asa' },
    { email: 'sam@example.test', displayName: 'Sam' },
  ]);
  const people = listPeople(f.db);
  const asa = people.find(p => p.email === 'asa@example.test');
  const sam = people.find(p => p.email === 'sam@example.test');
  const merged = applyPersonAction(f.db, { type: 'merge', profileId: asa.id, survivorId: sam.id });
  assert.equal(merged.success, true);
  assert.equal(listPeople(f.db).length, 1);
  assert.equal(undoPersonAction(f.db, merged.id).success, true);
  assert.equal(listPeople(f.db).length, 2);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: asa.id }).success, true);
  const reopened = new DatabaseManager();
  t.after(() => reopened.db.close());
  assert.equal(listPeople(reopened).some(p => p.email === 'asa@example.test'), false);
  assert.equal(reopened.searchContacts('asa').length, 1);
});
test('People searches every linked picker name and email when contacts share an identity', t => {
  const f = fixture(t); if (!f) return;
  f.db.upsertContacts([
    { email: 'primary@example.test', displayName: 'Zoë Ashton' },
    { email: 'alias@workable.com', displayName: 'Zoë Ashton' },
  ]);
  const original = listPeople(f.db);
  assert.equal(original.length, 1);
  assert.equal(applyPersonAction(f.db, { type: 'rename', profileId: original[0].id, name: 'Z. Ashton' }).success, true);
  const noteId = f.note('New meeting', [], []);
  f.db.updateNote(noteId, { participants: JSON.stringify([{ email: 'alias@workable.com', displayName: 'Zoe A.' }]) });
  const people = listPeople(f.db);
  assert.equal(people.length, 1);
  assert.equal(people[0].meetingCount, 1);
  const { matchesPerson } = require('../../src/utils/personSearch');
  for (const query of ['as', 'alias@', 'zoe']) {
    assert.equal(f.db.searchContacts(query).length > 0, true);
    assert.equal(people.some(p => matchesPerson(p, query)), true);
  }
});
test('naming a speaker reuses an attendee identity and never names other rows', t => {
  const f = fixture(t); if (!f) return;
  const note = f.note('One', [
    { id: 'a', text: 'hello', source: 'system', speaker: 'speaker_0', diarizationRunId: 'run1' },
    { id: 'b', text: 'other', source: 'system', speaker: 'speaker_1', diarizationRunId: 'run1' },
  ], []);
  f.db.updateNote(note, { participants: JSON.stringify([{ email: 'maya@example.test', displayName: 'Maya Chen' }]) });
  const person = listPeople(f.db)[0];
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  const result = applySpeakerCorrection(f.db, null, { type: 'apply', noteId: note, id: 'name-maya', scope: 'row', rowIds: ['a'], name: 'Maya Chen', email: 'MAYA@example.test' });
  assert.equal(result.success, true);
  assert.equal(listPeople(f.db).length, 1);
  assert.equal(f.rows(note)[0].suggestedProfileId, person.id);
  assert.equal(f.rows(note)[1].speakerName, undefined);
});
test('a correction rejects a deleted profile id inside its transaction', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const id = f.note('one', [{ id: 'a', speaker: 'speaker_0' }], []);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: alex.id }).success, true);
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  const result = applySpeakerCorrection(f.db, null, { type: 'apply', noteId: id, id: 'stale', scope: 'row', rowIds: ['a'], name: 'Alex', profileId: alex.id });
  assert.equal(result.error, 'person_missing');
  assert.equal(f.rows(id)[0].speakerName, undefined);
});
test('deleting an attendee identity hides old attendance until a new meeting registers them', t => {
  const f = fixture(t); if (!f) return;
  const first = f.note('One', [], []);
  f.db.updateNote(first, { participants: JSON.stringify([{ email: 'maya@example.test', displayName: 'Maya Chen' }]) });
  const person = listPeople(f.db)[0];
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: person.id }).success, true);
  assert.equal(listPeople(f.db).length, 0);
  const second = f.note('Two', [], []);
  f.db.updateNote(second, { participants: JSON.stringify([{ email: 'maya@example.test', displayName: 'Maya Chen' }]) });
  const revived = listPeople(f.db);
  assert.equal(revived.length, 1);
  assert.notEqual(revived[0].id, person.id);
  assert.equal(revived[0].meetingCount, 1);
});
test('an attendee-only person can be renamed and merged with undo', t => {
  const f = fixture(t); if (!f) return;
  const id = f.note('One', [], []);
  f.db.updateNote(id, { participants: JSON.stringify([
    { email: 'maya@example.test', displayName: 'Maya Chen' },
    { email: 'sam@example.test', displayName: 'Sam Lee' },
  ]) });
  const people = listPeople(f.db);
  const maya = people.find(p => p.email === 'maya@example.test');
  const sam = people.find(p => p.email === 'sam@example.test');
  const rename = { type: 'rename', profileId: maya.id, name: 'Maya C.' };
  assert.equal(previewPersonAction(f.db, rename).success, true);
  const renamed = applyPersonAction(f.db, rename);
  assert.equal(renamed.success, true);
  assert.equal(listPeople(f.db).find(p => p.id === maya.id).displayName, 'Maya C.');
  assert.equal(undoPersonAction(f.db, renamed.id).success, true);
  assert.equal(listPeople(f.db).find(p => p.id === maya.id).displayName, 'Maya Chen');
  const merge = { type: 'merge', profileId: maya.id, survivorId: sam.id };
  assert.equal(previewPersonAction(f.db, merge).success, true);
  const merged = applyPersonAction(f.db, merge);
  assert.equal(merged.success, true);
  assert.equal(listPeople(f.db).length, 1);
  assert.equal(undoPersonAction(f.db, merged.id).success, true);
  assert.equal(listPeople(f.db).length, 2);
});
test('rename changes labels across notes, keeps locks, and undo restores labels', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alec', 1);
  const first = f.note('one', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alec', speakerLocked: true, speakerLockSource: 'user' }], [['speaker_0', alex]]);
  const second = f.note('two', [{ id: 'b', speaker: 'speaker_1', speakerName: 'Alec' }], [['speaker_1', alex]]);
  const request = { type: 'rename', profileId: alex.id, name: 'Alex' };
  assert.deepEqual([previewPersonAction(f.db, request).noteCount, previewPersonAction(f.db, request).segmentCount], [2, 2]);
  const result = applyPersonAction(f.db, request);
  assert.equal(result.success, true);
  assert.equal(f.rows(first)[0].speakerName, 'Alex');
  assert.equal(f.rows(first)[0].speakerLocked, true);
  assert.equal(f.rows(second)[0].speakerName, 'Alex');
  assert.equal(undoPersonAction(f.db, result.id).success, true);
  assert.equal(f.rows(first)[0].speakerName, 'Alec');
  assert.equal(f.rows(second)[0].speakerName, 'Alec');
});
test('merge preserves survivor embedding, rewrites pinned rows, and restores loser on undo', t => {
  const f = fixture(t); if (!f) return;
  const loser = f.person('Alexndra', 2), winner = f.person('Alexandra', 1);
  const note = f.note('one', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alexndra', speakerLocked: true, speakerLockSource: 'user' }, { id: 'b', speaker: 'speaker_0', speakerName: 'Alexndra' }], [['speaker_0', loser]]);
  f.db.updateNote(note, { participants: JSON.stringify([{ email: 'alexndra@example.test', displayName: 'Alexndra' }]) });
  listPeople(f.db);
  const request = { type: 'merge', profileId: loser.id, survivorId: winner.id };
  assert.deepEqual([previewPersonAction(f.db, request).noteCount, previewPersonAction(f.db, request).segmentCount, previewPersonAction(f.db, request).pinnedCount], [1, 2, 1]);
  const original = Buffer.from(f.db.db.prepare('SELECT embedding FROM speaker_profiles WHERE id = ?').get(winner.id).embedding);
  const result = applyPersonAction(f.db, request);
  assert.equal(result.success, true);
  assert.deepEqual(f.db.db.prepare('SELECT embedding FROM speaker_profiles WHERE id = ?').get(winner.id).embedding, original);
  assert.equal(f.db.db.prepare('SELECT id FROM speaker_profiles WHERE id = ?').get(loser.id), undefined);
  assert.equal(listPeople(f.db).find(p => p.id === winner.id).meetingCount, 1);
  assert.equal(f.rows(note)[0].speakerName, 'Alexandra');
  assert.equal(f.db.db.prepare('SELECT profile_id FROM speaker_mappings WHERE note_id = ?').get(note).profile_id, winner.id);
  assert.equal(undoPersonAction(f.db, result.id).success, true);
  assert.equal(f.rows(note)[0].speakerName, 'Alexndra');
  assert.ok(f.db.db.prepare('SELECT id FROM speaker_profiles WHERE id = ?').get(loser.id));
  assert.equal(listPeople(f.db).find(p => p.id === loser.id).meetingCount, 1);
});
test('a user locked Unknown stays Unknown when its old cluster is merged or deleted', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1), sam = f.person('Sam', 2);
  const id = f.note('one', [
    { id: 'unknown', speaker: 'speaker_0', speakerName: undefined, speakerIsPlaceholder: true, speakerLocked: true, speakerLockSource: 'user' },
    { id: 'known', speaker: 'speaker_0', speakerName: 'Alex' },
  ], [['speaker_0', alex]]);
  const request = { type: 'merge', profileId: alex.id, survivorId: sam.id };
  assert.deepEqual([previewPersonAction(f.db, request).segmentCount, previewPersonAction(f.db, request).pinnedCount], [1, 0]);
  assert.equal(applyPersonAction(f.db, request).success, true);
  assert.equal(f.rows(id)[0].speakerName, undefined);
  assert.equal(f.rows(id)[0].speakerLocked, true);
});
test('merge counts only owned rows across runs, duplicate names, and soft-deleted notes', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1), sam = f.person('Sam', 2);
  f.db.createNamedSpeakerProfile('Alex');
  const first = f.note('first', [
    { id: 'owned', speaker: 'speaker_0', diarizationRunId: 'one', speakerName: 'Alex', speakerLocked: true, speakerLockSource: 'user', suggestedProfileId: alex.id },
    { id: 'unknown', speaker: 'speaker_0', diarizationRunId: 'one', speakerIsPlaceholder: true, speakerLocked: true, speakerLockSource: 'user' },
    { id: 'other-run', speaker: 'speaker_0', diarizationRunId: 'two', speakerName: 'Sam' },
    { id: 'name-only', speaker: 'speaker_9', speakerName: 'Alex' },
  ], [['speaker_0', alex]]);
  f.db.db.prepare('INSERT INTO speaker_run_mappings (note_id, run_id, cluster_id, profile_id, display_name) VALUES (?, ?, ?, ?, ?)')
    .run(first, 'two', 'speaker_0', sam.id, 'Sam');
  const second = f.note('deleted', [{ id: 'deleted-owned', speaker: 'speaker_1', speakerName: 'Alex' }], [['speaker_1', alex]]);
  f.db.db.prepare('UPDATE notes SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?').run(second);
  const request = { type: 'merge', profileId: alex.id, survivorId: sam.id };
  const preview = previewPersonAction(f.db, request);
  assert.deepEqual([preview.noteCount, preview.segmentCount, preview.pinnedCount], [2, 2, 1]);
  assert.equal(applyPersonAction(f.db, { ...request, expected: preview }).success, true);
  assert.deepEqual(f.rows(first).map(r => r.speakerName), ['Sam', undefined, 'Sam', 'Alex']);
  assert.equal(f.rows(first)[1].speakerLocked, true);
  assert.equal(f.rows(second)[0].speakerName, 'Sam');
});
test('deletion clears suggestion-only notes and counts them', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const id = f.note('suggestion', [{ id: 'a', speaker: 'speaker_0', suggestedName: 'Alex', suggestedProfileId: alex.id }], []);
  const preview = previewPersonAction(f.db, { type: 'delete', profileId: alex.id });
  assert.equal(preview.noteCount, 1);
  const result = applyPersonAction(f.db, { type: 'delete', profileId: alex.id, expected: preview });
  assert.equal(result.success, true);
  assert.deepEqual(result.noteIds, [id]);
  assert.equal(f.rows(id)[0].suggestedProfileId, undefined);
  assert.equal(f.rows(id)[0].suggestedName, undefined);
});
test('deleting a person invalidates name-only correction and legacy restores', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const id = f.note('history', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Sam',
    corrections: [{ id: 'old', rowId: 'a', snapshots: { a: { previous: { speakerName: 'Alex' }, next: { speakerName: 'Sam' } } } }] }], []);
  const log = { version: 1, nextSequence: 2, actions: [{ kind: 'correction', id: 'old', sequence: 1,
    event: { id: 'old', snapshots: { a: { previous: { speakerName: 'Alex' }, next: { speakerName: 'Sam' } } } } }] };
  f.db.db.prepare('UPDATE notes SET speaker_action_log = ?, speaker_label_undo = ? WHERE id = ?')
    .run(JSON.stringify(log), JSON.stringify({ before: JSON.stringify([{ id: 'a', speakerName: 'Alex' }]), after: JSON.stringify([{ id: 'a', speakerName: 'Sam' }]) }), id);
  const preview = previewPersonAction(f.db, { type: 'delete', profileId: alex.id });
  assert.equal(preview.historyCount >= 1, true);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: alex.id, expected: preview }).success, true);
  assert.equal(JSON.stringify(readSpeakerActionLog(f.db.getNote(id))).includes('Alex'), false);
  assert.equal(f.db.getNote(id).speaker_label_undo, null);
});
test('deleting a person removes every row record for a name-only multi-row correction', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const event = { id: 'multi', snapshots: {
    a: { previous: { speakerName: 'Alex' }, next: { speakerName: 'Sam' } },
    b: { previous: { speakerName: 'Alex' }, next: { speakerName: 'Sam' } },
  } };
  const id = f.note('history', [
    { id: 'a', speakerName: 'Sam', corrections: [event] },
    { id: 'b', speakerName: 'Sam', corrections: [{ id: 'multi', rowId: 'b' }] },
  ], []);
  f.db.db.prepare('UPDATE notes SET speaker_action_log = ? WHERE id = ?')
    .run(JSON.stringify({ version: 1, nextSequence: 2, actions: [{ kind: 'correction', id: 'multi', sequence: 1, event }] }), id);
  const preview = previewPersonAction(f.db, { type: 'delete', profileId: alex.id });
  assert.deepEqual([preview.noteCount, preview.historyCount], [1, 1]);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: alex.id, expected: preview }).success, true);
  assert.deepEqual(f.rows(id).map(r => r.corrections), [undefined, undefined]);
  assert.equal(readSpeakerActionLog(f.db.getNote(id)).actions.length, 0);
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'undo', noteId: id, id: 'multi' }).success, false);
});
test('clear voice deletes biometrics irreversibly and undo restores mappings only', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const id = f.note('voice', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alex' }], [['speaker_0', alex]]);
  f.db.db.prepare('INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, ?, ?)').run(id, 'speaker_0', Buffer.alloc(2048, 5));
  const preview = previewClearVoiceData(f.db);
  assert.equal(preview.noteEmbeddingCount, 1);
  const clear = clearVoiceData(f.db, preview);
  assert.equal(clear.success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM note_speaker_embeddings').get().n, 0);
  assert.equal(undoClearVoiceData(f.db, clear.id).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM note_speaker_embeddings').get().n, 0);
  assert.equal(f.db.db.prepare('SELECT length(embedding) AS n FROM speaker_profiles WHERE id = ?').get(alex.id).n, 0);
  assert.equal(f.db.db.prepare('SELECT profile_id FROM speaker_mappings WHERE note_id = ?').get(id).profile_id, alex.id);
  assert.equal(f.rows(id)[0].speakerName, 'Alex');
});
test('reset and delete erase owned note embeddings, including soft-deleted notes', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1), sam = f.person('Sam', 2);
  const first = f.note('first', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alex' }], [['speaker_0', alex]]);
  const second = f.note('second', [{ id: 'b', speaker: 'speaker_1', speakerName: 'Alex' }], [['speaker_1', alex]]);
  const other = f.note('other', [{ id: 'c', speaker: 'speaker_2', speakerName: 'Sam' }], [['speaker_2', sam]]);
  for (const [noteId, speaker] of [[first, 'speaker_0'], [second, 'speaker_1'], [other, 'speaker_2']])
    f.db.db.prepare('INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, ?, ?)')
      .run(noteId, speaker, Buffer.alloc(2048, noteId));
  f.db.db.prepare("UPDATE notes SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?").run(second);
  const preview = previewPersonAction(f.db, { type: 'reset', profileId: alex.id });
  assert.equal(preview.noteEmbeddingCount, 2);
  const reset = applyPersonAction(f.db, { type: 'reset', profileId: alex.id, expected: preview });
  assert.equal(reset.success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM note_speaker_embeddings').get().n, 1);
  assert.equal(undoPersonAction(f.db, reset.id).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM note_speaker_embeddings').get().n, 1);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: alex.id }).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM note_speaker_embeddings').get().n, 1);
});
test('reset owns name-only note voice evidence when the name is unique', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const id = f.note('name-only', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alex' }], []);
  f.db.db.prepare('INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, ?, ?)')
    .run(id, 'speaker_0', Buffer.alloc(2048, 3));
  const preview = previewPersonAction(f.db, { type: 'reset', profileId: alex.id });
  assert.equal(preview.noteEmbeddingCount, 1);
  const reset = applyPersonAction(f.db, { type: 'reset', profileId: alex.id, expected: preview });
  assert.equal(reset.success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM note_speaker_embeddings').get().n, 0);
  assert.equal(undoPersonAction(f.db, reset.id).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM note_speaker_embeddings').get().n, 0);
});
test('persistent action history stays ordered across another database manager and cancelled previews', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const preview = previewPersonAction(f.db, { type: 'rename', profileId: alex.id, name: 'Alec' });
  assert.equal(preview.success, true);
  assert.deepEqual(listPeopleActions(f.db), []);
  const first = applyPersonAction(f.db, { type: 'rename', profileId: alex.id, name: 'Alec' });
  const second = applyPersonAction(f.db, { type: 'reset', profileId: alex.id });
  assert.equal(second.success, true);
  const reopened = new DatabaseManager();
  t.after(() => reopened.db.close());
  assert.deepEqual(listPeopleActions(reopened).slice(0, 2).map(a => a.id), [second.id, first.id]);
  assert.equal(undoPersonAction(reopened, first.id).error, 'later_change');
  assert.equal(undoPersonAction(reopened, second.id).success, true);
  assert.equal(undoPersonAction(reopened, first.id).success, true);
});
test('global history distinguishes identical note-scoped adoption ids', t => {
  const f = fixture(t); if (!f) return;
  const history = require('../../src/helpers/speakerGlobalHistory');
  const first = f.note('first', [], []), second = f.note('second', [], []);
  history.add(f.db.db, { id: 'adoption-1', kind: 'adoption', noteId: first, label: 'first' });
  history.add(f.db.db, { id: 'adoption-1', kind: 'adoption', noteId: second, label: 'second' });
  assert.equal(history.canUndo(f.db.db, 'adoption-1', first), false);
  assert.equal(history.canUndo(f.db.db, 'adoption-1', second), true);
  history.remove(f.db.db, 'adoption-1', second);
  assert.deepEqual(listPeopleActions(f.db).map(action => action.noteId), [first]);
});
test('a reset with no notes cannot undo after a later clear', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const reset = applyPersonAction(f.db, { type: 'reset', profileId: alex.id });
  assert.equal(reset.success, true);
  assert.equal(clearVoiceData(f.db, previewClearVoiceData(f.db)).success, true);
  assert.equal(undoPersonAction(f.db, reset.id).error, 'later_change');
});
test('delete allocates new unknown numbers and cannot restore the person', t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Wrong', 3);
  const note = f.note('one', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Wrong' }, { id: 'b', speaker: 'speaker_1', speakerName: 'Unknown speaker 2', speakerIsPlaceholder: true, unknownNumber: 2 }], [['speaker_0', person]]);
  const priorHighWater = readTranscriptDocument(f.db.getNote(note).transcript).unknownNumberHighWater;
  const result = applyPersonAction(f.db, { type: 'delete', profileId: person.id });
  assert.equal(result.success, true);
  assert.equal(f.rows(note)[0].speakerName, undefined);
  assert.equal(f.rows(note)[0].unknownNumber, priorHighWater + 1);
  assert.equal(undoPersonAction(f.db, result.id).success, false);
  assert.equal(f.db.db.prepare('SELECT id FROM speaker_profiles WHERE id = ?').get(person.id), undefined);
  assert.equal(listPeopleActions(f.db)[0].kind, 'delete');
  assert.equal(listPeopleActions(f.db)[0].unavailableReason, 'person_deleted');
});
test('deleting a person removes their history and reports deleted references honestly', t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Alex', 1);
  const note = f.note('one', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alex',
    corrections: [{ id: 'old', profileId: person.id }] }], [['speaker_0', person]]);
  assert.equal(f.db.setSpeakerMapping(note, 'speaker_0', person.id, 'Alex').success, true);
  const preview = previewPersonAction(f.db, { type: 'delete', profileId: person.id });
  assert.equal(preview.historyCount, 2);
  const result = applyPersonAction(f.db, { type: 'delete', profileId: person.id, expected: preview });
  assert.equal(result.success, true);
  assert.equal(f.rows(note)[0].corrections, undefined);
  assert.equal(f.db.undoSpeakerMapping(note).error, 'person_deleted');
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM speaker_mappings WHERE profile_id = ?').get(person.id).n, 0);
  assert.equal(JSON.stringify(readSpeakerActionLog(f.db.getNote(note))).includes('"profileId":'+person.id), false);
});
test('deleting one of two people with the same name leaves unattributed rows alone', t => {
  const f = fixture(t); if (!f) return;
  const first = f.person('Alex', 1);
  f.db.createNamedSpeakerProfile('Alex');
  const note = f.note('one', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alex' }], []);
  assert.equal(previewPersonAction(f.db, { type: 'delete', profileId: first.id }).segmentCount, 0);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: first.id }).success, true);
  assert.equal(f.rows(note)[0].speakerName, 'Alex');
});
test('reset voice removes embedding and samples but keeps name and labels', t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Alex', 1);
  const note = f.note('one', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alex' }], [['speaker_0', person]]);
  const result = applyPersonAction(f.db, { type: 'reset', profileId: person.id });
  assert.equal(result.success, true);
  const saved = f.db.db.prepare('SELECT * FROM speaker_profiles WHERE id = ?').get(person.id);
  assert.equal(saved.embedding.length, 0); assert.equal(saved.sample_count, 0);
  assert.equal(f.db.db.prepare('SELECT 1 FROM speaker_mappings WHERE profile_id = ?').get(person.id), undefined);
  assert.equal(listPeople(f.db).find(p => p.id === person.id).hasVoice, false);
  assert.equal(f.rows(note)[0].speakerName, 'Alex');
  assert.equal(undoPersonAction(f.db, result.id).success, true);
  assert.equal(f.db.db.prepare('SELECT sample_count FROM speaker_profiles WHERE id = ?').get(person.id).sample_count, 0);
  assert.equal(f.db.db.prepare('SELECT profile_id FROM speaker_mappings WHERE note_id = ?').get(note).profile_id, person.id);
});
test('reset voice with no notes can be undone', t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Solo', 4);
  const preview = previewPersonAction(f.db, { type: 'reset', profileId: person.id });
  assert.equal(preview.success, true);
  const done = applyPersonAction(f.db, { type: 'reset', profileId: person.id });
  assert.equal(done.success, true);
  assert.equal(listPeople(f.db).find(p => p.id === person.id).hasVoice, false);
  assert.equal(undoPersonAction(f.db, done.id).success, true);
  assert.equal(listPeople(f.db).find(p => p.id === person.id).hasVoice, false);
  assert.equal(listPeople(f.db).find(p => p.id === person.id).displayName, 'Solo');
});
test('clear voice evidence keeps identities, transcript labels, and action history, then allows reassignment', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1); f.person('Sam', 2);
  f.db.db.prepare('UPDATE speaker_profiles SET email = ? WHERE id = ?').run('alex@example.com', alex.id);
  const note = f.note('one', [{ id: 'a', text: 'hello', source: 'system', speaker: 'speaker_0', speakerName: 'Alex' }], [['speaker_0', alex]]);
  f.db.db.prepare("INSERT INTO voice_exemplars (id, profile_id, note_id, track, start_sample, end_sample, embedding) VALUES (?, ?, ?, 'mic', 0, 48000, ?)").run('sample-1', alex.id, note, Buffer.alloc(2048, 1));
  f.db.db.prepare("INSERT INTO voice_enrollment_candidates (id, profile_id, note_id, track, start_sample, end_sample) VALUES (?, ?, ?, 'mic', 0, 48000)").run('candidate-1', alex.id, note);
  const log = { version: 1, nextSequence: 2, actions: [{ kind: 'mapping', id: 'older', sequence: 1, speakerId: 'speaker_0', before: null, after: { profile_id: alex.id, display_name: 'Alex' } }] };
  f.db.db.prepare('UPDATE notes SET speaker_action_log = ? WHERE id = ?').run(JSON.stringify(log), note);
  f.db.db.prepare("UPDATE notes SET sync_status = 'synced' WHERE id = ?").run(note);
  const preview = previewClearVoiceData(f.db);
  assert.equal(preview.personCount, 2);
  assert.equal(preview.embeddingCount, 2);
  assert.equal(preview.sampleCount, 1);
  assert.equal(preview.candidateCount, 1);
  const done = clearVoiceData(f.db, preview);
  assert.equal(done.success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM speaker_mappings').get().n, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM voice_exemplars').get().n, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM voice_enrollment_candidates').get().n, 0);
  assert.equal(listPeople(f.db).find(p => p.id === alex.id).email, 'alex@example.com');
  assert.equal(listPeople(f.db).every(p => !p.hasVoice), true);
  assert.equal(f.rows(note)[0].speakerName, 'Alex');
  assert.equal(f.db.getNote(note).sync_status, 'synced');
  assert.equal(readSpeakerActionLog(f.db.getNote(note)).actions[0].id, 'older');
  assert.equal(undoClearVoiceData(f.db, done.id).success, true);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM speaker_mappings').get().n, 1);
  const clearedAgain = clearVoiceData(f.db, previewClearVoiceData(f.db));
  assert.equal(clearedAgain.success, true);
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'apply', noteId: note, id: 'reassign', scope: 'row', rowIds: ['a'], name: 'Alex', profileId: alex.id }).success, true);
  assert.equal(f.rows(note)[0].suggestedProfileId, alex.id);
  assert.equal(listPeople(f.db).find(p => p.id === alex.id).hasVoice, false);
});
test('deleting after a global clear removes saved voice evidence and blocks its undo', t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Alex', 7);
  const clear = clearVoiceData(f.db, previewClearVoiceData(f.db));
  assert.equal(clear.success, true);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: person.id }).success, true);
  const snapshot = f.db.db.prepare('SELECT snapshot FROM speaker_voice_clear_actions WHERE id = ?').get(clear.id).snapshot;
  assert.equal(snapshot.includes(Buffer.alloc(2048, 7).toString('base64')), false);
  assert.equal(undoClearVoiceData(f.db, clear.id).error, 'person_deleted');
  assert.equal(listPeopleActions(f.db).find(action => action.id === clear.id).unavailableReason, 'person_deleted');
});
test('deleting a merge survivor invalidates a zero-note identity restore', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1), sam = f.person('Sam', 2);
  const merge = applyPersonAction(f.db, { type: 'merge', profileId: alex.id, survivorId: sam.id });
  assert.equal(merge.success, true);
  const preview = previewPersonAction(f.db, { type: 'delete', profileId: sam.id });
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: sam.id, expected: preview }).success, true);
  assert.equal(undoPersonAction(f.db, merge.id).error, 'person_deleted');
  assert.equal(listPeopleActions(f.db).find(action => action.id === merge.id).unavailableReason, 'person_deleted');
});
test('deleting after a zero-note clear counts and invalidates its saved history', t => {
  const f = fixture(t); if (!f) return;
  const alex = f.person('Alex', 1);
  const clear = clearVoiceData(f.db, previewClearVoiceData(f.db));
  assert.equal(clear.success, true);
  const preview = previewPersonAction(f.db, { type: 'delete', profileId: alex.id });
  assert.equal(preview.historyCount, 1);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: alex.id, expected: preview }).success, true);
  assert.equal(undoClearVoiceData(f.db, clear.id).error, 'person_deleted');
});
test('person actions share ordered note history with an in-note correction', t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Alec', 1);
  const note = f.note('one', [{ id: 'a', text: 'hello', source: 'system', speaker: 'speaker_0', diarizationRunId: 'run1', speakerName: 'Alec' }], [['speaker_0', person]]);
  const identifier = { activeRunId: 'run1', transientDisplayNames: new Map(), transientProfileIds: new Map(), mapSpeaker() {}, unmapSpeaker() {} };
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  assert.equal(applySpeakerCorrection(f.db, identifier, { type: 'apply', noteId: note, id: 'correction-1', scope: 'row', rowIds: ['a'], name: 'Alec', profileId: person.id }).success, true);
  const renamed = applyPersonAction(f.db, { type: 'rename', profileId: person.id, name: 'Alex' });
  assert.equal(renamed.success, true);
  assert.deepEqual(readSpeakerActionLog(f.db.getNote(note)).actions.map(a => a.kind), ['correction', 'person']);
  assert.equal(applySpeakerCorrection(f.db, identifier, { type: 'undo', noteId: note, id: 'correction-1' }).error, 'later_change');
  assert.equal(undoPersonAction(f.db, renamed.id).success, true);
  assert.equal(applySpeakerCorrection(f.db, identifier, { type: 'undo', noteId: note, id: 'correction-1' }).success, true);
  assert.deepEqual(readSpeakerActionLog(f.db.getNote(note)).actions, []);
});
test('changed preview does not apply a wider action', t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Alec', 1);
  const one = f.note('one', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Alec' }], [['speaker_0', person]]);
  const request = { type: 'rename', profileId: person.id, name: 'Alex' };
  const expected = previewPersonAction(f.db, request);
  f.note('two', [{ id: 'b', speaker: 'speaker_1', speakerName: 'Alec' }], [['speaker_1', person]]);
  const result = applyPersonAction(f.db, { ...request, expected });
  assert.equal(result.error, 'preview_changed');
  assert.equal(f.rows(one)[0].speakerName, 'Alec');
});
test('naming a new speaker creates a person without voice training', t => {
  const f = fixture(t); if (!f) return;
  const note = f.note('one', [{ id: 'a', text: 'hello', source: 'system', speaker: 'speaker_0', diarizationRunId: 'run1' }], []);
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  const result = applySpeakerCorrection(f.db, null, { type: 'apply', noteId: note, id: 'new-name', scope: 'row', rowIds: ['a'], name: 'Maya', email: 'maya@example.com' });
  assert.equal(result.success, true);
  const person = listPeople(f.db).find(p => p.displayName === 'Maya');
  assert.ok(person);
  assert.equal(person.hasVoice, false);
  assert.equal(person.email, 'maya@example.com');
  assert.equal(person.noteCount, 1);
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'undo', noteId: note, id: 'new-name' }).success, true);
  assert.equal(listPeople(f.db).some(p => p.displayName === 'Maya'), false);
});
test('rename, merge, and reset log in order around a note correction and undo in reverse', t => {
  const f = fixture(t); if (!f) return;
  const a = f.person('Alec', 1), b = f.person('Typo', 2), c = f.person('Bad', 3), d = f.person('Voice', 4);
  const note = f.note('one', [
    { id: 'a', text: 'a', source: 'system', speaker: 'speaker_0', diarizationRunId: 'run1', speakerName: 'Alec' },
    { id: 'b', text: 'b', source: 'system', speaker: 'speaker_1', diarizationRunId: 'run1', speakerName: 'Typo' },
    { id: 'c', text: 'c', source: 'system', speaker: 'speaker_2', diarizationRunId: 'run1', speakerName: 'Bad' },
    { id: 'd', text: 'd', source: 'system', speaker: 'speaker_3', diarizationRunId: 'run1', speakerName: 'Voice' },
  ], [['speaker_0', a], ['speaker_1', b], ['speaker_2', c], ['speaker_3', d]]);
  const { applySpeakerCorrection } = require('../../src/helpers/speakerCorrectionTransaction');
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'apply', noteId: note, id: 'row-fix', scope: 'row', rowIds: ['a'], name: 'Alec', profileId: a.id }).success, true);
  const actions = [
    { type: 'rename', profileId: a.id, name: 'Alex' },
    { type: 'merge', profileId: b.id, survivorId: a.id },
    { type: 'reset', profileId: d.id },
  ].map(request => applyPersonAction(f.db, request));
  assert.ok(actions.every(action => action.success));
  assert.deepEqual(readSpeakerActionLog(f.db.getNote(note)).actions.map(action => action.kind), ['correction', 'person', 'person', 'person']);
  for (const action of actions.reverse()) assert.equal(undoPersonAction(f.db, action.id).success, true);
  assert.deepEqual(f.rows(note).map(row => row.speakerName), ['Alec', 'Typo', 'Bad', 'Voice']);
  assert.equal(applySpeakerCorrection(f.db, null, { type: 'undo', noteId: note, id: 'row-fix' }).success, true);
  assert.deepEqual(readSpeakerActionLog(f.db.getNote(note)).actions, []);
});
test('cross-note review defaults to flagged rows and a person filter finds all their rows', t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Alex', 1);
  const note = f.note('one', [
    { id: 'a', text: 'uncertain', speaker: 'speaker_0', speakerName: 'Alex', uncertainty: { reason: 'close_match', candidates: ['Alex', 'Sam'] } },
    { id: 'b', text: 'known', speaker: 'speaker_0', speakerName: 'Alex', speakerAssessmentAvailable: true },
  ], [['speaker_0', person]]);
  assert.deepEqual(listReviewRows(f.db).map(row => row.rowId), ['a']);
  const owned = listReviewRows(f.db, person.id);
  assert.deepEqual(owned.map(row => row.rowId), ['b', 'a']);
  assert.deepEqual(listReviewRows(f.db, null, null, true).map(row => row.rowId), ['b', 'a']);
  assert.deepEqual(owned[1].candidates, ['Alex', 'Sam']);
  assert.equal(owned[1].noteId, note);
});
test('review rows sort by note date descending, then row position descending', t => {
  const f = fixture(t); if (!f) return;
  const older = f.note('older', [{ id: 'old-0' }, { id: 'old-1' }], []);
  const newer = f.note('newer', [{ id: 'new-0' }, { id: 'new-1' }], []);
  f.db.db.prepare('UPDATE notes SET created_at = ? WHERE id = ?').run('2025-01-01T00:00:00.000Z', older);
  f.db.db.prepare('UPDATE notes SET created_at = ? WHERE id = ?').run('2026-01-01T00:00:00.000Z', newer);
  assert.deepEqual(listReviewRows(f.db).map(row => row.rowId), ['new-1', 'new-0', 'old-1', 'old-0']);
});
test('a soft-deleted note is rewritten and logged so restoring it cannot revive a discarded name', t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Mistyped', 1);
  const active = f.note('active', [{ id: 'a', speaker: 'speaker_0', speakerName: 'Mistyped' }], [['speaker_0', person]]);
  const deleted = f.note('deleted', [{ id: 'b', speaker: 'speaker_1', speakerName: 'Mistyped' }], [['speaker_1', person]]);
  f.db.db.prepare('UPDATE notes SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?').run(deleted);
  const result = applyPersonAction(f.db, { type: 'rename', profileId: person.id, name: 'Correct' });
  assert.equal(result.noteCount, 2);
  assert.equal(f.rows(active)[0].speakerName, 'Correct');
  assert.equal(f.rows(deleted)[0].speakerName, 'Correct');
  assert.equal(readSpeakerActionLog(f.db.getNote(deleted)).actions.at(-1).kind, 'person');
  assert.equal(undoPersonAction(f.db, result.id).success, true);
  assert.equal(f.rows(deleted)[0].speakerName, 'Mistyped');
});

test('roster vetoed cluster has no People usage through a stale mapping', t => {
  const f = fixture(t); if (!f) return;
  const c = f.person('C', 1);
  const id = f.note('Scoped meeting', [{id:'row',source:'system',speaker:'speaker_0',speakerName:'C',
    speakerDecision:{acceptedProfileId:null,eligibleProfileIds:[],revision:'old',rejectionReason:'outside_roster'}}], [['speaker_0',c]]);
  const person = listPeople(f.db).find(p => p.id === c.id);
  assert.equal(person.segmentCount, 0);
  assert.equal(person.noteCount, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM person_attendance WHERE note_id=?').get(id).n, 0);
});

test('roster scoped profile retrieval is read-only and leaves diagnostic global retrieval intact',t=>{
  const f=fixture(t);if(!f)return;
  const a=f.db.createNamedSpeakerProfile('A','a@example.com');
  const c=f.db.createNamedSpeakerProfile('C','c@example.com');
  const id=f.note('Scoped',[],[]);
  f.db.updateNote(id,{participants:JSON.stringify([{email:' A@EXAMPLE.COM '}])});
  const global=f.db.getSpeakerProfiles().map(p=>p.id);
  assert.deepEqual(global,[a.id,c.id]);
  assert.deepEqual(f.db.getSpeakerProfiles(false,{noteId:id}).map(p=>p.id),[a.id]);
  assert.deepEqual(f.db.getSpeakerProfiles().map(p=>p.id),global);
  assert.deepEqual(f.db.getSpeakerProfiles(false,{noteId:-1}),[]);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM person_attendance').get().n,0);
});

test('roster every explicit Unknown lock prevents People usage through a stale mapping',t=>{
  const f=fixture(t);if(!f)return;
  const c=f.person('C',1);
  for(const lock of [{speakerLocked:true},{speakerLockSource:'user'},{speakerStatus:'locked'},{speakerStatus:'user_locked'}])
    f.note('Unknown',[{id:'row',speaker:'speaker_0',speakerIsPlaceholder:true,...lock}],[['speaker_0',c]]);
  assert.equal(listPeople(f.db).find(p=>p.id===c.id).segmentCount,0);
  assert.equal(listPeople(f.db).find(p=>p.id===c.id).noteCount,0);
});

for(const action of ['rename','merge','undo']) test(`run6: People ${action} cannot install an automatic outsider`,t=>{
  const f=fixture(t);if(!f)return;
  const a=f.person('A',1),c=f.person('C',2);
  const note=f.note('outsider',[{id:'row',text:'hello',source:'system',speaker:'speaker_0',speakerName:'C'}],[['speaker_0',c]]);
  const original=JSON.stringify({version:2,rows:[{id:'row',text:'hello',source:'system',speaker:'speaker_0',speakerName:'C'}]});
  if(action==='undo'){
    const renamed=applyPersonAction(f.db,{type:'rename',profileId:c.id,name:'Changed'});
    assert.equal(renamed.success,true);
    f.db.db.prepare('UPDATE notes SET participants = ? WHERE id = ?').run('[{"email":"a@example.com"}]',note);
    assert.equal(undoPersonAction(f.db,renamed.id).success,true);
  }else{
    f.db.db.prepare('UPDATE notes SET transcript = ?, participants = ? WHERE id = ?').run(original,'[{"email":"a@example.com"}]',note);
    const request=action==='rename'?{type:'rename',profileId:c.id,name:'Outsider'}:{type:'merge',profileId:c.id,survivorId:a.id};
    assert.equal(applyPersonAction(f.db,request).success,true);
  }
  const raw=readTranscriptDocument(f.db.db.prepare('SELECT transcript FROM notes WHERE id = ?').get(note).transcript).rows[0];
  assert.equal(raw.speakerName,undefined);
  assert.equal(raw.speakerReviewRequired,true);
});

test('run6: People review and editor project the same recorded row',t=>{
  const f=fixture(t);if(!f)return;
  const c=f.person('C',1);
  const note=f.note('review',[{id:'row',text:'hello',source:'system',speaker:'speaker_0'}],[]);
  const scope=require('../../src/helpers/noteSpeakerScope');
  f.db.db.prepare('UPDATE notes SET participants = ? WHERE id = ?').run('[{"email":"a@example.com"}]',note);
  const d=scope.decision(scope.readScope(f.db,note),{path:'test',profile:c});
  d.eligibleProfileIds=[c.id];
  f.db.db.prepare('UPDATE notes SET transcript = ? WHERE id = ?').run(JSON.stringify([{id:'row',text:'hello',source:'system',speakerName:'C',speakerDecision:d}]),note);
  const editor=f.rows(note)[0];
  const review=listReviewRows(f.db,null,null,true).find(r=>r.rowId==='row');
  assert.equal(editor.speakerName,undefined);
  assert.equal(review.speakerName,null);
  assert.equal(review.profileId,null);
});

test('run6: cloud-label adoption undo scopes restored automatic attribution',t=>{
  const f=fixture(t);if(!f)return;
  const note=f.note('adoption',[{id:'row',text:'hello',source:'system',speakerName:'Outsider'}],[]);
  f.db.db.prepare('UPDATE notes SET cloud_transcript = ? WHERE id = ?').run(JSON.stringify([{id:'row',text:'hello',source:'system',speakerName:'Cloud human'}]),note);
  assert.equal(f.db.takeCloudSpeakerLabels(note).success,true);
  f.db.db.prepare('UPDATE notes SET participants = ? WHERE id = ?').run('[{"email":"a@example.com"}]',note);
  assert.equal(f.db.takeCloudSpeakerLabels(note,true).success,true);
  const raw=readTranscriptDocument(f.db.db.prepare('SELECT transcript FROM notes WHERE id = ?').get(note).transcript).rows[0];
  assert.equal(raw.speakerName,undefined);
  assert.equal(raw.speakerDecision.rejectionReason,'legacy_not_evaluated');
  assert.equal(raw.speakerReviewRequired,true);
});

test('run6: mapping-only legacy attribution is Unknown in both the editor and People review',t=>{
  const f=fixture(t);if(!f)return;
  const c=f.person('Outsider',1);
  const note=f.note('mapping legacy',[{id:'legacy-map',text:'hello',source:'system',speaker:'speaker_0'}],[['speaker_0',c]]);
  f.db.db.prepare('UPDATE notes SET participants = ? WHERE id = ?').run('[{"email":"a@example.com"}]',note);
  const editor=f.rows(note)[0];
  assert.equal(editor.speakerDecision.rejectionReason,'legacy_not_evaluated');
  assert.equal(editor.speakerName,undefined);
  const review=listReviewRows(f.db,null,null,true).find(r=>r.noteId===note);
  assert.equal(review.speakerName,null);
  assert.equal(review.profileId,null);
  assert.equal(review.reason,'unassessed');
});

test("run7: People review associates a corrected machine row only with its human assignee", (t) => {
  const f = fixture(t);
  if (!f) return;
  const alice = f.person("Alice", 1),
    bob = f.person("Bob", 2);
  const note = f.note(
    "correction",
    [
      {
        id: "corrected",
        text: "hello",
        source: "system",
        speaker: "speaker_0",
      },
    ],
    [["speaker_0", alice]]
  );
  const scope = require("../../src/helpers/noteSpeakerScope");
  const evidence = scope.decision(scope.readScope(f.db, note), {
    path: "test",
    profile: alice,
  });
  f.db.db.prepare("UPDATE notes SET transcript = ? WHERE id = ?").run(
    JSON.stringify([
      {
        id: "corrected",
        text: "hello",
        source: "system",
        speaker: "speaker_0",
        speakerName: "Alice",
        speakerDecision: evidence,
      },
    ]),
    note
  );
  const { applySpeakerCorrection } = require("../../src/helpers/speakerCorrectionTransaction");
  assert.equal(
    applySpeakerCorrection(f.db, null, {
      type: "apply",
      noteId: note,
      id: "human-bob",
      scope: "row",
      rowIds: ["corrected"],
      name: "Bob",
      profileId: bob.id,
    }).success,
    true
  );
  assert.equal(
    f.rows(note)[0].speakerDecision.acceptedProfileId,
    alice.id,
    "historical decision is retained"
  );
  assert.deepEqual(
    listReviewRows(f.db, alice.id).filter((r) => r.noteId === note),
    []
  );
  const actual = listReviewRows(f.db, bob.id).filter((r) => r.noteId === note);
  assert.deepEqual(
    actual.map((r) => [r.rowId, r.speakerName, r.profileId]),
    [["corrected", "Bob", bob.id]]
  );
});

test("run7: manual resolution clears People legacy review classification and undo restores it", (t) => {
  const f = fixture(t);
  if (!f) return;
  const note = f.note(
    "legacy review",
    [
      {
        id: "legacy-review",
        text: "hello",
        source: "system",
        speakerName: "Outsider",
      },
    ],
    []
  );
  f.db.updateNote(note, { participants: '[{"email":"a@example.com"}]' });
  const { applySpeakerCorrection } = require("../../src/helpers/speakerCorrectionTransaction");
  const review = () => listReviewRows(f.db, null, null, true).find((r) => r.noteId === note);
  assert.equal(review().reason, "unassessed");
  assert.equal(
    applySpeakerCorrection(f.db, null, {
      type: "apply",
      noteId: note,
      id: "resolve-review",
      scope: "row",
      rowIds: ["legacy-review"],
      name: "My choice",
    }).success,
    true
  );
  assert.equal(review().reason, "person");
  assert.equal(
    applySpeakerCorrection(f.db, null, {
      type: "undo",
      noteId: note,
      id: "resolve-review",
    }).success,
    true
  );
  assert.equal(review().reason, "unassessed");
});

test('C1 deleting a merge survivor scrubs vectors from earlier owner history', t => {
  const f = fixture(t); if (!f) return;
  const vector = Buffer.alloc(2048, 33);
  const source = f.person('Source', 33);
  const survivor = f.db.createNamedSpeakerProfile('Survivor');
  assert.equal(applyPersonAction(f.db, { type: 'rename', profileId: source.id, name: 'Renamed' }).success, true);
  assert.equal(applyPersonAction(f.db, { type: 'merge', profileId: source.id, survivorId: survivor.id }).success, true);
  assert.equal(applyPersonAction(f.db, { type: 'delete', profileId: survivor.id }).success, true);
  const snapshots = f.db.db.prepare('SELECT snapshot FROM person_identity_actions').all();
  assert.equal(snapshots.some(row => row.snapshot.includes(vector.toString('base64'))), false);
});

test('C2 renderer note reads omit biometric undo data while main retains undo', async t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Alice', 34);
  const noteId = f.note('private undo', [{ id: 'r', speaker: 's', speakerName: 'Alice',
    speakerLockSource: 'user', suggestedProfileId: person.id }], [['s', person]]);
  const action = applyPersonAction(f.db, { type: 'rename', profileId: person.id, name: 'Alicia' });
  assert.equal(action.success, true);
  const source = fs.readFileSync(path.join(__dirname, '../../src/helpers/ipcHandlers.js'), 'utf8');
  const body = source.match(/ipcMain.handle\("db-get-note", async \(event, id\) => \{([\s\S]*?)\n {4}\}\);/)[1];
  const localRequire = Module.createRequire(path.join(__dirname, '../../src/helpers/ipcHandlers.js'));
  const read = Function('require', `return async function(event, id) {${body}}`)(localRequire);
  const payload = await read.call({ databaseManager: f.db }, null, noteId);
  assert.equal(JSON.stringify(payload).includes(Buffer.alloc(2048, 34).toString('base64')), false);
  assert.equal(JSON.stringify(f.db.getNote(noteId)).includes(Buffer.alloc(2048, 34).toString('base64')), true);
  assert.equal(undoPersonAction(f.db, action.id).success, true);
});

test('R2 inventory projects every note IPC result and retains authoritative undo', async t => {
  const f = fixture(t); if (!f) return;
  const person = f.person('Alice', 34);
  const noteId = f.note('renderer inventory', [{ id: 'r', speaker: 's', speakerName: 'Alice', speakerLockSource: 'user', suggestedProfileId: person.id }], [['s', person]]);
  const action = applyPersonAction(f.db, { type: 'rename', profileId: person.id, name: 'Alicia' });
  const raw = f.db.getNote(noteId);
  const secret = Buffer.alloc(2048, 34).toString('base64');
  assert.ok(JSON.stringify(raw).includes(secret));
  const source = fs.readFileSync(path.join(__dirname, '../../src/helpers/ipcHandlers.js'), 'utf8');
  const ts = require('typescript');
  const tree = ts.createSourceFile('ipcHandlers.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const handlers = new Map();
  const base = { handle: (channel, handler) => handlers.set(channel, handler) };
  const localRequire = Module.createRequire(path.join(__dirname, '../../src/helpers/ipcHandlers.js'));
  // Execute the production IPC binding (baseline has the direct Electron binding).
  let ipc = base;
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const d of statement.declarationList.declarations) {
      if (d.name.getText(tree) === 'ipcMain')
        ipc = Function('require', 'mainIpc', `return ${d.initializer.getText(tree)}`)(localRequire, base);
    }
  }
  const inventory = [];
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(tree) === 'ipcMain.handle' && ts.isStringLiteral(node.arguments[0])) {
      const channel = node.arguments[0].text;
      const callback = node.arguments[1].getText(tree);
      // Include all note-reading/writing handlers, including raw n.* / SELECT *
      // producers. The common registration boundary must also protect new ones.
      if (/databaseManager\.[A-Za-z]*[Nn]ote[A-Za-z]*\(/.test(callback)) {
        inventory.push(channel);
        ipc.handle(channel, () => ({ note: raw, notes: [raw] }));
      }
      if (['db-get-note-by-client-id', 'db-update-note-share-state', 'db-get-device-note'].includes(channel)) {
        const handler = Function('require', 'isRowIdArgument', 'broadcastToWindows', `return (${callback})`).call(
          { databaseManager: f.db }, localRequire, Number.isSafeInteger, () => {});
        ipc.handle(channel, handler);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  assert.ok(inventory.length > 30, 'inventory includes all note channels, not just the reported three');
  console.log('R2 note IPC inventory:', inventory.sort().join(', '));
  const clientId = raw.client_note_id;
  const leaks = [];
  for (const channel of inventory) {
    const args = channel === 'db-get-note-by-client-id' ? [clientId] : channel === 'db-update-note-share-state' ? [noteId, { is_shared: 1 }] : [noteId];
    if (channel === 'db-get-device-note') {
      f.db.setActiveAccountId('previous-account');
      f.db.setActiveAccountId('current-account');
    }
    const payload = await handlers.get(channel)(null, ...args);
    if (channel === 'db-get-device-note') f.db.setActiveAccountId(null);
    if (channel === 'db-get-device-note') assert.ok(payload, 'device detail is a real note');
    if (JSON.stringify(payload).includes(secret)) leaks.push(channel);
  }
  assert.deepEqual(leaks, [], 'all inventoried note channels must project raw note rows');
  assert.ok(JSON.stringify(f.db.getNote(noteId)).includes(secret), 'main keeps authoritative data');
  assert.equal(undoPersonAction(f.db, action.id).success, true);
});