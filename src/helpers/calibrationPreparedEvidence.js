// Scoped to one preparation connection. These are authenticated facts, never a
// process-wide cache: a new transaction must authenticate the current evidence.
module.exports = new WeakMap();
