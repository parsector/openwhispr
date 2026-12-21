const test = require("node:test");
const assert = require("node:assert/strict");
const {createDb} = require("./harness/db");
const Module = require("node:module");
const load = Module._load;
Module._load = function(request, ...args) {
  const mod = load.call(this, request, ...args);
  return request === "electron" ? {...mod, ipcMain:{handle(){},on(){}}, session:{}} : mod;
};
test.after(() => {Module._load = load;});
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");

function vecBuf(values) {
  return Buffer.from(new Float32Array(values).buffer);
}

function readVec(buf) {
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

function vecNorm(arr) {
  let sumSq = 0;
  for (let i = 0; i < arr.length; i += 1) sumSq += arr[i] * arr[i];
  return Math.sqrt(sumSq);
}

// Minimal in-memory SQLite shim covering the queries upsertSpeakerProfile executes,
// so these tests run under system Node even when better-sqlite3 targets Electron's ABI.
function createProfileDbShim() {
  const DatabaseManager = require("../../src/helpers/database");
  const rows = [];
  let nextId = 1;
  const db = {
    transaction:
      (fn) =>
      (...args) =>
        fn(...args),
    prepare: (sql) => ({
      get: (...args) => {
        if (sql.includes("WHERE id = ?")) return rows.find((r) => r.id === args[0]);
        if (sql.includes("WHERE lower(email) = ? AND id != ?")) {
          return rows.find((r) => r.email?.toLowerCase() === args[0] && r.id !== args[1]);
        }
        if (sql.includes("WHERE lower(email) = ?")) {
          return rows.find((r) => r.email?.toLowerCase() === args[0]);
        }
        if (sql.includes("WHERE display_name = ? AND email IS NULL")) {
          return rows.find((r) => r.display_name === args[0] && r.email == null);
        }
        if (sql.includes("WHERE display_name = ?")) {
          return rows.find((r) => r.display_name === args[0]);
        }
        return undefined;
      },
      all: (...args) => {
        if (sql.includes("WHERE lower(email) = ?")) {
          return rows.filter(r => r.email?.toLowerCase() === args[0]);
        }
        if (sql.includes("WHERE display_name = ?")) {
          return rows.filter((r) => r.display_name === args[0]);
        }
        return [];
      },
      run: (...args) => {
        if (sql.startsWith("INSERT INTO speaker_profiles")) {
          const row = {
            id: nextId++,
            display_name: args[0],
            email: args[1],
            embedding: args[2],
            embedding_version: args[3],
            sample_count: 1,
          };
          rows.push(row);
          return { lastInsertRowid: row.id };
        }
        if (sql.startsWith("UPDATE speaker_profiles")) {
          const id = args[4];
          const row = rows.find((r) => r.id === id);
          row.display_name = args[0];
          row.email = args[1];
          row.embedding = args[2];
          row.embedding_version = args[3];
          if (sql.includes("sample_count = 1")) row.sample_count = 1;
          else if (sql.includes("sample_count = sample_count + 1")) row.sample_count += 1;
          return { changes: 1 };
        }
        return { changes: 0 };
      },
    }),
  };
  return Object.assign(Object.create(DatabaseManager.prototype), { db, _rows: rows });
}

test("upsertSpeakerProfile applies sample-count-decayed L2-normalized centroid updates and rejects outliers", () => {
  const manager = createProfileDbShim();
  // Initial enrollment: [1, 0, 0, 0] (sample_count = 1).
  const initial = manager.upsertSpeakerProfile("Alice", "alice@example.com", vecBuf([1, 0, 0, 0]));
  assert.equal(initial.sample_count, 1);

  // Second sample (sample_count = 1 -> alpha = 0.5): blend & L2-normalize.
  const second = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([0.8, 0.6, 0, 0])
  );
  assert.equal(second.sample_count, 2);
  const v2 = readVec(second.embedding);
  assert.ok(Math.abs(vecNorm(v2) - 1) < 1e-5, `norm should be 1, got ${vecNorm(v2)}`);
  assert.ok(v2[0] > 0.9 && v2[1] > 0.25);

  // Outlier update (orthogonal voice, cosine = 0 < 0.45 with sample_count >= 2):
  // MUST NOT poison the stored centroid or increment sample_count.
  const poisonedAttempt = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([0, 0, 1, 0])
  );
  assert.equal(poisonedAttempt.sample_count, 2, "outlier must not increment sample_count");
  const vAfterOutlier = readVec(poisonedAttempt.embedding);
  assert.deepEqual([...vAfterOutlier], [...v2], "outlier must not alter stored centroid");

  // Legitimate third sample (cosine >= 0.45, alpha = 1/3): blends smoothly and stays unit norm.
  const third = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([0.9, 0.4359, 0, 0])
  );
  assert.equal(third.sample_count, 3);
  const v3 = readVec(third.embedding);
  assert.ok(Math.abs(vecNorm(v3) - 1) < 1e-5);
});

