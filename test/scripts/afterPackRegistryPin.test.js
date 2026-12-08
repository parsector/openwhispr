const test = require("node:test");
const assert = require("node:assert/strict");
const { verifyRegistryPinned } = require("../../scripts/afterPack");
const fork = require("../../src/models/registryMetadata.json");

test("publishing uses the fork catalog without a vendor publication", () => {
  assert.equal(fork.authority, "fork");
  assert.equal(fork.publicationCommit, undefined);
  assert.doesNotThrow(() =>
    verifyRegistryPinned(["node", "electron-builder", "--publish", "always"], fork)
  );
});
test("a signed vendor publication cannot replace fork catalog authority", () => {
  assert.throws(
    () =>
      verifyRegistryPinned(["node", "electron-builder", "--publish", "always"], {
        manifestVersion: 99,
        publicationCommit: "c".repeat(40),
      }),
    /fork-owned catalog required/
  );
});
