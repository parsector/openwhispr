const createTempDir = require("../lib/tempDir");
// The skills half of SyncService: the real service, over a real SkillLibrary and
// DatabaseManager, with only the HTTP boundary faked.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createDb } = require("./harness/db.js");
const {
  installBrowserGlobals,
  resetBrowserGlobals,
  enableSync,
  establishValidatedAuth,
  stopSyncTimers,
  window: windowStub,
} = require("./harness/browserGlobals.js");
const { createElectronApi } = require("./harness/electronApiBridge.js");
const { createFakeCloud } = require("./harness/fakeCloud.js");
const { SkillLibrary } = require("../../src/helpers/skills/skillLibrary");
const { SyncService } = require("../../src/services/SyncService.ts");
const { RECOMMENDED_DIR } = require("./skills/libraryFixture");

async function setup(t) {
  const db = createDb(t);
  if (!db) return null;
  const userDataDir = createTempDir(path.join(os.tmpdir(), "openwhispr-skill-sync-pass-"));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const library = new SkillLibrary({ userDataDir, database: db, recommendedDir: RECOMMENDED_DIR });
  resetBrowserGlobals();
  installBrowserGlobals();
  enableSync();
  const cloud = createFakeCloud();
  const api = createElectronApi(db, { cloud, skillLibrary: library });
  windowStub.electronAPI = api;
  await establishValidatedAuth();
  const service = new SyncService();
  t.after(() => stopSyncTimers(service));
  return { db, library, cloud, api, service, skillsDir: path.join(userDataDir, "skills") };
}

test("fork existing backup consent never uploads a newly created local skill", async (t) => {
  const ctx = await setup(t);
  assert.ok(ctx, "real SQLite is required for the consent boundary");
  const name = ctx.library.create({
    title: "Private local instructions",
    description: "Local only",
    instructions: "Private steps",
    files: [],
  }).name;
  await ctx.service.syncSkillsNow();
  await ctx.service.syncAll(true);
  assert.deepEqual(
    ctx.cloud.log.filter((call) => call.path.startsWith("/api/skills")),
    []
  );
  assert.equal(ctx.cloud.skills().length, 0);
  assert.ok(ctx.db.getPendingSkills().some((row) => row.name === name));
  assert.ok(ctx.library.get(name)?.valid, "local skill remains usable");
});

test("fork existing backup consent never downloads remote skill files", async (t) => {
  const ctx = await setup(t);
  assert.ok(ctx, "real SQLite is required for the consent boundary");
  const before = ctx.library.scan().map((skill) => skill.name);
  await ctx.service.syncAll(true);
  await ctx.service.syncSkillsNow();
  assert.deepEqual(
    ctx.cloud.log.filter((call) => call.path.startsWith("/api/skills")),
    []
  );
  assert.deepEqual(
    ctx.library.scan().map((skill) => skill.name),
    before
  );
});
