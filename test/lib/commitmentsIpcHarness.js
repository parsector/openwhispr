const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const SQLite = require("better-sqlite3");
const { CommitmentStore } = require("../../src/helpers/commitments/store");

// Run the production schema and update-handler registration with real in-memory
// SQLite. Only Electron's transport and the unrelated broadcast are replaced.
module.exports = function commitmentsIpcHarness(t) {
  const db = new SQLite(":memory:", {
    nativeBinding: require("../../src/helpers/calibrationNativeReader").bindingPath(),
  });
  t.after(() => db.close());
  const schema = fs.readFileSync(path.resolve(__dirname, "../../src/helpers/database.js"), "utf8");
  const start = schema.indexOf("CREATE TABLE IF NOT EXISTS commitments (");
  db.exec(schema.slice(start, schema.indexOf("`);", start)));
  const store = new CommitmentStore(db);
  const source = fs.readFileSync(path.resolve(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const handlerStart = source.indexOf('ipcMain.handle("commitments-update"');
  const handlers = {};
  vm.runInNewContext(
    source.slice(handlerStart, source.indexOf('ipcMain.handle("commitments-set-agent-job"', handlerStart)),
    {
      ipcMain: { handle: (name, handler) => { handlers[name] = handler; } },
      commitments: () => store,
      changed: (value) => value,
    }
  );
  return { db, store, update: (id, patch) => handlers["commitments-update"]({}, id, patch) };
};
