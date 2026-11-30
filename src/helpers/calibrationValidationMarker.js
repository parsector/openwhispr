const { randomUUID } = require("node:crypto");
const connections = new WeakMap();
const validations = new WeakMap();
function marker(database) {
  const db = database.db;
  if (!connections.has(db)) connections.set(db, randomUUID());
  return JSON.stringify([
    connections.get(db),
    db.name,
    database.activeAccountId ?? null,
    db.prepare("SELECT total_changes() AS n").get().n,
    db.pragma("data_version", { simple: true }),
    db.pragma("schema_version", { simple: true }),
  ]);
}
module.exports = { marker, validations };
