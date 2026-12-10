const test = require("node:test");
const assert = require("node:assert/strict");
const { todoDateTone } = require("../../src/components/todos/todoDateTone.ts");

const cases = [
  ["late", "2026-12-09", "2026-12-08", null, "late"],
  ["parked late date", "2026-12-09", "2026-12-08", "2026-12-10T09:00:00", "parked"],
  ["today", "2026-12-09", "2026-12-09", null, "soon"],
  ["tomorrow", "2026-12-09", "2026-12-10", null, "soon"],
  ["Saturday from Wednesday", "2026-12-09", "2026-12-12", null, "soon"],
  ["Sunday from Wednesday extends past three days", "2026-12-09", "2026-12-13", null, "soon"],
  ["Monday from Friday extends past this week", "2026-12-11", "2026-12-14", null, "soon"],
  ["Monday after Wednesday is later", "2026-12-09", "2026-12-14", null, "later"],
  ["Tuesday after Friday is later", "2026-12-11", "2026-12-15", null, "later"],
  ["parked wins inside the window", "2026-12-09", "2026-12-10", "2026-12-10T09:00:00", "parked"],
  [
    "snooze expires at its exact instant",
    "2026-12-09",
    "2026-12-08",
    "2026-12-09T12:00:00",
    "late",
  ],
  ["Sunday starts a three-day window", "2026-12-13", "2026-12-16", null, "soon"],
  ["Thursday after Sunday is later", "2026-12-13", "2026-12-17", null, "later"],
  ["year boundary", "2027-12-31", "2028-01-03", null, "soon"],
  ["calendar days across spring DST", "2026-03-06", "2026-03-09", null, "soon"],
  ["no date", "2026-12-09", null, null, "later"],
];

for (const [name, today, due_date, snoozed_until, expected] of cases) {
  test(`date tone: ${name}`, () => {
    const now = new Date(`${today}T12:00:00`);
    const row = Object.freeze({ status: "open", direction: "owe", due_date, snoozed_until });
    assert.equal(todoDateTone(row, now), expected);
    assert.equal(now.getTime(), new Date(`${today}T12:00:00`).getTime(), "clock is not mutated");
  });
}
