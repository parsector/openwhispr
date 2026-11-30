const { randomUUID } = require("node:crypto");
const connections = new WeakMap();
const validations = new WeakMap();
const modelGuards = new WeakMap();
const roots = new WeakMap();
const erasureGenerations = new Map();
const bind = (database, root) => roots.set(database, root);
const invalidate = (root) => erasureGenerations.set(root, (erasureGenerations.get(root) || 0) + 1);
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
    erasureGenerations.get(roots.get(database)) || 0,
  ]);
}
module.exports = { marker, validations, modelGuards, bind, invalidate };