test("upsertSpeakerProfile unit-normalizes inserts/re-enrolls, rejects NaN/zero vectors, handles antipodal cancellation, and trims name", () => {
  const { normalizeEmbedding } = require("../../src/helpers/speakerEmbeddings");
  assert.equal(normalizeEmbedding([]), null);
  assert.equal(normalizeEmbedding([0, 0, 0]), null);
  assert.equal(normalizeEmbedding([1e-12, 0, 0]), null);
  assert.equal(normalizeEmbedding([NaN, 1, 0]), null);
  assert.equal(normalizeEmbedding([Infinity, 1, 0]), null);
  const unitVec = normalizeEmbedding([3, 4, 0, 0]);
  assert.ok(unitVec instanceof Float32Array);
  assert.ok(Math.abs(unitVec[0] - 0.6) < 1e-6 && Math.abs(unitVec[1] - 0.8) < 1e-6);

  const manager = createProfileDbShim();

  // Invalid incoming vectors cannot insert a brand-new profile.
  assert.throws(
    () => manager.upsertSpeakerProfile("Bad", null, vecBuf([NaN, 1, 0, 0])),
    /Invalid speaker embedding/
  );
  assert.throws(
    () => manager.upsertSpeakerProfile("Zero", null, vecBuf([0, 0, 0, 0])),
    /Invalid speaker embedding/
  );

  // Initial INSERT saves unit-normalized embedding and trims name.
  const inserted = manager.upsertSpeakerProfile(
    "  Alice  ",
    "alice@example.com",
    vecBuf([3, 4, 0, 0])
  );
  assert.equal(inserted.display_name, "Alice");
  const insertedVec = readVec(inserted.embedding);
  assert.ok(Math.abs(vecNorm(insertedVec) - 1) < 1e-5);
  assert.ok(Math.abs(insertedVec[0] - 0.6) < 1e-6 && Math.abs(insertedVec[1] - 0.8) < 1e-6);

  // NaN / zero updates on existing profile skip embedding writes without poisoning or incrementing sample_count.
  const afterNaN = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([NaN, 1, 0, 0])
  );
  assert.equal(afterNaN.sample_count, 1);
  assert.deepEqual([...readVec(afterNaN.embedding)], [...insertedVec]);

  const afterZero = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([0, 0, 0, 0])
  );
  assert.equal(afterZero.sample_count, 1);
  assert.deepEqual([...readVec(afterZero.embedding)], [...insertedVec]);

  // Antipodal cancellation (alpha = 0.5 for sample_count = 1): keeps existing embedding & sample_count.
  const afterAntipodal = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([-3, -4, 0, 0])
  );
  assert.equal(afterAntipodal.sample_count, 1);
  assert.deepEqual([...readVec(afterAntipodal.embedding)], [...insertedVec]);

  // Stale-space re-enroll saves unit-normalized embedding and resets sample_count = 1.
  manager._rows[0].embedding_version = EMBEDDING_VERSION - 1;
  manager._rows[0].sample_count = 5;
  const reEnrolled = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([0, 0, 5, 12])
  );
  assert.equal(reEnrolled.sample_count, 1);
  assert.equal(reEnrolled.embedding_version, EMBEDDING_VERSION);
  const reVec = readVec(reEnrolled.embedding);
  assert.ok(Math.abs(vecNorm(reVec) - 1) < 1e-5);
  assert.ok(Math.abs(reVec[2] - 5 / 13) < 1e-6 && Math.abs(reVec[3] - 12 / 13) < 1e-6);
});

test("mid-meeting Label Speakers toggle ON starts liveSpeakerIdentifier", () => {
  const IPCHandlers = require("../../src/helpers/ipcHandlers");
  let startedCalls = 0;
  const instance = Object.assign(Object.create(IPCHandlers.prototype), {
    activeMeetingSpeakerConfig: { enabled: false, expectedCount: 2, auto: true },
    _applyLiveSpeakerLimit: () => {},
    _ensureLiveSpeakerIdentificationRunning: () => {
      startedCalls += 1;
    },
  });

  instance._setSessionSpeakerConfig({ enabled: false });
  assert.equal(startedCalls, 0);
  instance._setSessionSpeakerConfig({ enabled: true });
  assert.equal(startedCalls, 1);
});

