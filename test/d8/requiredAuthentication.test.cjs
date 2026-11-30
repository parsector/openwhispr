const test = require("node:test");
const assert = require("node:assert/strict");
const { fixture } = require("../lib/calibrationLivenessFixture");

test("D8 suppression-only approvals never fetch ciphertext", async () => {
  const f = await fixture(340, 3);
  try {
    f.database.db.exec("UPDATE voice_exemplar_audio SET valid=0");
    f.database.db
      .prepare("UPDATE voice_exemplar_audio SET ciphertext=zeroblob(?) WHERE id='approval-0'")
      .run(32 * 1024 * 1024 + 1);
    f.database.db.pragma("wal_checkpoint(TRUNCATE)");
    const prepared =
      await require("../../src/helpers/calibrationPreparation").prepareCalibrationInputs({
        databasePath: f.database.db.name,
        activeAccountId: f.database.activeAccountId,
        scope: { kind: "all" },
        budget: { notes: 1, rows: 1 },
        store: f.store,
      });
    assert.equal(prepared.preparation.ciphertextBytesFetched, 0);
    assert.equal(prepared.preparation.distinctVerifications, 0);
    assert.equal(prepared.preparation.suppressionEntries, 3);
    assert.equal(prepared.collected.rows.length, 1);
    assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
  } finally {
    f.close();
  }
});
