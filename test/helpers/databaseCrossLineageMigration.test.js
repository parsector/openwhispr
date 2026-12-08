const test = require("node:test");
const assert = require("node:assert/strict");
const { createDb } = require("./harness/db");

const marker = (db) =>
  db.db
    .prepare("SELECT 1 FROM local_migration_markers WHERE name = ?")
    .get("calendar-login-account-attribution");
const receipt = (db, id) => db.db.prepare("SELECT * FROM note_reads WHERE note_id = ?").get(id);
const provenance = (db, id) =>
  db.db.prepare("SELECT * FROM note_routine_provenance WHERE note_id = ?").get(id);
function reopen(db) {
  db.db.close();
  db.initDatabase();
}

for (const lineage of ["fork-v7", "upstream-v7", "pre-v7", "failed-v6"]) {
  for (const ambiguous of [false, true]) {
    test(`${lineage} migration preserves reads/provenance and isolates ${ambiguous ? "ambiguous" : "owned"} calendar logins twice`, (t) => {
      const db = createDb(t);
      assert.ok(db, "cross-lineage migration requires a working native database");
      db.setActiveAccountId("account-a");
      const read = db.saveNote("Existing human note", "body").note;
      const unread = db.saveNote(
        "Routine output",
        "body",
        "personal",
        null,
        null,
        null,
        null,
        null,
        {
          unread: true,
          routineProvenance: { routineId: "routine-before-sync", routineName: "Daily brief" },
        }
      ).note;
      const originalRead = receipt(db, read.id);
      const originalProvenance = provenance(db, unread.id);
      db.setActiveAccountId(null);
      db.saveGoogleTokens({
        google_email: "calendar@example.test",
        access_token: "synthetic-access",
        refresh_token: "synthetic-refresh",
        expires_at: Date.now() + 3600000,
        scope: "calendar",
        account_id: null,
      });
      if (ambiguous)
        db.db
          .prepare("INSERT OR IGNORE INTO device_accounts (account_id) VALUES (?)")
          .run("account-b");
      db.db.exec("DELETE FROM local_migration_markers");
      if (lineage === "upstream-v7") {
        // Upstream v7 has already attributed its login, but has no fork receipts.
        db.db
          .prepare("UPDATE google_calendar_tokens SET account_id = ?, legacy_unattributed = 0")
          .run(ambiguous ? null : "account-a");
        if (ambiguous) db.db.exec("UPDATE google_calendar_tokens SET legacy_unattributed = 1");
        db.db.exec("DROP TABLE note_reads");
      } else {
        for (const table of ["google_calendar_tokens", "microsoft_calendar_tokens"]) {
          db.db.exec(`ALTER TABLE ${table} DROP COLUMN account_id`);
          db.db.exec(`ALTER TABLE ${table} DROP COLUMN legacy_unattributed`);
        }
      }
      db.db.pragma(`user_version = ${lineage === "failed-v6" ? 5 : lineage === "pre-v7" ? 6 : 7}`);
      const split = db._splitPrivateSpaceByAccount;
      if (lineage === "failed-v6")
        db._splitPrivateSpaceByAccount = () => {
          throw new Error("synthetic split failure");
        };
      reopen(db);
      if (lineage === "failed-v6") {
        assert.equal(db.db.pragma("user_version", { simple: true }), 5);
        assert.equal(marker(db), undefined);
        assert.deepEqual(db.getGoogleAccounts(), []);
        db._splitPrivateSpaceByAccount = split;
        reopen(db);
      }
      assert.ok(marker(db));
      assert.equal(db.db.pragma("user_version", { simple: true }), 7);
      if (lineage === "upstream-v7") assert.ok(receipt(db, read.id));
      else assert.deepEqual(receipt(db, read.id), originalRead);
      if (lineage !== "upstream-v7") assert.equal(receipt(db, unread.id), undefined);
      else assert.ok(receipt(db, unread.id), "upstream notes receive their one-time receipt seed");
      assert.deepEqual(provenance(db, unread.id), originalProvenance);
      const receipts = db.db.prepare("SELECT * FROM note_reads ORDER BY note_id").all();
      const newUnread = db.saveNote(
        "After migration",
        "body",
        "personal",
        null,
        null,
        null,
        null,
        null,
        { unread: true }
      ).note;
      for (let attempt = 0; attempt < 2; attempt++) {
        reopen(db);
        assert.deepEqual(
          db.db.prepare("SELECT * FROM note_reads ORDER BY note_id").all(),
          receipts
        );
        assert.equal(receipt(db, newUnread.id), undefined);
        assert.deepEqual(provenance(db, unread.id), originalProvenance);
        for (const account of [null, "account-b", "account-a"]) {
          db.setActiveAccountId(account);
          assert.equal(
            db.getGoogleAccounts().length,
            !ambiguous && account === "account-a" ? 1 : 0
          );
        }
      }
    });
  }
}
