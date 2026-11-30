const fs = require("node:fs");
const assert = require("node:assert/strict");
const lines = fs.readFileSync(process.argv[2], "utf8").split("\n");
const opens = lines.flatMap((line) => {
  const match = line.match(/^(\d+)\s+openat\(.*"([^"]+\.db(?:-wal)?)",\s*([^,]+)/);
  return match && match[2].includes("openwhispr-d8-packaged-")
    ? [{ tid: Number(match[1]), path: match[2], flags: match[3] }]
    : [];
});
const writer = opens.find((open) => open.flags.includes("O_RDWR"));
assert.ok(writer, "trace must contain the real fixture writer");
const readers = opens.filter((open) => open.tid !== writer.tid && open.path.endsWith(".db"));
assert.ok(readers.length > 0, "must observe the native read-only database open");
for (const reader of readers) {
  assert.match(reader.flags, /O_RDONLY/);
  assert.doesNotMatch(reader.flags, /O_RDWR|O_CREAT/);
}
// SQLite can reuse a deferred-close descriptor for the next connection to the
// same inode; reopening then has no openat syscall. Both workers independently
// open the WAL for native pressure observation, which identifies their TIDs.
const tids = new Set(
  opens
    .filter((open) => open.tid !== writer.tid && open.path.endsWith(".db-wal"))
    .map((open) => open.tid)
);
assert.equal(tids.size, 2, "must observe both deadline and cancellation worker threads");
const writes = lines.filter(
  (line) =>
    tids.has(Number(line.match(/^\d+/)?.[0])) &&
    /\b(pwrite64|write|ftruncate|unlink|rename|fsync|fdatasync)\(/.test(line) &&
    /openwhispr-d8-packaged-.*\.db(?:-wal|-journal|-shm)?[">]/.test(line)
);
assert.deepEqual(writes, [], "reader workers must not write database or sidecar file contents");
console.log(
  JSON.stringify({
    writerTid: writer.tid,
    readerTids: [...tids],
    databaseOpens: readers,
    readerFileWriteSyscalls: writes.length,
    note: "Shared-memory read-mark coordination is distinct from database/WAL file writes; mmap stores are not counted as write syscalls.",
  })
);
