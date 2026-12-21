const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// Only agent settings and provider error destinations such as Note Formatting are allowed.
const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const REAL_MODULES = new Set(["./settingsTargets", "./providerHttpErrors"]);
const originalLoad = Module._load;
const handlers = new Map();

const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, handler) => handlers.set(channel, handler),
    on: () => {},
    removeHandler: () => {},
  },
  net: { fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }) },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }

    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  // Registration must reach ipcMain through the real response-boundary wrapper.
  if (parent?.filename === handlersModulePath && request === "./speakerRendererPayload") {
    return originalLoad.call(this, request, parent, isMain);
  }
  if (
    parent?.filename === handlersModulePath &&
    !REAL_MODULES.has(request) &&
    (request.startsWith("./") || request.startsWith("../"))
  ) {
    return anything();
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

const opened = [];

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const target = {
    windowManager: { openSettings: async (section) => opened.push(section) },
  };
  IPCHandlers.prototype.setupHandlers.call(
    new Proxy(target, {
      get: (value, property) => (property in value ? value[property] : anything()),
    })
  );
});

test.after(() => {
  Module._load = originalLoad;
});

test("open-settings-section opens agent and provider error destinations only", async () => {
  const open = handlers.get("open-settings-section");
  for (const section of [
    "llms",
    "dictationCleanup",
    "transforms",
    "speechToText",
    "noteFormatting",
    "privacyData",
    "integrations.connectors",
    "integrations.calendars",
  ]) {
    opened.length = 0;
    assert.deepEqual(await open({}, section), { success: true }, section);
    assert.deepEqual(opened, [section]);
  }

  opened.length = 0;
  assert.deepEqual(await open({}, "system"), { success: false });
  assert.deepEqual(opened, []);
});

test("main refuses billing links and the dictation upgrade dialog", async () => {
  const open = handlers.get("open-settings-section");
  opened.length = 0;
  for (const section of [
    "plansBilling",
    "plansBilling:workspace:3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b",
    "upgradePrompt",
  ]) {
    assert.deepEqual(await open({}, section), { success: false }, section);
    assert.deepEqual(opened, []);
  }
});

test("no referral handlers are registered", () => {
  for (const channel of ["get-referral-stats", "get-referral-invites", "send-referral-invite"]) {
    assert.equal(handlers.has(channel), false, channel);
  }
});

test("the provider targets still open, and nothing else does", async () => {
  const open = handlers.get("open-settings-section");
  opened.length = 0;

  assert.deepEqual(await open({}, "speechToText"), { success: true });
  assert.deepEqual(await open({}, "account"), { success: false });
  assert.deepEqual(await open({}, undefined), { success: false });
  assert.deepEqual(opened, ["speechToText"]);
});
