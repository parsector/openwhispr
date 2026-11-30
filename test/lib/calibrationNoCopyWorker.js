// Observe forbidden database export operations inside the real worker.
const SQLite = require("better-sqlite3");
const fs = require("node:fs");
const prepare = SQLite.prototype.prepare;
SQLite.prototype.prepare = function (sql, ...args) {
  if (/unrelated_application_ciphertext/i.test(sql))
    throw new Error("D8 unrelated ciphertext query");
  return prepare.call(this, sql, ...args);
};
for (const method of ["backup", "serialize"])
  SQLite.prototype[method] = function () {
    throw new Error(`D8 forbidden database ${method}\n${new Error().stack}`);
  };
for (const method of ["copyFile", "copyFileSync", "cp", "cpSync"])
  fs[method] = function () {
    throw new Error(`D8 forbidden file copy: ${method}`);
  };
require("../../src/workers/calibrationWorker");
