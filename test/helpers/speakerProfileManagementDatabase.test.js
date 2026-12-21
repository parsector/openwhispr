const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./harness/db");
const {
  previewPersonAction,
  applyPersonAction,
  undoPersonAction,
} = require("../../src/helpers/peopleActions");
const { readTranscriptDocument } = require("../../src/helpers/transcriptDocument");
const customVoice = (values) => Buffer.from(new Float32Array(values).buffer);

test("_findSpeakerProfile avoids guessing among multiple distinct-email profiles with the same name", (t) => {
  const mgr = createDb(t);
  if (!mgr) return;
  const alexA = mgr.upsertSpeakerProfile("Alex", "alex@alpha.com", customVoice([1, 0, 0, 0]));
  assert.equal(mgr._findSpeakerProfile("Alex", null, null)?.id, alexA.id);

  const alexB = mgr.upsertSpeakerProfile("Alex", "alex@beta.com", customVoice([0, 1, 0, 0]));
  assert.notEqual(alexA.id, alexB.id);
  // Ambiguous email-less lookup must return null rather than guessing.
  assert.equal(mgr._findSpeakerProfile("Alex", null, null), null);

  // An email-less profile with the same name is returned unambiguously.
  const alexNoEmail = mgr.upsertSpeakerProfile("Alex", null, customVoice([0, 0, 1, 0]));
  assert.equal(alexNoEmail.email, null);
  assert.equal(mgr._findSpeakerProfile("Alex", null, null)?.id, alexNoEmail.id);
});

test("a human label shared by two people links only when the email disambiguates it", (t) => {
  const mgr = createDb(t);
  if (!mgr) return;
  const { applySpeakerCorrection } = require("../../src/helpers/speakerCorrectionTransaction");
  mgr.createNamedSpeakerProfile("Alex", "alex@alpha.com");
  const second = mgr.createNamedSpeakerProfile("Alex", "alex@beta.com");
  const noteId = mgr.saveNote("Interview", "", "meeting").note.id;
  const rows = [{ id: "a", speaker: "speaker_1", text: "Hello." }];
  mgr.updateNote(noteId, { transcript: JSON.stringify({ version: 2, rows }) });
  const selection = { type: "apply", noteId, scope: "row", rowIds: ["a"], name: "Alex" };
  const label = applySpeakerCorrection(mgr, null, { ...selection, id: "first" });
  assert.equal(label.success, true);
  assert.equal(label.rows[0].speakerName, "Alex");
  assert.equal(label.rows[0].suggestedProfileId, undefined);
  const identified = applySpeakerCorrection(mgr, null, {
    ...selection,
    id: "second",
    email: "Alex@Beta.com",
  });
  assert.equal(identified.success, true);
  assert.equal(identified.rows[0].suggestedProfileId, second.id);
  assert.equal(mgr.db.prepare("SELECT count(*) AS n FROM speaker_profiles").get().n, 2);
  assert.deepEqual(mgr.getSpeakerProfiles(true), []);
});

test("email collisions cannot merge profiles or change voice data, even with an explicit id", (t) => {
  const mgr = createDb(t);
  if (!mgr) return;
  const first = mgr.upsertSpeakerProfile("Alex", "alex@alpha.com", customVoice([1, 0]));
  const second = mgr.upsertSpeakerProfile("Alex", "alex@beta.com", customVoice([0, 1]));
  const snapshots = () => mgr.db.prepare("SELECT * FROM speaker_profiles ORDER BY id").all();
  const before = snapshots();
  assert.throws(() => mgr.attachEmailToProfile(first.id, " Alex@Beta.com "), /different speaker/);
  assert.throws(
    () => mgr.upsertSpeakerProfile("Other", second.email, customVoice([0, 1]), first.id),
    /different speaker/
  );
  assert.deepEqual(snapshots(), before);
  assert.equal(mgr.attachEmailToProfile(first.id, null).email, null);
  assert.equal(mgr._findSpeakerProfile("Alex", "alex@beta.com")?.id, second.id);
  assert.deepEqual(mgr.getSpeakerProfiles(true), []);
});

