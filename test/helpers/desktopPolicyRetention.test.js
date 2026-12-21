const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = process.cwd();
const createTempDir = require("../lib/tempDir");
const {
  createManagedDevicePolicy,
  defaultDevicePolicy,
} = require(path.join(root, "src/helpers/managedDevicePolicy"));
const { createWorkspacePolicyManager } = require(path.join(root, "src/helpers/workspacePolicyManager"));

function localStores(t) {
  const directory = createTempDir("desktop-retention-");
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const files = [
    "transcriptions.db",
    "transcriptions.db-wal",
    "audio/meeting.wav.enc",
    "secure-keys/master-key-backup.enc",
    "settings.json",
    "Local Storage/leveldb/000003.log",
    "notes/original.md",
    "notes/edited.md",
    "audit/meeting.jsonl",
    "models/whisper.bin",
    "installed-models.json",
    "local-data-wipe.json",
  ].map((name, i) => {
    const file = path.join(directory, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const data = Buffer.from([0, i, 255, 0, 42]);
    fs.writeFileSync(file, data);
    return { file, data };
  });
  const calls = [];
  const hooks = {
    onWorkspaceRemoval: (event) => calls.push(event),
    relaunch: () => calls.push("relaunch"),
    deleteMasterKey: () => calls.push("deleteMasterKey"),
  };
  return {
    directory,
    hooks,
    check() {
      assert.deepEqual(calls, []);
      for (const { file, data } of files) assert.deepEqual(fs.readFileSync(file), data, file);
    },
  };
}

test("launch, retry and restart ignore device erasure fields and retain local stores", async (t) => {
  const stores = localStores(t);
  for (const token of ["first", "first", "second", " ", undefined, 7]) {
    for (const models of [true, false, "true", null]) {
      for (const policy of [{}, { DisableMeetingRecording: true }, { Policy: "{" }]) {
        const device = createManagedDevicePolicy({
          ...stores.hooks,
          platform: "win32",
          read: async () => ({
            ...policy,
            WipeLocalDataOnLaunch: token,
            WipeLocalDataIncludesModels: models,
          }),
        });
        try {
          const expected = policy.Policy ? "invalid" : policy.DisableMeetingRecording ? "valid" : "absent";
          for (const snapshot of [await device.start(), await device.refresh()]) {
            assert.equal(snapshot.status, expected);
            assert.doesNotMatch(JSON.stringify(snapshot), /wipeLocalData/i);
            stores.check();
          }
        } finally {
          device.stop();
        }
      }
    }
  }
});

test("workspace changes, sign-out races and restarts never trigger local erasure", async (t) => {
  const stores = localStores(t);
  for (const status of [200, 401]) {
    for (const switched of [false, true]) {
      for (const managedBy of [[], ["other"], ["managed"]]) {
        const identity = { generation: 1, token: "first" };
        const requested = [];
        const removal = { workspaceId: "managed", removedAt: "2026-11-20T00:01:00.000Z" };
        const cachePath = path.join(stores.directory, "workspace-policy.json");
        const manager = () => createWorkspacePolicyManager({
          ...stores.hooks,
          cachePath,
          getApiUrl: () => "https://api.example.test",
          getAppVersion: () => "1.17.3",
          getValidatedAccountId: () => identity.generation === 1 ? "one" : "two",
          tokenStore: { getState: () => ({ ...identity }) },
          successfulRefreshMs: 0,
          minimumAttemptIntervalMs: 0,
          logger: { warn() {}, error() {} },
          proxyFetch: async (_url, init) => {
            requested.push(init.headers["x-openwhispr-capabilities"]);
            const initial = requested.length === 1;
            const managed = initial || managedBy.length > 0;
            const data = {
              managed,
              managedBy: initial ? ["managed"] : managedBy,
              policyUpdatedAt: managed ? "2026-11-20T00:00:00.000Z" : null,
              policy: managed ? defaultDevicePolicy() : null,
              workspaceRemovals: initial ? [] : [removal],
            };
            if (switched && requested.length === 2) {
              identity.generation++;
              identity.token = "second";
            }
            if (!initial && status === 401) {
              return Response.json({
                code: "WORKSPACE_MEMBER_REMOVED",
                ...removal,
                workspaceRemovals: [removal],
              }, { status });
            }
            return Response.json({ data });
          },
        });
        const policy = manager();
        const read = (instance) => instance.getPolicy({
          accountId: identity.generation === 1 ? "one" : "two",
          expectedAuthGeneration: identity.generation,
          refresh: true,
        });
        assert.equal((await read(policy)).managed, true);
        await Promise.all([read(policy), read(policy)]);
        stores.check();
        await read(manager());
        assert.ok(requested.length >= 3);
        for (const header of requested) assert.doesNotMatch(header, /workspace-removal-v1/);
        stores.check();
      }
    }
  }
});

test("desktop has no launch, removal, notice, key deletion or relaunch wiring for remote erasure", () => {
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  for (const file of [
    "src/helpers/localDataWipe.js",
    "scripts/mdm/wipe-local-data-macos.sh",
    "scripts/mdm/wipe-local-data-windows.ps1",
    "src/components/LocalDataWipeNoticeListener.tsx",
    "docs/mdm-local-data-wipe.md",
  ]) assert.equal(fs.existsSync(path.join(root, file)), false, file);
  for (const file of [
    "main.js", "preload.js", "src/main.jsx", "src/types/electron.ts",
    "resources/macos-managed-policy.swift", "src/helpers/secretCrypto.js",
    "src/helpers/workspacePolicyManager.js", "src/helpers/managedDevicePolicy.js",
    "src/helpers/ipcHandlers.js", "src/helpers/policyRequestHeaders.js",
    "src/components/workspace/RemoveMembersDialog.tsx", "src/lib/memberRemovalFlow.ts",
    "src/lib/authRequestContext.ts", "src/services/workspaceActionsCore.ts",
    "src/services/WorkspacesService.ts",
  ]) {
    assert.doesNotMatch(read(file), /localDataWipe|wipeLocalData|wipe-local-data|wipe_devices|wipeDevices|workspace-removal-v1|workspaceRemovals|onWorkspaceRemoval|deleteMasterKey/i, file);
  }
});
