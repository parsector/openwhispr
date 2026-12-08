const assert = require("node:assert/strict");
const test = require("node:test");
const { countLiveInvitations } = require("../../src/lib/workspacePeople.ts");

const NOW = Date.parse("2026-11-20T00:00:00Z");
const invite = (overrides = {}) => ({
  accepted_at: null,
  revoked_at: null,
  expires_at: "2026-12-01T00:00:00Z",
  ...overrides,
});

test("counts only live invitations", () => {
  const invitations = [
    invite(),
    invite({ accepted_at: "2026-11-01T00:00:00Z" }),
    invite({ revoked_at: "2026-11-01T00:00:00Z" }),
    invite({ expires_at: "2026-11-01T00:00:00Z" }),
  ];
  assert.equal(countLiveInvitations(invitations, NOW), 1);
});
