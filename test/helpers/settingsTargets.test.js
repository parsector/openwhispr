const assert = require("node:assert/strict");
const test = require("node:test");

const ID = "3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b";

test("settings targets exclude all personal and workspace commerce destinations", async () => {
  const targets = await import("../../src/helpers/settingsTargets.js");
  for (const name of Object.keys(targets)) assert.doesNotMatch(name, /billing|upgrade/i);
  for (const value of [
    "upgradePrompt",
    "plansBilling",
    `plansBilling:workspace:${ID}`,
    `plansBilling:workspace:${ID.toUpperCase()}`,
    "plansBilling:workspace:",
    "plansBilling:workspace:../etc",
    `plansBilling:workspace:${ID}:extra`,
    undefined,
  ]) {
    assert.equal(targets.isSettingsTarget(value), false, value);
  }
});
