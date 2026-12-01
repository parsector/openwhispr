const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const SQLite = require("better-sqlite3");
const { cppdb } = require("better-sqlite3/lib/util");

const milliseconds = () => Number(process.hrtime.bigint()) / 1e6;
const reasons = [
  null,
  "calibration_cancelled",
  "calibration_preparation_timeout",
  "calibration_wal_pressure",
  "calibration_wal_monitor_invalidated",
];
const messages = {
  calibration_cancelled: "Calibration cancelled",
  calibration_evidence_changed: "Calibration evidence changed; run calibration again",
  calibration_model_changed: "Calibration model generation changed; run calibration again",
  calibration_db_busy: "The database is busy; retry calibration",
  calibration_db_adapter_unavailable:
    "The app's guarded database reader is missing or could not load; reinstall or rebuild the app",
  calibration_db_readonly_unavailable:
    "The database needs recovery or readable sidecars; restart the app and retry",
  calibration_db_unavailable: "The database is unavailable or unreadable",
  calibration_schema_unsupported:
    "The database schema is unsupported; use a compatible application version",
  calibration_preparation_timeout: "Calibration preparation exceeded its deadline",
  calibration_wal_pressure: "Database WAL pressure is too high; retry calibration",
  calibration_wal_monitor_invalidated:
    "Database WAL changed identity during preparation; retry calibration",
  calibration_preparation_memory_limit: "Calibration preparation exceeded its memory limit",
};

function refusal(code, cause, diagnostics) {
  return Object.assign(new Error(messages[code], { cause }), {
    code,
    sqliteCode: cause?.code?.startsWith("SQLITE_") ? cause.code : undefined,
    phase: "preparing",
    retryable: [
      "calibration_db_busy",
      "calibration_wal_pressure",
      "calibration_wal_monitor_invalidated",
    ].includes(code),
    preparation: diagnostics,
  });
}

let selectedBinding;
function bindingPath() {
  if (selectedBinding) return selectedBinding;
  // App writer and reader MUST load the same native library. Separate SQLite
  // copies in one process do not share SQLite's POSIX-lock bookkeeping.
  const staged = path.resolve(
    __dirname,
    `../../resources/bin/calibration-sqlite/${process.versions.electron ? "electron" : "node"}`,
    process.arch,
    "better_sqlite3.node"
  );
  if (fs.existsSync(staged)) return (selectedBinding = staged);
  return (selectedBinding = path.join(
    path.dirname(require.resolve("better-sqlite3/package.json")),
    "build/Release/better_sqlite3.node"
  ));
}

