const test = require("node:test");
const assert = require("node:assert/strict");
const { snoozePresets } = require("../../src/components/todos/snoozePresets.ts");

for (const [label, nowParts, expected] of [
  [
    "Friday morning",
    [2026, 11, 11, 8],
    [
      [11, 18],
      [12, 9],
      [12, 10],
      [14, 9],
    ],
  ],
  [
    "Friday evening",
    [2026, 11, 11, 18],
    [
      [12, 9],
      [12, 10],
      [14, 9],
    ],
  ],
  [
    "Saturday morning",
    [2026, 11, 12, 9],
    [
      [12, 18],
      [13, 9],
      [12, 10],
      [14, 9],
    ],
  ],
  [
    "Saturday at 10",
    [2026, 11, 12, 10],
    [
      [12, 18],
      [13, 9],
      [19, 10],
      [14, 9],
    ],
  ],
  [
    "Saturday after 10",
    [2026, 11, 12, 10, 1],
    [
      [12, 18],
      [13, 9],
      [19, 10],
      [14, 9],
    ],
  ],
  [
    "Sunday",
    [2026, 11, 13, 8],
    [
      [13, 18],
      [14, 9],
      [19, 10],
      [14, 9],
    ],
  ],
  [
    "Monday",
    [2026, 11, 14, 8],
    [
      [14, 18],
      [15, 9],
      [19, 10],
      [21, 9],
    ],
  ],
]) {
  test(`snooze presets on ${label} use future local calendar times`, () => {
    const now = new Date(...nowParts);
    const before = now.getTime();
    const presets = snoozePresets(now);
    assert.deepEqual(
      presets.map(({ key }) => key),
      expected.length === 4
        ? ["laterToday", "tomorrow", "weekend", "nextWeek"]
        : ["tomorrow", "weekend", "nextWeek"]
    );
    assert.deepEqual(
      presets.map(({ until }) => until.getTime()),
      expected.map(([day, hour]) => new Date(2026, 11, day, hour).getTime())
    );
    for (const { until } of presets) assert.ok(until > now);
    assert.equal(now.getTime(), before);
  });
}

test("later today is available at 17:00 exactly and hidden immediately afterwards", () => {
  assert.equal(snoozePresets(new Date(2026, 11, 11, 17))[0].key, "laterToday");
  assert.equal(snoozePresets(new Date(2026, 11, 11, 17, 0, 0, 1))[0].key, "tomorrow");
});

test("presets roll across year and daylight saving boundaries in local time", () => {
  const previous = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    for (const now of [new Date(2026, 11, 31, 16), new Date(2026, 2, 7, 16)]) {
      const presets = snoozePresets(now);
      assert.equal(presets[1].until.getDate(), now.getDate() === 31 ? 1 : 8);
      assert.equal(presets[1].until.getHours(), 9);
      assert.equal(presets[2].until.getDay(), 6);
      assert.equal(presets[2].until.getHours(), 10);
      assert.equal(presets[3].until.getDay(), 1);
      assert.equal(presets[3].until.getHours(), 9);
      for (const { until } of presets) assert.ok(until > now);
    }
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});