for (const method of [
  "renameSpeakerProfile",
  "deleteSpeakerProfile",
  "mergeSpeakerProfilesById",
  "mergeNoteSpeakers",
  "_updateProfileMappingNames",
]) {
  test("no direct bypass of People transactions via " + method, (t) => {
    const mgr = createDb(t);
    if (!mgr) return;
    assert.equal(typeof mgr[method], "undefined");
  });
}

for (const type of ["rename", "merge", "delete"]) {
  test("People " + type + " respects v2 locks, transcript ownership and soft deletion", (t) => {
    const mgr = createDb(t);
    if (!mgr) return;
    const db = mgr.db;
    const old = mgr.upsertSpeakerProfile("Alex", "alex@alpha.com", customVoice([1, 0]));
    const other = mgr.upsertSpeakerProfile("Sam", "sam@beta.com", customVoice([-1, 0]));
    const makeNote = (profile) => {
      const id = mgr.saveNote("Call", "", "meeting").note.id;
      const transcript = JSON.stringify({
        version: 2,
        unknownNumberHighWater: 8,
        rows: [
          {
            id: "turn",
            text: "Hello",
            speaker: "speaker_0",
            speakerName: profile.display_name,
            speakerLocked: true,
            speakerLockSource: "user",
          },
        ],
      });
      mgr.updateNote(id, { transcript });
      mgr.setSpeakerMapping(id, "speaker_0", profile.id, profile.display_name);
      db.prepare("UPDATE notes SET sync_status='synced' WHERE id=?").run(id);
      return id;
    };
    const active = makeNote(old);
    const unrelated = makeNote(other);
    const trashed = makeNote(old);
    db.prepare("UPDATE notes SET deleted_at=CURRENT_TIMESTAMP WHERE id=?").run(trashed);
    const read = (id) => db.prepare("SELECT transcript,sync_status FROM notes WHERE id=?").get(id);
    const beforeUnrelated = read(unrelated);
    const profile = () =>
      db.prepare("SELECT embedding, sample_count FROM speaker_profiles WHERE id=?").get(other.id);
    const beforeProfile = profile();
    const request = {
      type,
      profileId: old.id,
      ...(type === "merge"
        ? { survivorId: other.id }
        : type === "rename"
          ? { name: "Alexandra" }
          : {}),
    };
    assert.equal(previewPersonAction(mgr, request).noteCount, 2);
    const result = applyPersonAction(mgr, request);
    assert.equal(result.success, true);
    // The fork removes identity data locally. Only an edit queues a sync.
    assert.equal(read(active).sync_status, type === "delete" ? "synced" : "pending");
    const updated = readTranscriptDocument(read(active).transcript).rows[0];
    assert.equal(updated.text, "Hello");
    assert.deepEqual(read(unrelated), beforeUnrelated);
    assert.ok(db.prepare("SELECT deleted_at FROM notes WHERE id=?").get(trashed).deleted_at);
    assert.equal(
      readTranscriptDocument(read(trashed).transcript).rows[0].speakerName,
      updated.speakerName
    );
    assert.deepEqual(profile(), beforeProfile, "no blending of unrelated or antipodal voices");
    assert.deepEqual(mgr.getSpeakerProfiles(true), []);
    if (type === "delete") {
      assert.equal(db.prepare("SELECT id FROM speaker_profiles WHERE id=?").get(old.id), undefined);
      assert.notEqual(updated.speakerName, "Alex");
    } else {
      assert.equal(updated.speakerLocked, true);
      assert.equal(updated.speakerName, type === "rename" ? "Alexandra" : "Sam");
      assert.equal(undoPersonAction(mgr, result.id).success, true);
      assert.equal(readTranscriptDocument(read(active).transcript).rows[0].speakerName, "Alex");
    }
  });
}