// The caller owns this temporary reader and must close it before publishing any
// prepared facts. This module is deliberately separate from the app constructor.
function openCalibrationReader(
  filename,
  {
    flag = new SharedArrayBuffer(4),
    deadlineNs = process.hrtime.bigint() + 15000n * 1000000n,
    nativeBinding = bindingPath(),
  } = {}
) {
  let db, native, lastDiagnostics;
  const iterators = new Set();
  const check = (busyWaitMs = 100) => {
    lastDiagnostics = native.calibrationCheck(busyWaitMs);
    if (lastDiagnostics.reason)
      throw refusal(reasons[lastDiagnostics.reason], null, lastDiagnostics);
    return lastDiagnostics;
  };
  const checkAdmission = () => {
    const reason = Atomics.load(new Int32Array(flag), 0);
    if (reason) throw refusal(reasons[reason] || "calibration_cancelled");
    if (process.hrtime.bigint() >= deadlineNs) throw refusal("calibration_preparation_timeout");
  };
  const retryTransient = (operation) => {
    // Admission retries have their own 2 s budget; each native busy wait remains
    // at most 100 ms. Neither retries nor backoff may extend surviving deadlines.
    const retryDeadlineNs = process.hrtime.bigint() + 2000n * 1000000n;
    const lockDeadlineNs = retryDeadlineNs < deadlineNs ? retryDeadlineNs : deadlineNs;
    let lastBusyError;
    let backoffMs = 1;
    for (;;) {
      checkAdmission();
      const nowNs = process.hrtime.bigint();
      const remainingMs = Math.min(
        Number(lockDeadlineNs - nowNs) / 1e6,
        lastDiagnostics?.pinDeadlineMonotonicMs
          ? lastDiagnostics.pinDeadlineMonotonicMs - Number(nowNs) / 1e6
          : Infinity
      );
      if (remainingMs <= 0) {
        if (native) check();
        throw lastBusyError || refusal("calibration_db_busy", null, lastDiagnostics);
      }
      try {
        return operation(Math.min(100, Math.floor(remainingMs)));
      } catch (error) {
        if (!/^SQLITE_(BUSY|LOCKED)/.test(error.code || "")) throw error;
        lastBusyError = error;
        checkAdmission();
        if (native) check();
        const nowNs = process.hrtime.bigint();
        const waitMs = Math.min(
          backoffMs,
          Number(lockDeadlineNs - nowNs) / 1e6,
          Number(deadlineNs - nowNs) / 1e6,
          lastDiagnostics?.pinDeadlineMonotonicMs
            ? lastDiagnostics.pinDeadlineMonotonicMs - Number(nowNs) / 1e6
            : Infinity
        );
        if (waitMs <= 0) throw error;
        Atomics.wait(new Int32Array(flag), 0, 0, waitMs);
        backoffMs = Math.min(backoffMs * 2, 16);
      }
    }
  };
  const translate = (error) => {
    if (error.code?.startsWith("calibration_")) return error;
    const reason = native && native.calibrationCheck().reason;
    if (reason) return refusal(reasons[reason], error, native.calibrationCheck());
    const code = error.code || "";
    return refusal(
      /^SQLITE_(BUSY|LOCKED)/.test(code)
        ? "calibration_db_busy"
        : /^SQLITE_READONLY/.test(code)
          ? "calibration_db_readonly_unavailable"
          : code === "SQLITE_ERROR" && /no such (table|column)|has no column/.test(error.message)
            ? "calibration_schema_unsupported"
            : "calibration_db_unavailable",
      error,
      lastDiagnostics
    );
  };
  // Restart only admission operations. better-sqlite3 finalizes an iterator on
  // errors; retrying next() could silently turn a failed inventory into EOF.
  const guarded = (operation, retry = false) => {
    const attempt = (busyWaitMs = 100) => {
      let result;
      try {
        check(busyWaitMs);
        // Clamp without SQL, including while an inventory iterator is active.
        // Lock waits do not run the progress hook.
        result = operation();
        check();
        return result;
      } catch (error) {
        result?.return?.();
        throw error;
      }
    };
    try {
      return retry ? retryTransient(attempt) : attempt();
    } catch (error) {
      throw translate(error);
    }
  };
  try {
    if (!(flag instanceof SharedArrayBuffer) || flag.byteLength !== 4)
      throw new TypeError("Expected a per-job shared cancellation flag");
    checkAdmission();
    let addon;
    try {
      addon = require(nativeBinding);
    } catch (cause) {
      throw refusal("calibration_db_adapter_unavailable", cause);
    }
    if (typeof addon.Database?.prototype.calibrationGuard !== "function")
      throw refusal(
        "calibration_db_adapter_unavailable",
        new Error("Guarded SQLite adapter unavailable")
      );
    const canonical = fs.realpathSync(filename);
    for (const suffix of ["-wal", "-shm"]) {
      try {
        fs.accessSync(`${canonical}${suffix}`, fs.constants.R_OK);
      } catch (cause) {
        if (cause.code !== "ENOENT") throw refusal("calibration_db_readonly_unavailable", cause);
      }
    }
    const uri = pathToFileURL(canonical);
    uri.searchParams.set("mode", "ro");
    db = retryTransient(
      (busyWaitMs) =>
        new SQLite(uri.href, {
          readonly: true,
          fileMustExist: true,
          timeout: busyWaitMs,
          nativeBinding: addon,
        })
    );
    native = db[cppdb];
    if (typeof native.calibrationGuard !== "function")
      throw refusal(
        "calibration_db_adapter_unavailable",
        new Error("Guarded SQLite adapter unavailable")
      );
    native.calibrationGuard(flag, deadlineNs, `${canonical}-wal`);
    guarded(() => db.pragma("query_only=ON"), true);
    if (guarded(() => db.pragma("query_only", { simple: true }), true) !== 1 || !db.readonly)
      throw refusal("calibration_db_readonly_unavailable");
    const prepare = (sql) => {
      const statement = guarded(() => db.prepare(sql));
      return new Proxy(statement, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (typeof value !== "function") return value;
          return (...args) => {
            const result = guarded(() => value.apply(target, args));
            if (property !== "iterate") return result;
            const iterator = {
              [Symbol.iterator]() {
                return this;
              },
              next() {
                try {
                  const item = guarded(() => result.next());
                  if (item.done) iterators.delete(iterator);
                  return item;
                } catch (error) {
                  result.return();
                  iterators.delete(iterator);
                  throw error;
                }
              },
              return() {
                try {
                  return result.return();
                } finally {
                  iterators.delete(iterator);
                }
              },
            };
            iterators.add(iterator);
            return iterator;
          };
        },
      });
    };
    return {
      prepare,
      exec: (sql) => guarded(() => db.exec(sql)),
      check,
      get readonly() {
        return db.readonly;
      },
      get open() {
        return db.open;
      },
      get inTransaction() {
        return db.inTransaction;
      },
      pin() {
        check();
        native.calibrationPin();
        check();
        guarded(() => db.exec("BEGIN DEFERRED"), true);
        // BEGIN alone has no read mark. This real read pins the snapshot.
        guarded(() => db.prepare("SELECT rootpage FROM sqlite_schema LIMIT 1").get(), true);
        if (guarded(() => db.pragma("journal_mode", { simple: true }), true) !== "wal")
          throw refusal("calibration_db_readonly_unavailable", new Error("WAL database required"));
      },
      close() {
        if (!db.open) return lastDiagnostics;
        try {
          for (const iterator of iterators) iterator.return();
          lastDiagnostics = native.calibrationCheck();
          // Rollback must remain possible after the native guard has latched.
          // SQLite closes/rolls back open transactions in its native close path.
          db.close();
          const closedMs = milliseconds();
          return {
            ...lastDiagnostics,
            connectionClosedMonotonicMs: closedMs,
            abortToCloseMs: lastDiagnostics.abortMonotonicMs
              ? closedMs - lastDiagnostics.abortMonotonicMs
              : null,
          };
        } catch (error) {
          throw translate(error);
        }
      },
    };
  } catch (error) {
    const result = translate(error);
    db?.close();
    throw result;
  }
}

module.exports = { openCalibrationReader, bindingPath, refusal, abortCodes: reasons };
