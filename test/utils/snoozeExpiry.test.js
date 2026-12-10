const test = require("node:test");
const assert = require("node:assert/strict");
const { scheduleSnoozeExpiry } = require("../../src/utils/snoozeExpiry.ts");
const now = new Date("2026-12-09T12:00:00Z").getTime();
const row = (delay, patch = {}) => ({
  status: "open",
  archived_at: null,
  snoozed_until: new Date(now + delay).toISOString(),
  ...patch,
});

test("one timer targets the earliest future open unarchived mute", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  let refreshes = 0;
  const stop = scheduleSnoozeExpiry(
    [
      row(60000),
      row(30000),
      row(-1),
      row(1000, { status: "completed" }),
      row(1000, { status: "rejected" }),
      row(1000, { archived_at: "2026-12-08" }),
      row(1000, { snoozed_until: "invalid" }),
    ],
    () => {
      refreshes++;
    }
  );
  t.mock.timers.tick(29999);
  assert.equal(refreshes, 0);
  t.mock.timers.tick(1);
  assert.equal(refreshes, 1);
  t.mock.timers.tick(60000);
  assert.equal(refreshes, 1, "row changes reschedule; this snapshot fires only once");
  stop();
});

test("sleeping past multiple expiries refreshes once from the current time", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  let refreshedAt;
  const stop = scheduleSnoozeExpiry([row(30000), row(60000)], () => {
    refreshedAt = Date.now();
  });
  t.mock.timers.setTime(now + 90000);
  t.mock.timers.tick(0);
  assert.equal(refreshedAt, now + 90000);
  stop();
});

test("long mutes do not overflow the timer and cleanup cancels the next wake", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  let refreshes = 0;
  const stop = scheduleSnoozeExpiry([row(2 ** 31 + 30000)], () => {
    refreshes++;
  });
  t.mock.timers.tick(2 ** 31 - 1);
  assert.equal(refreshes, 0);
  stop();
  t.mock.timers.tick(60000);
  assert.equal(refreshes, 0);
});