test("startLiveSpeakerIdentification maps speechStartTime and speechEndTime through captureClock without collapsing", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const start = source.indexOf("const startLiveSpeakerIdentification =");
  const end = source.indexOf("const transcribeLocalMeetingChunk =", start);
  assert.ok(start >= 0 && end > start);

  const { createMeetingCaptureClock } = require("../../src/helpers/meetingCaptureClock");
  const clock = createMeetingCaptureClock();
  // First 1 s at t=100_000, then a 30 s gap, then 5 s at t=131_000.
  clock.append(Buffer.alloc(48000), 100_000);
  clock.append(Buffer.alloc(240000), 131_000);

  const sent = [];
  let onIdentified;
  const context = {
    createMeetingCaptureClock: () => clock,
    _meetingLiveSpeakerClock: null,
    meetingLiveSpeakerTarget: null,
    meetingLiveSpeakerActive: false,
    meetingLiveSpeakerState: null,
    meetingLiveSpeakerStartedAt: 100_000,
    meetingOneOnOneAttendee: null,
    isOneOnOneSession: () => false,
    bindOneOnOneAttendeeToSpeaker: () => {},
    meetingSpeakerIndexBase: 0,
    meetingReclusterTimer: null,
    stopLiveSpeakerIdentification: async () => {},
    supportsLiveSpeakerIdentification: () => true,
    resolveDiarizationEnabled: () => true,
    resolveSessionMaxSpeakers: () => 4,
    meetingConnectionOptions: {sessionId: "test"},
    meetingDiarizationStream: {},
    meetingClockByPcm: {get: () => clock},
    getLiveSpeakerProfiles: () => [],
    oldestPendingLocalSystemAudio: () => null,
    applyLiveIdentificationToRows: () => {},
    _syncAutoSpeakerDisplayCount: () => {},
    setInterval: () => 1,
    debugLogger: { warn() {} },
    liveSpeakerIdentifier: {
      isAvailable: () => true,
      start: async (cb) => {
        onIdentified = cb;
        return true;
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(
    `${source.slice(start, end)}; globalThis.startLive = startLiveSpeakerIdentification;`,
    context
  );

  const win = {
    isDestroyed: () => false,
    webContents: { send: (ch, payload) => sent.push({ ch, payload }) },
  };
  await context.startLive(win, "native");
  context.meetingLiveSpeakerStartedAt = {system:100_000};

  // Speech window at sample offsets [2.0s, 4.0s] (after the 30s gap -> epoch [132_000, 134_000]).
  onIdentified({
    cohort: "system",
    speakerId: "speaker_0",
    startTime: 1.5,
    endTime: 4.5,
    speechStartTime: 2.0,
    speechEndTime: 4.0,
  });

  assert.equal(sent.length, 1);
  const { payload } = sent[0];
  assert.equal(payload.startTime, 131_500);
  assert.equal(payload.endTime, 134_500);
  assert.equal(payload.speechStartTime, 132_000);
  assert.equal(payload.speechEndTime, 134_000);
  assert.ok(payload.speechEndTime > payload.speechStartTime);
});

test("mid-meeting Label Speakers toggle OFF discards active diarization spools immediately", () => {
  const IPCHandlers = require("../../src/helpers/ipcHandlers");
  let discarded = 0;
  let started = 0;
  const instance = Object.assign(Object.create(IPCHandlers.prototype), {
    activeMeetingSpeakerConfig: { enabled: true, expectedCount: 2, auto: true },
    _applyLiveSpeakerLimit: () => {},
    _discardMeetingDiarizationSpools: () => {
      discarded += 1;
    },
    _ensureLiveSpeakerIdentificationRunning: () => {
      started += 1;
    },
  });

  instance._setSessionSpeakerConfig({ enabled: false });
  assert.equal(discarded, 1);
  assert.equal(started, 0);
  instance._setSessionSpeakerConfig({ enabled: true });
  assert.equal(discarded, 1);
  assert.equal(started, 1);
});

for (const cloud of [false, true]) {
  for (const sharedMic of [false, true]) {
    test("attendee hints never enroll a voice, cloud=" + cloud + " shared=" + sharedMic, t => {
      const db = createDb(t);
      if (!db) return;
      const IPCHandlers = require("../../src/helpers/ipcHandlers");
      const instance = Object.assign(Object.create(IPCHandlers.prototype), {
        databaseManager: db,
        activeMeetingSpeakerConfig: {enabled:true,sharedMic},
        meetingCloudMode: cloud,
        _retroactiveMapping: () => assert.fail("no approved voice"),
      });
      const id = db.saveNote("Meeting", "", "meeting").note.id;
      const rows = [{id:"row",text:"hello",speaker:"speaker_1",speakerName:"My label",
        speakerLocked:true,speakerLockSource:"user",timestamp:0,endTimestamp:60}];
      db.updateNote(id, {participants:JSON.stringify([{displayName:"Someone",email:"a@example.com"}]),
        transcript: JSON.stringify({version:2,rows})});
      const before = db.getNote(id).transcript;
      instance._tryAutoLabelOneOnOne(id);
      assert.equal(db.getNote(id).transcript, before);
      assert.deepEqual(db.getSpeakerProfiles(true), []);
      assert.equal(db.db.prepare("SELECT count(*) AS n FROM speaker_profiles WHERE sample_count>0").get().n,0);
      assert.equal(db.db.prepare("SELECT count(*) AS n FROM speaker_mappings").get().n,0);
    });
  }
}

test("speaker correction and retroactive naming cannot use direct training paths", () => {
  const handlers = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  assert.doesNotMatch(handlers, /["'](?:set-speaker-mapping|remove-speaker-mapping|lock-live-meeting-segment)["']/);
  assert.doesNotMatch(handlers, /\.upsertSpeakerProfile\(|\.linkSpeakerProfile\(|_diarizationClusterDurationsByNote|allowOutlierOverride/);
  assert.match(handlers, /apply-speaker-correction/);
});
