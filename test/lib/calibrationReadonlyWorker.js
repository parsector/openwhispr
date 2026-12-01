const { parentPort, workerData: data } = require("node:worker_threads");
const crypto = require("node:crypto");
const SQLite = require("better-sqlite3");
const { bindingPath } = require("../../src/helpers/calibrationNativeReader");
const { MeetingAudioStore } = require("../../src/helpers/meetingAudioStore");
const { prepareCalibrationInputs } = require("../../src/helpers/calibrationPreparation");
let started;

async function main() {
  const probe = new SQLite(data.databasePath, {
    readonly: true,
    fileMustExist: true,
    timeout: 0,
    nativeBinding: bindingPath(),
  });
  try {
    probe.prepare("SELECT rootpage FROM sqlite_schema LIMIT 1").get();
    throw Error("Expected the live writer to hold a read-blocking lock");
  } catch (error) {
    if (!/^SQLITE_(BUSY|LOCKED)/.test(error.code)) throw error;
    parentPort.postMessage({ type: "locked", sqliteCode: error.code });
  } finally {
    probe.close();
  }
  const key = Buffer.from(data.key);
  data.key.fill(0);
  try {
    const store = Object.assign(Object.create(MeetingAudioStore.prototype), {
      root: data.root,
      now: () => data.now,
      codec: require("./fakeAudioCodec"),
      encryption: {
        decryptBytes(bytes) {
          const decipher = crypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
          decipher.setAuthTag(bytes.subarray(-16));
          return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
        },
      },
    });
    started = performance.now();
    const prepared = await prepareCalibrationInputs(
      {
        databasePath: data.databasePath,
        activeAccountId: data.activeAccountId,
        scope: { kind: "all" },
        budget: { notes: 1, rows: 1 },
        store,
      },
      data.remainingBudgetMs
        ? { deadlineNs: process.hrtime.bigint() + BigInt(data.remainingBudgetMs) * 1000000n }
        : {}
    );
    parentPort.postMessage({
      type: "prepared",
      elapsedMs: performance.now() - started,
      rows: prepared.collected.rows.length,
      preparation: prepared.preparation,
      fingerprints: prepared.fingerprints,
    });
  } finally {
    key.fill(0);
  }
}

main().catch((error) => {
  parentPort.postMessage({
    type: "failed",
    elapsedMs: performance.now() - started,
    code: error.code,
    sqliteCode: error.sqliteCode,
    message: error.message,
    retryable: error.retryable,
    preparation: error.preparation,
  });
});
