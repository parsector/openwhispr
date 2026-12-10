const createTempDir = require("../lib/tempDir");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

test("commitment schema survives repeated initialization", (t) => {
  const directory = createTempDir(path.join(os.tmpdir(), "openwhispr-commitments-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return { app: { getPath: () => directory, isReady: () => false } };
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => { Module._load = originalLoad; });
  delete require.cache[require.resolve("../../src/helpers/database.js")];
  const DatabaseManager = require("../../src/helpers/database.js");
  let first;
  try { first = new DatabaseManager(); }
  catch (error) {
    if (/NODE_MODULE_VERSION|Could not locate the bindings file/.test(String(error))) {
      t.skip("better-sqlite3 binding unavailable");
      return;
    }
    throw error;
  }
  const names = ["commitments", "commitment_mentions", "commitment_proposals"];
  for (const name of names) {
    assert.equal(first.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(name).n, 1);
  }
  const snoozeColumn = first.db.prepare("PRAGMA table_info(commitments)").all()
    .find((column) => column.name === "snoozed_until");
  assert.equal(snoozeColumn.type, "TEXT");
  assert.equal(snoozeColumn.notnull, 0);
  const seenColumn = first.db.prepare("PRAGMA table_info(commitments)").all()
    .find((column) => column.name === "seen_at");
  assert.equal(seenColumn.type, "TEXT");
  assert.equal(seenColumn.notnull, 0);
  first.db.close();
  const second = new DatabaseManager();
  t.after(() => second.db.close());
  for (const name of names) {
    assert.equal(second.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name=?").get(name).n, 1);
  }
});

test("legacy commitments gain columns and backfill seen_at once without changing user_version", (t) => {
  const directory = createTempDir(path.join(os.tmpdir(), "openwhispr-commitments-migrate-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") return { app: { getPath: () => directory, isReady: () => false } };
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => { Module._load = originalLoad; });
  delete require.cache[require.resolve("../../src/helpers/database.js")];
  const DatabaseManager = require("../../src/helpers/database.js");
  const { CommitmentStore } = require("../../src/helpers/commitments/store.js");
  const first = new DatabaseManager();
  const row = new CommitmentStore(first).create({ text: "Existing meeting todo" });
  const legacyNullDates = ["open", "proposed", "completed", "rejected"].map((status) => {
    const legacy = new CommitmentStore(first).create({ text: `Undated legacy ${status}`, status });
    first.db.prepare("UPDATE commitments SET created_at=NULL WHERE id=?").run(legacy.id);
    return legacy.id;
  });
  const before = first.db.pragma("user_version", { simple: true });
  const columns = first.db.prepare("PRAGMA table_info(commitments)").all()
    .map((column) => column.name).filter((name) => !["source", "source_agent", "agent_job_id", "snoozed_until", "seen_at"].includes(name));
  first.db.exec(`CREATE TABLE commitments_legacy AS SELECT ${columns.join(",")} FROM commitments;
    DROP TABLE commitments; ALTER TABLE commitments_legacy RENAME TO commitments;`);
  first.db.close();
  const migrationStarted = Date.now();
  const second = new DatabaseManager();
  assert.equal(second.db.pragma("user_version", { simple: true }), before);
  assert.equal(new CommitmentStore(second).get(row.id).source, "meeting");
  assert.equal(new CommitmentStore(second).get(row.id).source_agent, null);
  assert.equal(new CommitmentStore(second).get(row.id).agent_job_id, null);
  assert.equal(new CommitmentStore(second).get(row.id).snoozed_until, null);
  const { isUnread } = require("../../src/helpers/commitments/unread");
  assert.equal(new CommitmentStore(second).get(row.id).seen_at, row.created_at);
  assert.equal(isUnread(new CommitmentStore(second).get(row.id)), false);
  for (const id of legacyNullDates) {
    const migrated = new CommitmentStore(second).get(id);
    assert.ok(migrated.seen_at, `legacy ${migrated.status} gains a read receipt`);
    assert.ok(Date.parse(migrated.seen_at) >= migrationStarted);
    assert.ok(Date.parse(migrated.seen_at) <= Date.now());
    assert.equal(isUnread(migrated), false);
  }
  const backfilled = legacyNullDates.map((id) => new CommitmentStore(second).get(id).seen_at);
  const unseen = new CommitmentStore(second).create({ text: "New after migration" });
  assert.ok(second.db.prepare("PRAGMA table_info(commitments)").all().some((column) => column.name === "agent_job_id"));
  const linked = new CommitmentStore(second).setAgentJob(row.id, "job-123");
  assert.equal(linked.agent_job_id, "job-123");
  assert.equal(linked.status, "open");
  second.db.close();
  const third = new DatabaseManager();
  t.after(() => third.db.close());
  assert.equal(new CommitmentStore(third).get(row.id).agent_job_id, "job-123");
  assert.equal(new CommitmentStore(third).get(row.id).snoozed_until, null);
  assert.equal(new CommitmentStore(third).get(row.id).seen_at, row.created_at);
  assert.equal(new CommitmentStore(third).get(unseen.id).seen_at, null);
  assert.equal(isUnread(new CommitmentStore(third).get(unseen.id)), true);
  assert.deepEqual(legacyNullDates.map((id) => new CommitmentStore(third).get(id).seen_at), backfilled);
});
