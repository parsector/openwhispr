const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { fixture } = require("../lib/calibrationLivenessFixture");

test.before(() => require("../../scripts/build-calibration-sqlite").build({ runtime: "node" }));

async function assertAdmission({ releaseAfterMs, remainingBudgetMs } = {}) {
  const f = await fixture(34, 0);
  let worker, release;
  try {
    // The writer is a separate connection from the preparation reader. Exclusive
    // WAL locking makes contention deterministic; ordinary WAL writes allow reads.
    f.database.db.pragma("locking_mode=EXCLUSIVE");
    f.database.db.exec("BEGIN EXCLUSIVE; UPDATE notes SET title='Committed after lock'");
    const key = f.store.encryption.getWorkerKey();
    try {
      worker = new Worker(path.join(__dirname, "../lib/calibrationReadonlyWorker.js"), {
        execArgv: [],
        workerData: {
          databasePath: f.database.db.name,
          activeAccountId: f.database.activeAccountId,
          root: f.store.root,
          now: f.store.now(),
          key,
          remainingBudgetMs,
        },
      });
    } finally {
      key.fill(0);
    }
    let lockObserved = false;
    const preparation = new Promise((resolve, reject) => {
      worker.on("error", reject);
      worker.on("exit", (code) => reject(Error(`Preparation worker exited early (${code})`)));
      worker.on("message", (message) => {
        if (message.type === "locked") {
          lockObserved = true;
          assert.match(message.sqliteCode, /^SQLITE_(BUSY|LOCKED)/);
          if (releaseAfterMs)
            release = setTimeout(() => {
              try {
                f.database.db.exec("COMMIT");
                f.database.db.pragma("locking_mode=NORMAL");
                f.database.db.prepare("SELECT id FROM notes LIMIT 1").get();
              } catch (error) {
                reject(error);
              }
            }, releaseAfterMs);
        } else if (message.type === "prepared") resolve(message);
        else if (message.type === "failed") reject(Object.assign(Error(message.message), message));
      });
    });
    if (!releaseAfterMs) {
      await assert.rejects(preparation, (error) => {
        if (remainingBudgetMs) {
          assert.equal(error.code, "calibration_preparation_timeout");
          assert.ok(error.elapsedMs >= remainingBudgetMs - 5, JSON.stringify(error));
          // Allow scheduling/close overhead, but less than one native busy wait.
          assert.ok(error.elapsedMs < remainingBudgetMs + 50, JSON.stringify(error));
        } else {
          assert.equal(error.code, "calibration_db_busy");
          assert.match(error.sqliteCode, /^SQLITE_(BUSY|LOCKED)/);
          assert.equal(error.retryable, true);
          assert.ok(error.elapsedMs >= 1950 && error.elapsedMs < 2250, JSON.stringify(error));
        }
        assert.equal(error.preparation.databaseCopyBytes, 0);
        console.log(JSON.stringify({ test: "lock-refusal", ...error }));
        return true;
      });
      assert.equal(lockObserved, true);
      return;
    }
    const prepared = await preparation;
    assert.equal(lockObserved, true, "the second connection must actually block the reader");
    assert.ok(prepared.elapsedMs >= releaseAfterMs, String(prepared.elapsedMs));
    assert.equal(prepared.rows, 1);
    assert.equal(prepared.preparation.databaseCopyBytes, 0);
    assert.ok(prepared.preparation.connectionClosedMonotonicMs > 0);
    assert.match(prepared.fingerprints.referenceEvidence, /^[a-f0-9]{64}$/);
    assert.equal(f.database.db.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    console.log(JSON.stringify({ test: "lock-admitted", releaseAfterMs, ...prepared }));
  } finally {
    clearTimeout(release);
    await worker?.terminate();
    if (f.database.db.inTransaction) f.database.db.exec("ROLLBACK");
    f.close();
  }
}

test("D8 preparation waits for a 150 ms transient write lock on the live WAL database", () =>
  assertAdmission({ releaseAfterMs: 150 }));
test("D8 preparation reports an exhausted lock wait honestly on the live WAL database", () =>
  assertAdmission());
test("D8 lock retries stop at the remaining overall run deadline", () =>
  // Simulate a run with only 180 ms of its existing 15 s budget left. The real
  // exclusive WAL lock stays held until the worker has refused and closed.
  assertAdmission({ remainingBudgetMs: 180 }));
