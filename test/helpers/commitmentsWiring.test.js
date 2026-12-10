const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

test("snooze updates pass through the renderer IPC whitelist and preserve the due date", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const start = source.indexOf('ipcMain.handle("commitments-update"');
  const end = source.indexOf('ipcMain.handle("commitments-set-agent-job"', start);
  const handlers = {};
  let saved;
  vm.runInNewContext(source.slice(start, end), {
    ipcMain: { handle: (name, handler) => { handlers[name] = handler; } },
    commitments: () => ({ update(id, patch, options) { saved = { id, patch, options }; return patch; } }),
    changed: (value) => value,
  });
  const until = "2026-12-10T09:00:00.000Z";
  handlers["commitments-update"]({}, "todo", { snoozed_until: until, due_date: "changed", unknown: true });
  assert.equal(saved.id, "todo");
  assert.deepEqual(Object.keys(saved.patch), ["snoozed_until"]);
  assert.equal(saved.patch.snoozed_until, until);
  assert.equal(saved.options.user, true);
});

test("meeting finalize schedules extraction after returning from the IPC listener", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const start = source.indexOf('ipcMain.on("meeting-note-finalized"');
  const end = source.indexOf('ipcMain.handle("commitments-list"', start);
  assert.ok(start >= 0 && end > start);
  const handler = source.slice(start, end);
  assert.match(handler, /setImmediate\(\(\) => \{/);
  assert.match(handler, /extractForNote\(/);
  assert.doesNotMatch(handler, /await\s+extractForNote\(/);
  assert.match(handler, /\.catch\(\(error\) =>\s*debugLogger\.error\(/);
});

test("note scoped lookup and Todos navigation use narrow IPC channels", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const preload = fs.readFileSync(path.join(__dirname, "../../preload.js"), "utf8");
  assert.match(
    source,
    /ipcMain\.handle\("commitments-for-note"[\s\S]*?commitments\(\)\.forNote\(noteId\)/
  );
  assert.match(
    source,
    /ipcMain\.handle\("commitments-open-todos"[\s\S]*?sendToControlPanel\("todos-navigation-pending"\)/
  );
  assert.match(source, /ipcMain\.handle\("commitments-pending-todos-filter"/);
  assert.match(preload, /commitmentsForNote:.*"commitments-for-note"/);
  assert.match(
    preload,
    /onTodosNavigationPending:\s*registerListener\(\s*"todos-navigation-pending"/
  );
});

for (const status of ["completed", "rejected"]) {
  test(`${status} through IPC clears a pinned mute in the archive write`, (t) => {
    const { db, store, update } = require("../lib/commitmentsIpcHarness")(t);
    const row = store.create({ text: `Archive as ${status}`, due_date: "2020-01-01" });
    const until = "2099-12-10T09:00:00.000Z";
    update(row.id, { snoozed_until: until });
    // Observe the very UPDATE that archives, so a second cleanup write cannot pass.
    db.exec(`CREATE TRIGGER archive_clears_snooze BEFORE UPDATE ON commitments
      WHEN NEW.archived_at IS NOT NULL AND NEW.snoozed_until IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'archive retained snooze'); END;`);
    const archived = update(row.id, { status, snoozed_until: until });
    assert.equal(archived.status, status);
    assert.ok(archived.archived_at);
    assert.equal(store.get(row.id).snoozed_until, null);
  });
}
