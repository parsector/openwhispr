const createTempDir = require("../lib/tempDir");

const test = require("node:test");

const assert = require("node:assert/strict");

const fs = require("node:fs");

const path = require("node:path");

const models = path.join(__dirname, "../../src/models");

function copy(t) {
  const dir = createTempDir(path.join(__dirname, "../../node_modules/.cache-sync-check-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of [
    "modelRegistryData.json",
    "registryMetadata.json",
    "registrySchema.cjs",
    "registrySelection.js",
  ])
    fs.copyFileSync(path.join(models, name), path.join(dir, name));
  return dir;
}

test("the offline check verifies fork data and reader integrity without a vendor publication", async (t) => {
  const { check } = await import("../../scripts/sync-model-registry.mjs");
  assert.match(await check(copy(t)), /fork-owned catalog.*verified offline/);
});

test("fork edits require local integrity regeneration, then pass without a publisher", async (t) => {
  const { check, sync } = await import("../../scripts/sync-model-registry.mjs");
  for (const name of ["modelRegistryData.json", "registrySelection.js"]) {
    const dir = copy(t),
      target = path.join(dir, name);
    fs.appendFileSync(target, "\n");
    await assert.rejects(check(dir), /Edit src\/models\/modelRegistryData.json/);
    await sync(dir);
    assert.match(await check(dir), /fork-owned catalog/);
  }
});

test("the fork check still rejects unsafe artifact publishers", async (t) => {
  const { sync } = await import("../../scripts/sync-model-registry.mjs");
  const dir = copy(t);
  const data = JSON.parse(fs.readFileSync(path.join(dir, "modelRegistryData.json")));
  data.localProviders[0].models[0].hfRepo = "untrusted-attacker/model";
  fs.writeFileSync(path.join(dir, "modelRegistryData.json"), JSON.stringify(data));
  await assert.rejects(sync(dir), /Untrusted catalog downloads/);
});

// The upstream signed-publication cases exercised vendor authority, which the
// fork deliberately excludes. Retain the independent integrity obligations and
// reach the offline replacement plus CLI with negative publication regressions.
test("verify rejects a hand-edited copy and says how to change models", async (t) => {
  const { check } = await import("../../scripts/sync-model-registry.mjs");
  for (const file of ["modelRegistryData.json", "registrySchema.cjs", "registrySelection.js"]) {
    const dir = copy(t);
    fs.appendFileSync(path.join(dir, file), "\n");
    await assert.rejects(check(dir), /npm run model-registry:sync/, file);
  }
});

test("fork metadata rejects vendor authority and publication claims", async (t) => {
  const { check } = await import("../../scripts/sync-model-registry.mjs");
  for (const change of [
    { authority: "vendor" },
    { publicationCommit: "a".repeat(40) },
    { manifestVersion: 999 },
    { catalogSha256: "b".repeat(64) },
  ]) {
    const dir = copy(t);
    const file = path.join(dir, "registryMetadata.json");
    const metadata = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...metadata, ...change }));
    await assert.rejects(check(dir), /Fork catalog integrity metadata is stale/);
  }
});

test("fork sync and release-check never read a vendor publication", async (t) => {
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => {
    requests++;
    throw new Error("offline authority cannot fetch a publisher");
  });
  const api = await import("../../scripts/sync-model-registry.mjs");
  const dir = copy(t);
  assert.equal(api.pinRelease, undefined);
  assert.equal(api.choosePublication, undefined);
  await api.sync(dir);
  assert.match(await api.check(dir), /fork-owned catalog/);
  assert.equal(requests, 0);
});

test("fork CLI refuses vendor pin/revision options without changing the catalog", () => {
  const { spawnSync } = require("node:child_process");
  const script = path.join(__dirname, "../../scripts/sync-model-registry.mjs");
  const metadata = fs.readFileSync(path.join(models, "registryMetadata.json"), "utf8");
  for (const args of [
    ["--pin-release"],
    ["--revision"],
    ["--revision", "main"],
    ["--revision", ""],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    assert.equal(result.status, 1, JSON.stringify(args));
    assert.match(result.stderr, /Edit src\/models\/modelRegistryData.json in this fork/);
    assert.equal(fs.readFileSync(path.join(models, "registryMetadata.json"), "utf8"), metadata);
  }
});
