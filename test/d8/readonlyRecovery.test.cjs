const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { openCalibrationReader, bindingPath } = require("../../src/helpers/calibrationNativeReader");

test("D8 readonly hot-journal refusal never performs recovery writes", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "d8-hot-journal-"));
  const filename = path.join(directory, "hot.db");
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
    const SQLite=require(${JSON.stringify(require.resolve("better-sqlite3"))});
    const db=new SQLite(${JSON.stringify(filename)},{nativeBinding:${JSON.stringify(bindingPath())}});
    db.pragma('journal_mode=DELETE'); db.pragma('synchronous=FULL');
    db.exec('CREATE TABLE evidence(id INTEGER PRIMARY KEY, value BLOB)');
    db.exec('WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<128) INSERT INTO evidence SELECT x,zeroblob(8192) FROM n');
    db.pragma('cache_size=1'); db.pragma('cache_spill=ON');
    db.exec('BEGIN IMMEDIATE; UPDATE evidence SET value=randomblob(8192)');
    process.send('hot'); setInterval(()=>{},1000);
  `,
    ],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] }
  );
  let stderr = "",
    reader;
  child.stderr.on("data", (bytes) => {
    stderr += bytes;
  });
  try {
    const hot = once(child, "message");
    await Promise.race([
      hot,
      once(child, "exit").then(() => {
        throw Error(stderr || "Hot journal writer exited early");
      }),
    ]);
    child.kill("SIGKILL");
    await once(child, "exit");
    const journal = filename + "-journal";
    assert.ok(fs.statSync(journal).size > 512);
    const before = fs.readFileSync(filename),
      beforeJournal = fs.readFileSync(journal);
    assert.throws(
      () => {
        reader = openCalibrationReader(filename);
        reader.pin();
      },
      { code: "calibration_db_readonly_unavailable", sqliteCode: "SQLITE_READONLY_ROLLBACK" }
    );
    reader?.close();
    assert.deepEqual(fs.readFileSync(filename), before);
    assert.deepEqual(fs.readFileSync(journal), beforeJournal);
    assert.ok(!fs.existsSync(filename + "-wal"));
  } finally {
    reader?.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await once(child, "exit");
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("D8 unreadable WAL sidecars refuse admission without writable recovery", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "d8-sidecar-permission-"));
  const filename = path.join(directory, "permission.db");
  const writer = new (require("better-sqlite3"))(filename, { nativeBinding: bindingPath() });
  const files = [filename, filename + "-wal"];
  try {
    writer.pragma("journal_mode=WAL");
    writer.exec("CREATE TABLE evidence(id); INSERT INTO evidence VALUES(1)");
    const before = files.map((file) => fs.readFileSync(file));
    fs.chmodSync(filename + "-wal", 0);
    fs.chmodSync(filename + "-shm", 0);
    const output = execFileSync(
      process.execPath,
      [
        "-e",
        `
      const {openCalibrationReader}=require(${JSON.stringify(require.resolve("../../src/helpers/calibrationNativeReader"))});
      let reader;
      try { reader=openCalibrationReader(${JSON.stringify(filename)}); reader.pin(); console.log(JSON.stringify({code:'unexpected_success'})); }
      catch(error) { console.log(JSON.stringify({code:error.code,sqliteCode:error.sqliteCode})); }
      finally { reader?.close(); }
    `,
      ],
      { encoding: "utf8" }
    );
    assert.equal(JSON.parse(output).code, "calibration_db_readonly_unavailable");
    fs.chmodSync(filename + "-wal", 0o600);
    fs.chmodSync(filename + "-shm", 0o600);
    files.forEach((file, i) => assert.deepEqual(fs.readFileSync(file), before[i]));
  } finally {
    for (const suffix of ["-wal", "-shm"])
      if (fs.existsSync(filename + suffix)) fs.chmodSync(filename + suffix, 0o600);
    writer.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
