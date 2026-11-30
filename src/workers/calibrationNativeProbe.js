// Packaging smoke test. Creates only an isolated fixture, using the packaged
// application writer and the worker's private read-only adapter.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { Worker, parentPort, workerData, isMainThread } = require("node:worker_threads");
const { openCalibrationReader } = require("../helpers/calibrationNativeReader");

async function probeReader() {
  let reader,
    timer,
    timerRan = false,
    error,
    value,
    diagnostics;
  try {
    reader = openCalibrationReader(workerData.filename, {
      flag: workerData.flag,
      deadlineNs: process.hrtime.bigint() + (workerData.cancel ? 15000n : 1000n) * 1000000n,
    });
    reader.pin();
    assert.equal(reader.readonly, true);
    assert.equal(reader.prepare("PRAGMA query_only").get().query_only, 1);
    assert.throws(() => reader.exec("UPDATE evidence SET value='forbidden'"), {
      sqliteCode: "SQLITE_READONLY",
    });
    reader.exec("PRAGMA query_only=OFF");
    assert.throws(() => reader.exec("UPDATE evidence SET value='forbidden'"), {
      sqliteCode: "SQLITE_READONLY",
    });
    reader.exec("PRAGMA query_only=ON");
    parentPort.postMessage({ type: "pinned" });
    await once(parentPort, "message");
    value = reader.prepare("SELECT value FROM evidence").get().value;
    timer = setTimeout(() => {
      timerRan = true;
    }, 1);
    parentPort.postMessage({ type: "scanning" });
    reader
      .prepare(
        "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000000000) SELECT sum(x) FROM n"
      )
      .get();
  } catch (cause) {
    error = { code: cause.code, sqliteCode: cause.sqliteCode, message: cause.message };
  } finally {
    clearTimeout(timer);
    diagnostics = reader?.close();
    parentPort.postMessage({
      type: "closed",
      error,
      value,
      timerRan,
      diagnostics,
      open: reader?.open,
    });
    parentPort.close();
  }
}

async function run() {
  assert.ok(process.versions.electron, "packaged proof must run in Electron");
  const SQLite = require("better-sqlite3");
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-d8-packaged-"));
  const filename = path.join(
    directory,
    process.platform === "win32" ? "Grüße # %.db" : "Grüße # ? %.db"
  );
  const writer = new SQLite(filename, {
    nativeBinding: require("../helpers/calibrationNativeReader").bindingPath(),
  });
  const measurements = [];
  let worker, cancelTimer;
  try {
    assert.equal(writer.pragma("journal_mode=WAL", { simple: true }), "wal");
    writer.pragma("wal_autocheckpoint=0");
    writer.exec("CREATE TABLE evidence(value TEXT); INSERT INTO evidence VALUES('old')");
    for (const cancel of [false, true]) {
      writer.exec("UPDATE evidence SET value='old'");
      const flag = new SharedArrayBuffer(4);
      worker = new Worker(__filename, { workerData: { filename, flag, cancel } });
      const closed = new Promise((resolve, reject) => {
        let result;
        worker.on("error", reject);
        worker.on("message", (message) => {
          try {
            if (message.type === "pinned") {
              writer.exec("UPDATE evidence SET value='new'");
              const checkpoint = writer.pragma("wal_checkpoint(PASSIVE)")[0];
              assert.ok(checkpoint.log > checkpoint.checkpointed, JSON.stringify(checkpoint));
              worker.postMessage("continue");
            } else if (message.type === "scanning" && cancel) {
              cancelTimer = setTimeout(() => Atomics.store(new Int32Array(flag), 0, 1), 50);
            } else if (message.type === "closed") result = message;
          } catch (cause) {
            reject(cause);
          }
        });
        worker.once("exit", (code) => {
          if (code || !result)
            reject(new Error(`Native probe exited without close acknowledgement (${code})`));
          else resolve(result);
        });
      });
      const result = await closed;
      clearTimeout(cancelTimer);
      assert.equal(
        result.error?.code,
        cancel ? "calibration_cancelled" : "calibration_preparation_timeout",
        JSON.stringify(result)
      );
      assert.equal(result.error.sqliteCode, "SQLITE_INTERRUPT");
      assert.equal(result.value, "old");
      assert.equal(result.timerRan, false);
      assert.equal(result.open, false);
      assert.ok(result.diagnostics.abortToCloseMs < 250, JSON.stringify(result));
      assert.equal(writer.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
      measurements.push({ cancel, ...result.diagnostics });
    }
    const reopened = openCalibrationReader(filename);
    try {
      reopened.pin();
      assert.equal(reopened.prepare("SELECT value FROM evidence").get().value, "new");
    } finally {
      reopened.close();
    }
    console.log(
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        electron: process.versions.electron,
        measurements,
      })
    );
  } finally {
    clearTimeout(cancelTimer);
    await worker?.terminate();
    writer.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (!isMainThread && workerData?.filename)
  probeReader().catch((error) => {
    throw error;
  });
module.exports = { run };
