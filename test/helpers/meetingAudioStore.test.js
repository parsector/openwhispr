const createTempDir = require("../lib/tempDir");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const Database = require("better-sqlite3");
const { MeetingAudioStore, RATE } = require("../../src/helpers/meetingAudioStore");
const fakeCodec = require("../lib/fakeAudioCodec");

function fixture(t) {
  const root = createTempDir(path.join(os.tmpdir(), "ow-audio-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const key = crypto.randomBytes(32);
  const encryption = {
    encryptBytes(bytes) {
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
    },
    decryptBytes(blob) {
      const cipher = crypto.createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12));
      cipher.setAuthTag(blob.subarray(-16));
      return Buffer.concat([cipher.update(blob.subarray(12, -16)), cipher.final()]);
    },
  };
  let clock = 1_700_000_000_000;
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE notes(id INTEGER PRIMARY KEY, transcript TEXT);
    CREATE TABLE speaker_profiles(id INTEGER PRIMARY KEY, embedding BLOB, sample_count INTEGER, voice_needs_reapproval INTEGER DEFAULT 0);
    CREATE TABLE voice_exemplars(id TEXT PRIMARY KEY, profile_id INTEGER, note_id INTEGER, track TEXT);
    CREATE TABLE voice_enrollment_candidates(id TEXT PRIMARY KEY, profile_id INTEGER, note_id INTEGER, track TEXT);
    CREATE TABLE note_speaker_embeddings(note_id INTEGER, speaker_id TEXT, embedding BLOB);
    INSERT INTO notes VALUES(1, '{"text":"corrected","corrections":["kept"]}');
    INSERT INTO speaker_profiles VALUES(7, x'01020304', 1, 0);
    INSERT INTO voice_exemplars VALUES('sample-1', 7, 1, 'mic');`);
  t.after(() => db.close());
  const makeStore = () => new MeetingAudioStore(root, { database: { db }, now: () => clock, encryption, codec: fakeCodec });
  return { root, db, encryption, makeStore, setClock: (value) => { clock = value; }, clock };
}

function signal(seconds, frequency) {
  const pcm = Buffer.alloc(seconds * RATE * 2);
  for (let i = 0; i < seconds * RATE; i++) {
    pcm.writeInt16LE(Math.round(12000 * Math.sin(2 * Math.PI * frequency * i / RATE)), i * 2);
  }
  return pcm;
}

function correlation(actual, expected) {
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < actual.length; i += 48) {
    const a = actual.readInt16LE(i), b = expected.readInt16LE(i);
    dot += a * b; aa += a * a; bb += b * b;
  }
  return dot / Math.sqrt(aa * bb);
}

test("audio store uses injected cipher, codec, and directory", (t) => {
  const root = createTempDir(path.join(os.tmpdir(), "ow-audio-seams-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const calls = { encrypt: 0, decrypt: 0, encode: 0, decode: 0 };
  const encryption = {
    encryptBytes(bytes) { calls.encrypt++; return Buffer.concat([Buffer.from([0xa5]), bytes]); },
    decryptBytes(bytes) { calls.decrypt++; assert.equal(bytes[0], 0xa5); return bytes.subarray(1); },
  };
  const codec = {
    encode(pcm) { calls.encode++; return fakeCodec.encode(pcm); },
    decode(bytes) { calls.decode++; return fakeCodec.decode(bytes); },
  };
  const store = new MeetingAudioStore(root, { encryption, codec });
  const pcm = signal(1, 440);
  const startedAt = Date.now();
  store.begin(1, startedAt);
  store.append(1, "mic", pcm, startedAt);
  store.finish(1);
  const chunk = store.status(1).tracks.mic.chunks[0].file;
  assert.equal(fs.readFileSync(path.join(root, "1", chunk))[0], 0xa5);
  assert.deepEqual(store.span(1, "mic", 0, 1).wav.subarray(44), pcm);
  assert.ok(Object.values(calls).every(count => count > 0), JSON.stringify(calls));
});

test("interrupt, repair encrypted tracks, retrieve two arbitrary exact-duration spans", (t) => {
  const f = fixture(t);
  const mic = signal(23, 440);
  const system = signal(23, 660);
  let store = f.makeStore();
  store.begin(1);
  for (let offset = 0; offset < mic.length; offset += RATE * 2) {
    store.append(1, "mic", mic.subarray(offset, offset + RATE * 2));
    store.append(1, "system", system.subarray(offset, offset + RATE * 2));
  }
  // Simulate process death: no finish, then a new store scans real chunk files.
  store = f.makeStore();
  assert.equal(store.status(1).state, "incomplete");
  assert.equal(store.status(1).tracks.mic.chunks.length, 4);
  assert.equal(store.status(1).tracks.system.chunks.length, 4);
  // A crash after a ciphertext write but before manifest rename is recovered
  // from the encrypted packet's sample cursor, without re-encoding.
  const pathToManifest = path.join(f.root, "1", "manifest.json");
  const beforeRepair = JSON.parse(fs.readFileSync(pathToManifest, "utf8"));
  beforeRepair.tracks.mic.chunks.pop();
  fs.writeFileSync(pathToManifest, JSON.stringify(beforeRepair));
  store = f.makeStore();
  assert.equal(store.status(1).tracks.mic.chunks.length, 4);
  for (const file of fs.readdirSync(path.join(f.root, "1"))) {
    assert.ok(!file.endsWith(".wav") && !file.endsWith(".pcm"));
    if (file.endsWith(".owac")) {
      const bytes = fs.readFileSync(path.join(f.root, "1", file));
      assert.ok(!bytes.includes(mic.subarray(0, 48)));
      assert.ok(!bytes.includes(system.subarray(0, 48)));
      assert.ok(!bytes.includes(Buffer.from("OggS")));
    }
  }
  for (const [track, from, to] of [["mic", 12.4, 19.1], ["system", 3.1, 5.6]]) {
    const result = store.span(1, track, from, to);
    assert.equal(result.state, "available");
    assert.equal(result.wav.subarray(0, 4).toString(), "RIFF");
    assert.equal(result.wav.readUInt32LE(40), result.wav.length - 44);
    assert.equal(result.wav.length - 44, (Math.round(to * RATE) - Math.round(from * RATE)) * 2);
    const source = track === "mic" ? mic : system;
    const expected = source.subarray(Math.round(from * RATE) * 2, Math.round(to * RATE) * 2);
    assert.ok(correlation(result.wav.subarray(44), expected) > 0.95);
    assert.ok(result.wav.length > 44);
  }
  assert.equal(store.span(1, "mic", 22, 23).state, "unavailable"); // last 3s were unflushed
  store.begin(1, f.clock + 20000);
  store.append(1, "mic", mic.subarray(20 * RATE * 2), f.clock + 20000);
  store.finish(1);
  const tail = store.span(1, "mic", 20, 23);
  assert.equal(tail.state, "available");
  assert.equal(tail.wav.length - 44, 3 * RATE * 2);
});

test("recording pauses report gaps for sync and async playback, including crossing spans", async (t) => {
  const f = fixture(t);
  const store = f.makeStore();
  store.begin(1);
  store.append(1, 'mic', signal(1, 440));
  store.finish(1);
  f.setClock(f.clock + 3000);
  store.begin(1);
  store.append(1, 'mic', signal(1, 660));
  store.finish(1);
  assert.deepEqual(store.status(1).tracks.mic.gaps, [{ startSample: RATE, endSample: 3 * RATE }]);
  for (const [from, to] of [[1, 2], [.5, 3.5]]) {
    assert.deepEqual(store.span(1, 'mic', from, to), { state: 'gap' });
    assert.deepEqual(await store.spanAsync(1, 'mic', from, to), { state: 'gap' });
  }
  assert.equal(store.span(1, 'mic', 0, 1).state, 'available');
  assert.equal((await store.spanAsync(1, 'mic', 3, 4)).state, 'available');
});

test("expiry and explicit deletion remove audio and derived voice, retain corrected transcript", (t) => {
  const f = fixture(t);
  const store = f.makeStore();
  store.begin(1);
  store.append(1, "mic", signal(6, 440));
  store.finish(1);
  const size = store.status(1).bytes;
  assert.ok(size > 0);
  const deleted = store.delete(1);
  assert.equal(deleted.freedBytes, size);
  assert.equal(store.span(1, "mic", 0, 1).state, "deleted");
  assert.deepEqual(fs.readdirSync(path.join(f.root, "1")), ["manifest.json"]);
  assert.match(f.db.prepare("SELECT transcript FROM notes WHERE id=1").get().transcript, /corrected/);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM voice_exemplars").get().n, 0);
  assert.equal(f.db.prepare("SELECT voice_needs_reapproval FROM speaker_profiles WHERE id=7").get().voice_needs_reapproval, 1);
  store.begin(2);
  store.append(2, "system", signal(6, 660));
  store.finish(2);
  f.db.exec(`INSERT INTO notes VALUES(2, 'second transcript');
    INSERT INTO speaker_profiles VALUES(8, x'01020304', 1, 0);
    INSERT INTO voice_exemplars VALUES('sample-2', 8, 2, 'system');
    INSERT INTO voice_enrollment_candidates VALUES('candidate-2', 8, 2, 'system');`);
  f.setClock(f.clock + 4 * 86400000);
  const expired = store.enforce();
  assert.equal(expired.removed[0].noteId, 2);
  assert.equal(store.span(2, "system", 0, 1).state, "expired");
  assert.deepEqual(fs.readdirSync(path.join(f.root, "2")), ["manifest.json"]);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM voice_enrollment_candidates WHERE note_id=2").get().n, 0);
  assert.equal(f.db.prepare("SELECT voice_needs_reapproval FROM speaker_profiles WHERE id=8").get().voice_needs_reapproval, 1);
  assert.equal(f.db.prepare("SELECT transcript FROM notes WHERE id=2").get().transcript, "second transcript");
});

test("stored meeting audio survives restart, exports on request, and deletion makes it unplayable", (t) => {
  const f = fixture(t);
  const source = signal(6, 440);
  let store = f.makeStore();
  store.begin(1); store.append(1, "mic", source); store.finish(1);
  const encrypted = fs.readFileSync(path.join(f.root, "1", store.status(1).tracks.mic.chunks[0].file));
  assert.equal(encrypted.includes(source.subarray(0, 128)), false);
  store = f.makeStore();
  assert.equal(store.status(1).state, "complete");
  assert.equal(store.span(1, "mic", 1, 2).durationSeconds, 1);
  const exported = path.join(f.root, "owner-export.wav");
  assert.equal(store.exportTrack(1, "mic", exported), 6);
  assert.ok(correlation(fs.readFileSync(exported).subarray(44), source) > .95);
  assert.equal(store.delete(1).state, "deleted");
  assert.equal(store.span(1, "mic", 1, 2).state, "deleted");
  assert.equal(store.status(1).state, "deleted");
});

test("budget evicts the oldest recording and keep only exempts age expiry", (t) => {
  const f = fixture(t);
  const store = f.makeStore();
  store.begin(1);
  store.append(1, "mic", signal(6, 440));
  store.finish(1);
  const firstSize = store.status(1).bytes;
  f.setClock(f.clock + 1000);
  store.begin(2);
  store.append(2, "mic", signal(6, 660));
  store.finish(2);
  store.setKeep(1, true);
  const secondSize = store.status(2).bytes;
  assert.ok(firstSize + secondSize < 1024 * 1024);
  // The public policy has a 1 MiB minimum, so create enough meetings to hit it.
  for (let noteId = 3; noteId <= 15; noteId++) {
    f.setClock(f.clock + 1000);
    store.begin(noteId);
    store.append(noteId, "mic", signal(25, 440 + noteId * 30));
    store.finish(noteId);
  }
  store.setPolicy({ days: 3, budgetBytes: 1024 * 1024 });
  assert.ok(store.usage().usedBytes <= 1024 * 1024);
  assert.ok(store.usage().evictions.length > 0);
  assert.equal(store.status(1).state, "evicted");
});

test("missing encryption key fails closed without a plaintext file", (t) => {
  const f = fixture(t);
  const store = new MeetingAudioStore(f.root, { encryption: {
    encryptBytes() { throw new Error("Audio encryption key is unavailable in the OS credential store"); },
    decryptBytes() { throw new Error("Audio encryption key is unavailable in the OS credential store"); },
  } });
  assert.throws(() => store.begin(3), /key is unavailable/);
  assert.equal(fs.existsSync(path.join(f.root, "3")), false);
});

test("a manifest cannot redirect deletion or evict another note", (t) => {
  const f = fixture(t);
  const store = f.makeStore();
  store.begin(1); store.append(1, "mic", signal(6, 440)); store.finish(1);
  store.begin(2); store.append(2, "mic", signal(6, 660)); store.finish(2);
  const outside = `${f.root}.db`;
  fs.writeFileSync(outside, "real database");
  t.after(() => fs.rmSync(outside, { force: true }));
  const file = path.join(f.root, "1", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file));
  manifest.noteId = 2;
  manifest.tracks.mic.chunks.push({ file: `../../${path.basename(outside)}`, startSample: 0, sampleCount: 1 });
  fs.writeFileSync(file, JSON.stringify(manifest));
  store.delete(1);
  assert.equal(fs.readFileSync(outside, "utf8"), "real database");
  assert.equal(store.status(2).state, "complete");
  const secondManifest = path.join(f.root, "2", "manifest.json");
  const second = JSON.parse(fs.readFileSync(secondManifest));
  second.status = "recording";
  fs.writeFileSync(secondManifest, JSON.stringify(second));
  manifest.status = "complete";
  fs.writeFileSync(file, JSON.stringify(manifest));
  store.enforce(Number.MAX_SAFE_INTEGER);
  assert.ok(fs.readdirSync(path.join(f.root, "2")).some(name => name.endsWith(".owac")));
});

test('symlink chunks are never read or followed during deletion', t => {
  const f = fixture(t);
  const store = f.makeStore();
  store.begin(1); store.append(1, 'mic', signal(6, 440)); store.finish(1);
  const outside = `${f.root}.db`;
  fs.writeFileSync(outside, 'real database');
  t.after(() => fs.rmSync(outside, { force: true }));
  const chunk = store.status(1).tracks.mic.chunks[0].file;
  fs.rmSync(path.join(f.root, '1', chunk));
  fs.symlinkSync(outside, path.join(f.root, '1', chunk));
  assert.equal(store.status(1).state, 'unavailable');
  store.delete(1);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'real database');
});

test("deletion removes unindexed tails and repair never resurrects tombstones", (t) => {
  const f = fixture(t);
  let store = f.makeStore();
  store.begin(1); store.append(1, "mic", signal(6, 440)); store.finish(1);
  const dir = path.join(f.root, "1");
  const first = store.status(1).tracks.mic.chunks[0].file;
  fs.copyFileSync(path.join(dir, first), path.join(dir, "mic-0000002.owac"));
  store.delete(1);
  assert.deepEqual(fs.readdirSync(dir), ["manifest.json"]);
  store.fail(1, 'late capture error');
  store = f.makeStore();
  assert.equal(store.status(1).state, "deleted");
  assert.equal(store.status(1).tracks.mic.chunks.length, 0);
});

test('a failed unlink is reported and a later delete retries every owned chunk', t => {
  const f = fixture(t);
  const store = f.makeStore();
  store.begin(1); store.append(1, 'mic', signal(6, 440)); store.finish(1);
  const original = fs.unlinkSync;
  let failed = false;
  fs.unlinkSync = function(file) {
    if (!failed && String(file).endsWith('.owac')) { failed = true; throw Error('disk denied'); }
    return original.apply(this, arguments);
  };
  try { assert.throws(() => store.delete(1), /disk denied/); }
  finally { fs.unlinkSync = original; }
  assert.equal(store.status(1).state, 'complete');
  assert.equal(store.delete(1).state, 'deleted');
  assert.deepEqual(fs.readdirSync(path.join(f.root, '1')), ['manifest.json']);
});

test("one corrupt chunk does not prevent repair of a later meeting", (t) => {
  const f = fixture(t);
  let store = f.makeStore();
  for (const id of [1, 2]) { store.begin(id); store.append(id, "mic", signal(6, 440)); store.finish(id); }
  const first = store.status(1).tracks.mic.chunks[0].file;
  fs.writeFileSync(path.join(f.root, "1", first), "corrupt");
  const file = path.join(f.root, "2", "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(file));
  manifest.tracks.mic.chunks = [];
  fs.writeFileSync(file, JSON.stringify(manifest));
  store = f.makeStore();
  assert.equal(store.status(2).tracks.mic.chunks.length, 2);
});

test("device erasure drops live buffers and ciphertext; a reused note id cannot reach old audio", (t) => {
  const f = fixture(t);
  f.db.exec("ALTER TABLE notes ADD COLUMN client_note_id TEXT");
  f.db.prepare("UPDATE notes SET client_note_id = 'first-note' WHERE id = 1").run();
  let store = f.makeStore();
  store.begin(1); store.append(1, "mic", signal(6, 440)); store.finish(1);
  assert.equal(store.status(1).state, "complete");
  f.db.prepare("UPDATE notes SET client_note_id = 'second-note' WHERE id = 1").run();
  assert.equal(store.status(1).state, "unavailable");
  store.begin(1);
  assert.equal(store.status(1).tracks.mic.chunks.length, 0);
  store.append(1, "mic", signal(1, 660));
  store.purgeAll();
  assert.equal(fs.existsSync(f.root), false);
  assert.equal(store.active.size, 0);
  store = f.makeStore();
  assert.equal(store.status(1).state, "unavailable");
});

test('physical database reset leaves no recording for reused note one', t => {
  const home = createTempDir(path.join(os.tmpdir(), 'ow-device-wipe-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dbPath = path.join(home, 'transcriptions.db');
  const root = path.join(home, 'meeting-audio');
  let db = new Database(dbPath);
  db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY, client_note_id TEXT); INSERT INTO notes VALUES (1, 'before-wipe')");
  const encryption = { encryptBytes: bytes => bytes, decryptBytes: bytes => bytes };
  const store = new MeetingAudioStore(root, { database: { db }, encryption, codec: fakeCodec });
  store.begin(1); store.append(1, 'mic', signal(6, 440)); store.finish(1);
  const oldRecordingId = store.status(1).recordingId;
  assert.match(oldRecordingId, /^[0-9a-f-]{36}$/i);
  assert.notEqual(oldRecordingId, '1');
  assert.ok(fs.readdirSync(path.join(root, '1')).some(file => file.endsWith('.owac')));
  store.purgeAll();
  assert.equal(fs.existsSync(root), false);
  db.close(); fs.unlinkSync(dbPath);
  db = new Database(dbPath);
  t.after(() => db.close());
  db.exec("CREATE TABLE notes(id INTEGER PRIMARY KEY, client_note_id TEXT); INSERT INTO notes VALUES (1, 'after-wipe')");
  const reopened = new MeetingAudioStore(root, { database: { db }, encryption, codec: fakeCodec });
  assert.equal(reopened.status(1).state, 'unavailable');
  assert.deepEqual(fs.readdirSync(root), []);
  reopened.begin(1);
  assert.notEqual(reopened.status(1).recordingId, oldRecordingId);
});

test('deletion and device purge notify every window to discard playback', t => {
  const f = fixture(t);
  const changes = [];
  const store = new MeetingAudioStore(f.root, { database: { db: f.db },
    encryption: f.encryption, codec: fakeCodec, onChanged: change => changes.push(change) });
  store.begin(1); store.append(1, 'mic', signal(6, 440)); store.finish(1);
  store.delete(1);
  assert.deepEqual(changes, [{ noteId: 1, state: 'deleted' }]);
  store.purgeAll();
  assert.deepEqual(changes.at(-1), { noteId: 1, state: 'deleted' });
  assert.equal(changes.length, 2);
});

test("a replaced key leaves existing ciphertext and its manifest intact", (t) => {
  const f = fixture(t);
  const first = f.makeStore();
  first.begin(1);
  first.append(1, "mic", signal(6, 440));
  first.finish(1);
  const file = path.join(f.root, "1", first.status(1).tracks.mic.chunks[0].file);
  const before = fs.readFileSync(file);
  const manifestBefore = fs.readFileSync(path.join(f.root, "1", "manifest.json"));
  const wrongKey = {
    encryptBytes(bytes) { return Buffer.from(bytes); },
    decryptBytes() { throw new Error("Authentication failed"); },
  };
  const reopened = new MeetingAudioStore(f.root, { encryption: wrongKey, codec: fakeCodec, now: () => f.clock });
  assert.equal(reopened.status(1).state, "key_unavailable");
  assert.throws(() => reopened.begin(1), /key is unavailable/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(fs.readFileSync(path.join(f.root, "1", "manifest.json")), manifestBefore);
});

test('D2 production retention returns before FFmpeg encoding and drains before finish', async t => {
  const f = fixture(t);
  const store = f.makeStore();
  const { defaultCodec } = require('../../src/helpers/meetingAudioStore');
  let synchronousEncodes = 0;
  store.codec = { ...defaultCodec, encode(pcm) { synchronousEncodes++; return defaultCodec.encode(pcm); } };
  store.begin(1);
  const pcm = signal(5, 220);
  const start = performance.now();
  const pending = (store.appendAsync || store.append).call(store, 1, 'mic', pcm, f.clock);
  const returnedMs = performance.now() - start;
  const blockingEncodes = synchronousEncodes;
  await pending;
  await (store.finishAsync || store.finish).call(store, 1);
  console.log(JSON.stringify({ returnedMs, blockingEncodes, chunks: store.status(1).tracks.mic.chunks.length }));
  assert.equal(blockingEncodes, 0, 'the capture callback must never synchronously encode');
  assert.equal(store.status(1).state, 'complete');
  assert.equal(store.status(1).tracks.mic.chunks.length, 1);
});

test('D2 device erasure aborts encoding and erases queued PCM', async t => {
  const f = fixture(t);
  const store = f.makeStore();
  let entered;
  const encoding = new Promise(resolve => { entered = resolve; });
  let held, signal;
  store.codec = { ...fakeCodec, encodeAsync: (pcm, options = {}) => {
    held = pcm; signal = options.signal; entered();
    return new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Error('aborted')), {once:true});
    });
  } };
  store.begin(1);
  const pending = store.appendAsync(1, 'mic', Buffer.alloc(RATE * 2 * 5, 1), f.clock);
  const outcome = pending.catch(error => error);
  await encoding;
  store.purgeAll();
  assert.equal(signal?.aborted, true, 'erasure must stop the encoder holding raw PCM');
  assert.ok(held.every(byte => byte === 0), 'erasure must wipe the active PCM buffer');
  await outcome;
  assert.equal(fs.existsSync(f.root), false);
});

test('D2 queued tracks stay ordered and retention backpressure is bounded', async t => {
  const f = fixture(t);
  const store = f.makeStore();
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  store.codec = { ...fakeCodec, encodeAsync: async pcm => { await blocked; return fakeCodec.encode(pcm); } };
  store.begin(1);
  const a = store.appendAsync(1, 'mic', signal(5, 220), f.clock);
  const b = store.appendAsync(1, 'system', signal(5, 330), f.clock);
  const stop = store.finishAsync(1);
  assert.equal(store.status(1).state, 'recording');
  release();
  await Promise.all([a, b, stop]);
  const status = store.status(1);
  assert.equal(status.state, 'complete');
  for (const track of ['mic', 'system']) {
    assert.equal(status.tracks[track].chunks.length, 1);
    assert.equal(status.tracks[track].chunks[0].startSample, 0);
  }
  store.begin(2);
  await assert.rejects(store.appendAsync(2, 'mic', Buffer.alloc(RATE * 2 * 2 * 30 + 2)), /queue is full/);
  store.fail(2, 'queue is full');
});

test('D3 retention accounts for archived bytes without authenticating old chunks', t => {
  const f = fixture(t);
  const store = f.makeStore();
  store.cancelRecovery();
  const enforce = store.enforce;
  store.enforce = () => ({ usedBytes: 0, budgetBytes: 2 ** 40 });
  const pcm = signal(1, 220);
  for (let note = 1; note <= 100; note++) {
    store.begin(note);
    store.append(note, 'mic', pcm, f.clock);
    store.finish(note);
  }
  store.enforce = enforce;
  let decrypts = 0, manifests = 0;
  const decrypt = store.encryption.decryptBytes;
  store.encryption.decryptBytes = bytes => { decrypts++; return decrypt(bytes); };
  const manifest = store._manifest.bind(store);
  store._manifest = (...args) => { manifests++; return manifest(...args); };
  const start = performance.now();
  const result = store.enforce(100);
  console.log(JSON.stringify({ ms: performance.now() - start, decrypts, manifests, usedBytes: result.usedBytes }));
  assert.ok(result.usedBytes > 0);
  assert.equal(decrypts, 0, 'retention accounting must not decrypt unrelated meetings');
  assert.ok(manifests <= 200, 'avoid the redundant third archive traversal');
  assert.equal(result.usedBytes, store.usage().usedBytes);
});

test('D6 clean completed recordings do not authenticate archived chunks at startup', t => {
  const f = fixture(t);
  const store = f.makeStore();
  store.cancelRecovery();
  store.enforce = () => ({ usedBytes: 0, budgetBytes: 2 ** 40 });
  const pcm = signal(30, 220);
  for (let note = 1; note <= 20; note++) {
    store.begin(note);
    store.append(note, 'mic', pcm, f.clock);
    store.finish(note);
  }
  let decrypts = 0;
  const decrypt = f.encryption.decryptBytes;
  f.encryption.decryptBytes = bytes => { decrypts++; return decrypt(bytes); };
  const start = performance.now();
  const reopened = f.makeStore();
  const ms = performance.now() - start;
  reopened.cancelRecovery();
  console.log(JSON.stringify({ ms, decrypts, meetings: 20, chunks: 120 }));
  assert.equal(decrypts, 0, 'clean recordings must use lazy playback authentication');
});

test('R7 eviction returns manifest bytes even with an unindexed incomplete tail', t => {
  const f = fixture(t);
  const store = f.makeStore();
  store.cancelRecovery();
  store.begin(1, f.clock);
  store.append(1, 'mic', signal(5, 220), f.clock);
  store.fail(1, 'interrupted write');
  fs.writeFileSync(path.join(f.root, '1', 'mic-0000999.owac'), Buffer.alloc(200000));
  store.begin(2, f.clock + 1000);
  store.append(2, 'system', signal(5, 440), f.clock + 1000);
  store.finish(2);
  const remaining = store.status(2).bytes;
  store.policy.budgetBytes = remaining;
  const result = store.enforce();
  assert.equal(result.removed[0].noteId, 1);
  assert.equal(result.usedBytes, store.usage().usedBytes, 'returned accounting equals a fresh manifest inventory');
  assert.equal(result.usedBytes, remaining);
  assert.ok(result.usedBytes >= 0);
});

test('D2 queued multi-chunk PCM retains exact bytes, track and order through finish', async t => {
  const f = fixture(t);
  const store = f.makeStore();
  let release;
  const blocked = new Promise(r => { release = r; });
  store.codec = { ...fakeCodec, encodeAsync: async pcm => { await blocked; return fakeCodec.encode(pcm); } };
  store.begin(1);
  const mic = [signal(5, 220), signal(5, 330), signal(2, 440)];
  const system = [signal(5, 550), signal(5, 660), signal(2, 770)];
  const pending = [];
  for (let i = 0; i < 3; i++) {
    pending.push(store.appendAsync(1, 'mic', mic[i], f.clock));
    pending.push(store.appendAsync(1, 'system', system[i], f.clock));
  }
  const finishing = store.finishAsync(1);
  release();
  await Promise.all([...pending, finishing]);
  for (const [track, chunks] of [['mic', mic], ['system', system]]) {
    assert.deepEqual(store.status(1).tracks[track].chunks.map(c => c.startSample), [0, 5 * RATE, 10 * RATE]);
    assert.deepEqual(store.span(1, track, 0, 12).wav.subarray(44), Buffer.concat(chunks));
  }
});
