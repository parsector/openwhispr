const test = require("node:test");
const assert = require("node:assert/strict");
const { delayUntilNextLocalMidnight, scheduleLocalMidnight } = require("../../src/utils/localMidnight.ts");

// Test local calendar days in a zone with daylight saving, even on UTC CI.
process.env.TZ = "America/Los_Angeles";

test("next-midnight delay respects local time, exact midnight, and year rollover", () => {
  assert.equal(delayUntilNextLocalMidnight(new Date(2026, 9, 28, 12)), 12 * 60 * 60 * 1000);
  assert.equal(delayUntilNextLocalMidnight(new Date(2026, 9, 28)), 24 * 60 * 60 * 1000);
  assert.equal(delayUntilNextLocalMidnight(new Date(2026, 11, 31, 23, 59, 59, 999)), 1);
});

test("next-midnight delay follows 23-hour and 25-hour daylight-saving days", () => {
  assert.equal(delayUntilNextLocalMidnight(new Date(2026, 2, 8)), 23 * 60 * 60 * 1000);
  assert.equal(delayUntilNextLocalMidnight(new Date(2026, 10, 1)), 25 * 60 * 60 * 1000);
});

test("midnight timer refreshes once per day and cleanup cancels the next refresh", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(2026, 9, 28, 23, 59, 59).getTime() });
  let refreshes = 0;
  const stop = scheduleLocalMidnight(() => { refreshes++; });
  t.mock.timers.tick(999);
  assert.equal(refreshes, 0);
  t.mock.timers.tick(1);
  assert.equal(refreshes, 1);
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  assert.equal(refreshes, 2);
  stop();
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  assert.equal(refreshes, 2);
});

test("a timer firing after sleep refreshes once and schedules from the current local day", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(2026, 9, 28, 23, 59, 59).getTime() });
  let refreshes = 0;
  const stop = scheduleLocalMidnight(() => { refreshes++; });
  // Advancing Date without running timers models sleeping through several midnights.
  t.mock.timers.setTime(new Date(2026, 9, 31, 8).getTime());
  t.mock.timers.tick(0);
  assert.equal(refreshes, 1);
  t.mock.timers.tick(16 * 60 * 60 * 1000 - 1);
  assert.equal(refreshes, 1);
  t.mock.timers.tick(1);
  assert.equal(refreshes, 2);
  stop();
});
