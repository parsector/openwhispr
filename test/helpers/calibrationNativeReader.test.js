const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const createTempDir = require("../lib/tempDir");
const { Worker } = require("node:worker_threads");
const SQLite = require("better-sqlite3");
const { openCalibrationReader: openReader } = require("../../src/helpers/calibrationNativeReader");
const nativeBinding = path.resolve(
  __dirname,
  "../../resources/bin/calibration-sqlite/node",
  process.arch,
  "better_sqlite3.node"
);
const openCalibrationReader = (filename, options) =>
  openReader(filename, { nativeBinding, ...options });

// This fixture requires the native capability. A fresh test checkout builds
// it for its Node ABI; an unavailable compiler is a failure, never a skip.
test.before(() => require("../../scripts/build-calibration-sqlite").build({ runtime: "node" }));

function fixture() {
  const directory = createTempDir("d8-native-");
  const filename = path.join(
    directory,
    process.platform === "win32" ? "Grüße # %.db" : "Grüße # ? %.db"
  );
  const writer = new SQLite(filename, { nativeBinding });
  writer.pragma("journal_mode=WAL");
  writer.pragma("wal_autocheckpoint=0");
  writer.exec(
    "CREATE TABLE evidence(id INTEGER PRIMARY KEY, value); INSERT INTO evidence VALUES(1, 'old')"
  );
  return {
    writer,
    filename,
    close() {
      writer.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

// The recursive CTE never enters JS and would run for hours without the hook.
const scan =
  "WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000000000000) SELECT sum(x) FROM n";

test("D8 readonly open cannot create mutate migrate or recover", () => {
  const f = fixture();
  let reader;
  try {
    assert.throws(() => openCalibrationReader(`${f.filename}.missing`), {
      code: "calibration_db_unavailable",
    });
    assert.equal(fs.existsSync(`${f.filename}.missing`), false);
    const original = fs.readFileSync(f.filename);
    reader = openCalibrationReader(f.filename);
    assert.equal(reader.readonly, true);
    reader.pin();
    assert.throws(() => reader.exec("CREATE TABLE forbidden(id)"), {
      code: "calibration_db_readonly_unavailable",
      sqliteCode: "SQLITE_READONLY",
    });
    assert.throws(() => reader.exec("UPDATE evidence SET value='forbidden'"), {
      code: "calibration_db_readonly_unavailable",
      sqliteCode: "SQLITE_READONLY",
    });
    // Also prove native READONLY: query_only alone would mask a writable open.
    reader.exec("PRAGMA query_only=OFF");
    assert.throws(() => reader.exec("UPDATE evidence SET value='forbidden'"), {
      code: "calibration_db_readonly_unavailable",
      sqliteCode: "SQLITE_READONLY",
    });
    reader.exec("PRAGMA query_only=ON");
    assert.equal(f.writer.prepare("SELECT value FROM evidence").get().value, "old");
    reader.close();
    assert.equal(reader.open, false);
    assert.deepEqual(fs.readFileSync(f.filename), original);
  } finally {
    reader?.close();
    f.close();
  }
});

test("D8 an unguarded adapter is not reported as database damage", () => {
  const f = fixture();
  try {
    assert.throws(
      () =>
        openCalibrationReader(f.filename, {
          nativeBinding: path.join(
            path.dirname(require.resolve("better-sqlite3/package.json")),
            "build/Release/better_sqlite3.node"
          ),
        }),
      {
        code: "calibration_db_adapter_unavailable",
        retryable: false,
        message:
          /guarded database reader is missing or could not load; reinstall or rebuild the app/,
      }
    );
    assert.equal(f.writer.prepare("SELECT value FROM evidence").get().value, "old");
  } finally {
    f.close();
  }
});

for (const state of ["missing", "unloadable"]) {
  test(`D8 a ${state} guarded adapter reports a build fault without opening the database`, () => {
    const directory = createTempDir("d8-adapter-");
    const nativeBinding = path.join(directory, "better_sqlite3.node");
    if (state === "unloadable") fs.writeFileSync(nativeBinding, "not a native library");
    const filename = path.join(directory, "must-not-be-created.db");
    try {
      assert.throws(() => openCalibrationReader(filename, { nativeBinding }), {
        code: "calibration_db_adapter_unavailable",
        retryable: false,
        sqliteCode: undefined,
        message:
          /guarded database reader is missing or could not load; reinstall or rebuild the app/,
      });
      assert.equal(fs.existsSync(filename), false);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test("D8 genuine database corruption refuses immediately without retry or writes", (t) => {
  const directory = createTempDir("d8-corrupt-");
  const filename = path.join(directory, "corrupt.db");
  const writer = new SQLite(filename, { nativeBinding });
  writer.pragma("journal_mode=WAL");
  writer.exec("CREATE TABLE evidence(id); INSERT INTO evidence VALUES(1)");
  writer.close();
  const bytes = fs.readFileSync(filename);
  bytes[100] = 0; // Invalid sqlite_schema b-tree page type, with an intact SQLite file header.
  fs.writeFileSync(filename, bytes);
  let reader,
    schemaReads = 0;
  const prepare = SQLite.prototype.prepare;
  t.mock.method(SQLite.prototype, "prepare", function (sql, ...args) {
    if (sql === "SELECT rootpage FROM sqlite_schema LIMIT 1") schemaReads++;
    return prepare.call(this, sql, ...args);
  });
  try {
    const started = performance.now();
    assert.throws(
      () => {
        reader = openCalibrationReader(filename);
        reader.pin();
      },
      { code: "calibration_db_unavailable", sqliteCode: "SQLITE_CORRUPT", retryable: false }
    );
    assert.equal(schemaReads, 1, "a corruption verdict must never be retried");
    assert.ok(performance.now() - started < 250, "corruption must refuse without a lock wait");
    reader?.close();
    assert.deepEqual(fs.readFileSync(filename), bytes);
  } finally {
    reader?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("D8 preparation deadline interrupts a synchronous SQL scan", () => {
  const f = fixture();
  let reader;
  try {
    reader = openCalibrationReader(f.filename, {
      deadlineNs: process.hrtime.bigint() + 150n * 1000000n,
    });
    reader.pin();
    let timerRan = false;
    const timer = setTimeout(() => {
      timerRan = true;
    }, 1);
    try {
      assert.throws(() => reader.prepare(scan).get(), {
        code: "calibration_preparation_timeout",
        sqliteCode: "SQLITE_INTERRUPT",
      });
      assert.equal(timerRan, false, "the deadline must interrupt before any event-loop yield");
    } finally {
      clearTimeout(timer);
    }
    const diagnostics = reader.close();
    assert.ok(diagnostics.abortToCloseMs < 250, JSON.stringify(diagnostics));
    assert.equal(reader.open, false);
    f.writer.prepare("UPDATE evidence SET value='after-close'").run();
    assert.equal(f.writer.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    console.log(JSON.stringify({ test: "native-deadline", ...diagnostics }));
  } finally {
    reader?.close();
    f.close();
  }
});

test("D8 shared cancellation interrupts native SQL before worker messages can run", async () => {
  const f = fixture();
  const flag = new SharedArrayBuffer(4);
  let reader, canceller;
  try {
    reader = openCalibrationReader(f.filename, { flag });
    reader.pin();
    canceller = new Worker(
      "const {workerData, parentPort}=require('node:worker_threads'); parentPort.postMessage('ready'); setTimeout(()=>Atomics.store(new Int32Array(workerData),0,1),100);",
      { eval: true, workerData: flag }
    );
    await new Promise((resolve, reject) => {
      canceller.once("message", resolve);
      canceller.once("error", reject);
    });
    assert.throws(() => reader.prepare(scan).get(), {
      code: "calibration_cancelled",
      sqliteCode: "SQLITE_INTERRUPT",
    });
    const diagnostics = reader.close();
    assert.ok(diagnostics.abortToCloseMs < 250, JSON.stringify(diagnostics));
    assert.equal(f.writer.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
  } finally {
    reader?.close();
    await canceller?.terminate();
    f.close();
  }
});

test("D8 real schema read pins one generation until the reader closes", () => {
  const f = fixture();
  let reader;
  try {
    reader = openCalibrationReader(f.filename);
    reader.pin();
    f.writer.prepare("UPDATE evidence SET value='new'").run();
    assert.equal(reader.prepare("SELECT value FROM evidence").get().value, "old");
    assert.equal(
      f.writer.pragma("wal_checkpoint(PASSIVE)")[0].checkpointed <
        f.writer.pragma("wal_checkpoint(PASSIVE)")[0].log,
      true
    );
    reader.close();
    assert.equal(f.writer.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    reader = openCalibrationReader(f.filename);
    reader.pin();
    assert.equal(reader.prepare("SELECT value FROM evidence").get().value, "new");
  } finally {
    reader?.close();
    f.close();
  }
});

test("D8 WAL pressure abort releases the snapshot mid preparation", async () => {
  const f = fixture();
  let reader, writer;
  try {
    reader = openCalibrationReader(f.filename);
    reader.pin();
    writer = new Worker(
      `
      const {workerData, parentPort}=require('node:worker_threads');
      const SQLite=require(workerData.sqlite);
      const db=new SQLite(workerData.filename, {nativeBinding:workerData.nativeBinding});
      db.pragma('wal_autocheckpoint=0');
      parentPort.postMessage('ready');
      parentPort.once('message',()=>{
        db.exec('INSERT INTO evidence(value) VALUES(zeroblob(65*1024*1024))');
        db.close();
        parentPort.close();
      });
    `,
      {
        eval: true,
        workerData: {
          filename: f.filename,
          sqlite: require.resolve("better-sqlite3"),
          nativeBinding,
        },
      }
    );
    await new Promise((resolve, reject) => {
      writer.once("message", resolve);
      writer.once("error", reject);
    });
    writer.postMessage("write");
    assert.throws(() => reader.prepare(scan).get(), {
      code: "calibration_wal_pressure",
      sqliteCode: "SQLITE_INTERRUPT",
    });
    const diagnostics = reader.close();
    assert.ok(diagnostics.walObservedGrowthBytes >= 64 * 1024 * 1024, JSON.stringify(diagnostics));
    assert.ok(diagnostics.abortToCloseMs < 250, JSON.stringify(diagnostics));
    await new Promise((resolve, reject) => {
      writer.once("exit", resolve);
      writer.once("error", reject);
    });
    assert.equal(f.writer.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    console.log(JSON.stringify({ test: "native-WAL-growth", ...diagnostics }));
  } finally {
    reader?.close();
    await writer?.terminate();
    f.close();
  }
});

test("D8 pre-existing absolute WAL pressure refuses pinning", () => {
  const f = fixture();
  let reader;
  try {
    f.writer.exec("INSERT INTO evidence(value) VALUES(zeroblob(129*1024*1024))");
    reader = openCalibrationReader(f.filename);
    assert.throws(() => reader.pin(), { code: "calibration_wal_pressure" });
    const diagnostics = reader.close();
    assert.ok(diagnostics.walBaselineBytes > 128 * 1024 * 1024);
    assert.equal(diagnostics.walObservedGrowthBytes, 0);
    assert.equal(f.writer.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
  } finally {
    reader?.close();
    f.close();
  }
});

test("D8 replaced WAL invalidates the monitor without resetting its baseline", () => {
  const f = fixture();
  let reader;
  try {
    reader = openCalibrationReader(f.filename);
    reader.pin();
    // Mutate only the monitor's sidecar name in this isolated fixture. Existing
    // reader/writer descriptors remain open until both connections close.
    fs.renameSync(`${f.filename}-wal`, `${f.filename}-held-wal`);
    fs.writeFileSync(`${f.filename}-wal`, Buffer.alloc(32));
    assert.throws(() => reader.check(), { code: "calibration_wal_monitor_invalidated" });
    assert.ok(reader.close().abortToCloseMs < 250);
  } finally {
    reader?.close();
    f.close();
  }
});

test("D8 live database busy beyond reader timeout fails without fallback", () => {
  const f = fixture();
  let reader;
  try {
    f.writer.pragma("journal_mode=DELETE");
    f.writer.exec("BEGIN EXCLUSIVE");
    const start = performance.now();
    reader = openCalibrationReader(f.filename);
    assert.throws(() => reader.pin(), { code: "calibration_db_busy", sqliteCode: "SQLITE_BUSY" });
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs >= 1950 && elapsedMs < 2250, String(elapsedMs));
    console.log(JSON.stringify({ test: "native-lock-exhaustion", elapsedMs }));
    reader.close();
    f.writer.exec("ROLLBACK");
  } finally {
    reader?.close();
    f.close();
  }
});

test("D8 native pin deadline remains fixed without event-loop progress", () => {
  const f = fixture();
  let reader;
  try {
    reader = openCalibrationReader(f.filename);
    const start = performance.now();
    reader.pin();
    assert.throws(() => reader.prepare(scan).get(), {
      code: "calibration_preparation_timeout",
      sqliteCode: "SQLITE_INTERRUPT",
    });
    const elapsedMs = performance.now() - start;
    assert.ok(elapsedMs >= 4900 && elapsedMs < 5250, String(elapsedMs));
    const diagnostics = reader.close();
    assert.ok(diagnostics.abortToCloseMs < 250, JSON.stringify(diagnostics));
    assert.equal(f.writer.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
    console.log(JSON.stringify({ test: "native-pin-deadline", elapsedMs, ...diagnostics }));
  } finally {
    reader?.close();
    f.close();
  }
});

test("D8 lock retries cannot extend the surviving pin deadline", (t) => {
  const f = fixture();
  let reader;
  const exec = SQLite.prototype.exec;
  try {
    f.writer.pragma("locking_mode=EXCLUSIVE");
    f.writer.exec("BEGIN EXCLUSIVE; UPDATE evidence SET value='locked'");
    reader = openCalibrationReader(f.filename);
    t.mock.method(SQLite.prototype, "exec", function (sql, ...args) {
      const result = exec.call(this, sql, ...args);
      // Spend most of the unchanged 5 s pin budget before the real schema read
      // starts its retry window. Keep the writer's exclusive WAL lock held.
      if (sql === "BEGIN DEFERRED")
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4800);
      return result;
    });
    const started = performance.now();
    assert.throws(() => reader.pin(), { code: "calibration_preparation_timeout" });
    const elapsedMs = performance.now() - started;
    assert.ok(elapsedMs >= 4900 && elapsedMs < 5250, String(elapsedMs));
    const diagnostics = reader.close();
    assert.ok(diagnostics.abortToCloseMs < 250, JSON.stringify(diagnostics));
    console.log(JSON.stringify({ test: "lock-pin-deadline", elapsedMs, ...diagnostics }));
  } finally {
    reader?.close();
    if (f.writer.inTransaction) f.writer.exec("ROLLBACK");
    f.close();
  }
});

test("D8 abort finalizes a partially consumed inventory iterator", () => {
  const f = fixture();
  const flag = new SharedArrayBuffer(4);
  let reader;
  try {
    reader = openCalibrationReader(f.filename, { flag });
    reader.pin();
    const inventory = reader.prepare("SELECT value FROM evidence").iterate();
    assert.equal(inventory.next().value.value, "old");
    Atomics.compareExchange(new Int32Array(flag), 0, 0, 1);
    assert.throws(() => reader.check(), { code: "calibration_cancelled" });
    reader.close();
    assert.equal(reader.open, false);
    assert.equal(f.writer.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
  } finally {
    reader?.close();
    f.close();
  }
});
