const test = require("node:test");
const assert = require("node:assert/strict");
const { isSnoozed, isOverdue } = require("../../src/helpers/commitments/overdue");

const now = new Date(2026, 11, 9, 12);
const row = { status: "open", direction: "owe", due_date: "2026-12-08" };

test("snooze ends exactly at the wake time and is overdue again immediately afterwards", () => {
  const muted = { ...row, snoozed_until: now.toISOString() };
  for (const [offset, snoozed] of [
    [-1, true],
    [0, false],
    [1, false],
  ]) {
    const time = new Date(now.getTime() + offset);
    assert.equal(isSnoozed(muted, time), snoozed);
    assert.equal(isOverdue(muted, time), !snoozed);
  }
  assert.equal(muted.due_date, row.due_date);
});

test("missing, null, empty, expired and invalid snooze values do not mute lateness", () => {
  for (const snoozed_until of [undefined, null, "", "2026-12-01T09:00:00Z", "invalid"]) {
    assert.equal(isSnoozed({ ...row, snoozed_until }, now), false);
    assert.equal(isOverdue({ ...row, snoozed_until }, now), true);
  }
});

test("only open owed rows with a past due date can be overdue, with or without a snooze", () => {
  for (const patch of [
    { status: "completed" },
    { status: "rejected" },
    { status: "proposed" },
    { direction: "waiting" },
    { due_date: null },
    { due_date: "2026-12-09" },
    { due_date: "2026-12-10" },
  ]) {
    for (const snoozed_until of [null, "2026-12-10T09:00:00Z"])
      assert.equal(isOverdue({ ...row, ...patch, snoozed_until }, now), false);
  }
  assert.equal(isSnoozed({ ...row, snoozed_until: "2026-12-10T09:00:00Z" }, now), true);
  assert.equal(isOverdue(row, new Date(2026, 11, 9, 0)), true);
});

for (const patch of [
  { status: "completed" },
  { status: "rejected" },
  { status: "proposed" },
  { archived_at: "2026-12-09T10:00:00Z" },
]) {
  test(`future mute requires an open unarchived row: ${JSON.stringify(patch)}`, () => {
    assert.equal(isSnoozed({ ...row, snoozed_until: "2099-12-10T09:00:00Z", ...patch }, now), false);
  });
}
