const createTempDir = require("../lib/tempDir");
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { getEventListeners } = require("node:events");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { managedPolicy } = require("./harness/policyFixtures");

const scratchDirectory = createTempDir(path.join(os.tmpdir(), "local-model-download-"));
const originalLoad = Module._load;

// Electron's net.request over node:http, so the real downloadFile runs against
// a real server: same response stream, same abort.
const electronStub = {
  app: {
    isReady: () => true,
    getPath: () => scratchDirectory,
    getAppPath: () => process.cwd(),
    getName: () => "test",
    getVersion: () => "1.11.1",
    isPackaged: false,
    on: () => {},
  },
  session: { fromPartition: () => ({}) },
  net: {
    request({ url, method }) {
      const headers = {};
      const parsed = new URL(url);
      assert.equal(parsed.origin, baseUrl, "downloads must use the local fixture server");
      const listeners = {};
      let request = null;
      return {
        setHeader: (name, value) => {
          headers[name] = value;
        },
        on(event, listener) {
          listeners[event] = listener;
        },
        abort() {
          request?.destroy();
        },
        end() {
          request = http.request(
            { host: parsed.hostname, port: parsed.port, path: parsed.pathname, method, headers },
            (response) => listeners.response?.(response)
          );
          request.on("error", (error) => listeners.error?.(error));
          request.end();
        },
      };
    },
  },
};

Module._load = function loadWithElectronStub(request, parent, isMain) {
  if (request === "electron") return electronStub;
  return originalLoad.call(this, request, parent, isMain);
};

const WhisperManager = require("../../src/helpers/whisper");
const ParakeetManager = require("../../src/helpers/parakeet");
const modelManager = require("../../src/helpers/modelManagerBridge").default;
const { createLocalModelPolicyGate } = require("../../src/helpers/localModelPolicyGate");
const { getRequiredModelFiles } = require("../../src/helpers/parakeetModelInfo");
const modelRegistryData = require("../../src/models/modelRegistryData.json");
const { getRegistryVersion, replaceRegistryData } = require("../../src/models/registryData.js");

// The managers read the live catalog, whose entries are frozen once applied.
const digest = (body) => createHash("sha256").update(body).digest("hex");

function pointCatalogAt(section, modelId, downloadUrl, body, extra = {}) {
  const data = structuredClone(modelRegistryData);
  Object.assign(data[section][modelId], {
    downloadUrl,
    expectedSizeBytes: body.length,
    sha256: digest(body),
    ...extra,
  });
  delete data[section][modelId].manifestUrl;
  replaceRegistryData({ data, manifestVersion: getRegistryVersion() + 1 });
}

const WHISPER_MODEL = "base";
const PARAKEET_MODEL = "parakeet-tdt-110m-en";
const GGUF_MODEL = "gemma-4-e2b-it-qat-q4_0";
// downloadModel discards anything smaller as corrupted.
const GGUF_BODY = Buffer.alloc(2 * 1024 * 1024, 7);
const WHISPER_BODY = Buffer.alloc(256 * 1024, 3);
// Committed bytes avoid depending on a host tar/bzip2 installation at test setup.
const PARAKEET_ARCHIVE = fs.readFileSync(
  path.join(__dirname, "../fixtures/local-model-download.tar.bz2")
);

const routes = new Map();
const server = http.createServer((request, response) => {
  const route = routes.get(request.url);
  if (typeof route === "function") route(request, response);
  else {
    response.writeHead(404);
    response.end();
  }
});
let baseUrl;

const serve = (body) => (_request, response) => {
  response.writeHead(200, { "Content-Length": body.length });
  response.end(body);
};
// Sends half the body, then holds the connection open: a transfer in flight.
const stall = (body) => (_request, response) => {
  response.writeHead(200, { "Content-Length": body.length });
  response.write(body.subarray(0, Math.floor(body.length / 2)));
};

async function until(condition, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await new Promise((done) => setTimeout(done, 5));
  }
}

const partialStarted = (filePath) => () =>
  fs.existsSync(`${filePath}.tmp`) && fs.statSync(`${filePath}.tmp`).size > 0;

function allowingGate(scope, modelId) {
  let verdict = { success: true, managed: false, authGeneration: 1, revision: 1 };
  const released = [];
  const gate = createLocalModelPolicyGate({
    getIdentity: () => 1,
    getAppVersion: () => "1.11.1",
    getPolicy: async () => verdict,
  });
  const release = gate.release;
  gate.release = (lease) => {
    released.push({ scope: lease.scope, listeners: getEventListeners(lease.signal, "abort") });
    release(lease);
  };
  return {
    gate,
    released,
    revoke() {
      verdict = {
        success: true,
        managed: true,
        authGeneration: 1,
        revision: 2,
        policy: managedPolicy({ [scope]: { allowedModes: ["local"], allowedLocalModels: [] } }),
      };
      gate.update(verdict);
    },
    approve() {
      verdict = {
        success: true,
        managed: true,
        authGeneration: 1,
        revision: 3,
        policy: managedPolicy({
          [scope]: { allowedModes: ["local"], allowedLocalModels: [modelId] },
        }),
      };
      gate.update(verdict);
    },
  };
}

function directory(label) {
  return createTempDir(path.join(scratchDirectory, `${label}-`));
}

function whisperEngine() {
  const manager = new WhisperManager();
  const modelsDirectory = directory("whisper");
  manager.getModelsDir = () => modelsDirectory;
  pointCatalogAt("whisperModels", WHISPER_MODEL, `${baseUrl}/whisper.bin`, WHISPER_BODY);
  const policy = allowingGate("transcription", WHISPER_MODEL);
  manager.localModelPolicy = policy.gate;
  return {
    policy,
    route: "/whisper.bin",
    body: WHISPER_BODY,
    transferPath: manager.getModelPath(WHISPER_MODEL),
    download: (onProgress) => manager.downloadWhisperModel(WHISPER_MODEL, onProgress),
    cancel: () => manager.cancelDownload(),
    isIdle: () => manager.currentDownloadProcess === null,
    installedPath: () => manager.getModelPath(WHISPER_MODEL),
  };
}

function parakeetEngine() {
  const manager = new ParakeetManager();
  const modelsDirectory = directory("parakeet");
  manager.getModelsDir = () => modelsDirectory;
  manager.serverManager.getModelsDir = () => modelsDirectory;
  manager.serverManager.isAvailable = () => false;
  pointCatalogAt(
    "parakeetModels",
    PARAKEET_MODEL,
    `${baseUrl}/parakeet.tar.bz2`,
    PARAKEET_ARCHIVE,
    { extractDir: "policy-download-model" }
  );
  const policy = allowingGate("transcription", PARAKEET_MODEL);
  manager.localModelPolicy = policy.gate;
  return {
    manager,
    policy,
    route: "/parakeet.tar.bz2",
    body: PARAKEET_ARCHIVE,
    transferPath: path.join(modelsDirectory, `${PARAKEET_MODEL}.tar.bz2`),
    download: (onProgress) => manager.downloadParakeetModel(PARAKEET_MODEL, onProgress),
    cancel: () => manager.cancelDownload(),
    isIdle: () => manager.currentDownloadProcess === null,
    installedPath: () => manager.getModelPath(PARAKEET_MODEL),
  };
}

function ggufEngine() {
  const manager = new modelManager.constructor();
  const modelsDirectory = directory("gguf");
  manager.getModelsDir = () => modelsDirectory;
  const { model } = (() => {
    manager.ensureInitialized();
    return manager.findModelById(GGUF_MODEL);
  })();
  // Catalog entries are frozen: give this manager a fixture-sized copy without
  // disabling the real downloader's size or digest checks.
  const fixtureModel = {
    ...model,
    sizeBytes: GGUF_BODY.length,
    draftSizeBytes: GGUF_BODY.length,
    sha256: digest(GGUF_BODY),
    draftSha256: digest(GGUF_BODY),
  };
  const findModelById = manager.findModelById.bind(manager);
  manager.findModelById = (id) => {
    const found = findModelById(id);
    return id === GGUF_MODEL ? { ...found, model: fixtureModel } : found;
  };
  manager.getDownloadUrl = () => `${baseUrl}/model.gguf`;
  manager.getDraftDownloadUrl = () => `${baseUrl}/draft.gguf`;
  const policy = allowingGate("llm", GGUF_MODEL);
  manager.localModelPolicy = policy.gate;
  routes.set("/draft.gguf", serve(GGUF_BODY));
  return {
    manager,
    policy,
    route: "/model.gguf",
    body: GGUF_BODY,
    totalBytes: GGUF_BODY.length * 2,
    transferPath: path.join(modelsDirectory, model.fileName),
    draftPath: path.join(modelsDirectory, model.draftFileName),
    download: (onProgress) =>
      manager.downloadModel(GGUF_MODEL, (percentage, downloadedBytes, totalBytes) =>
        onProgress?.({
          type: "progress",
          percentage,
          downloaded_bytes: downloadedBytes,
          total_bytes: totalBytes,
        })
      ),
    cancel: () => manager.cancelDownload(GGUF_MODEL),
    isIdle: () =>
      manager.activeDownloads.size === 0 &&
      manager.activeRequests.size === 0 &&
      manager.downloadReservations.size === 0,
    installedPath: () => path.join(modelsDirectory, model.fileName),
  };
}

const ENGINES = { whisper: whisperEngine, parakeet: parakeetEngine, gguf: ggufEngine };

test.before(async () => {
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  Module._load = originalLoad;
  fs.rmSync(scratchDirectory, { recursive: true, force: true });
});

for (const [name, build] of Object.entries(ENGINES)) {
  test(`${name}: an allowed download completes through the gate`, async () => {
    const engine = build();
    const corrupt = Buffer.from(engine.body);
    corrupt[0] ^= 0xff;
    routes.set(engine.route, serve(corrupt));

    // Same size, wrong bytes: exercise the real digest check before publishing.
    await assert.rejects(engine.download(), /SHA-256/);
    assert.equal(fs.existsSync(engine.installedPath()), false);
    assert.equal(fs.existsSync(`${engine.transferPath}.tmp`), false);
    assert.equal(engine.isIdle(), true);

    routes.set(engine.route, serve(engine.body));
    const progress = [];

    await engine.download((event) => progress.push(event));

    assert.equal(fs.existsSync(engine.installedPath()), true);
    if (name === "parakeet") {
      for (const file of getRequiredModelFiles(PARAKEET_MODEL)) {
        assert.equal(fs.readFileSync(path.join(engine.installedPath(), file), "utf8"), "weights\n");
      }
      assert.ok(progress.some((event) => event.type === "verifying"));
    } else {
      assert.deepEqual(fs.readFileSync(engine.installedPath()), engine.body);
    }
    const total = engine.totalBytes || engine.body.length;
    assert.ok(
      progress.some(
        (event) =>
          event.type === "progress" &&
          event.downloaded_bytes === total &&
          event.total_bytes === total &&
          event.percentage === 100
      ),
      "real transfer progress must reach the fixture's byte count"
    );
    assert.equal(fs.existsSync(`${engine.transferPath}.tmp`), false);
    assert.equal(engine.isIdle(), true);
    if (engine.draftPath) assert.equal(fs.existsSync(engine.draftPath), true);
    for (const { listeners } of engine.policy.released) assert.deepEqual(listeners, []);
  });

  test(`${name}: a user cancel aborts the transfer and is reported as cancelled`, async () => {
    const engine = build();
    routes.set(engine.route, stall(engine.body));

    const download = engine.download();
    await until(partialStarted(engine.transferPath));
    await engine.cancel();

    await assert.rejects(download, { code: "DOWNLOAD_CANCELLED" });
    assert.equal(fs.existsSync(`${engine.transferPath}.tmp`), false);
    assert.equal(engine.isIdle(), true);

    routes.set(engine.route, serve(engine.body));
    await engine.download();
    assert.equal(fs.existsSync(engine.installedPath()), true);
  });

  test(`${name}: a revocation mid-transfer aborts it with the policy code, not a cancel`, async () => {
    const engine = build();
    routes.set(engine.route, stall(engine.body));

    const download = engine.download();
    await until(partialStarted(engine.transferPath));
    engine.policy.revoke();

    await assert.rejects(download, { code: "POLICY_MODEL_BLOCKED" });
    assert.equal(fs.existsSync(`${engine.transferPath}.tmp`), false);
    assert.equal(fs.existsSync(engine.installedPath()), false);
    assert.equal(engine.isIdle(), true);
    for (const { listeners } of engine.policy.released) assert.deepEqual(listeners, []);

    engine.policy.approve();
    routes.set(engine.route, serve(engine.body));
    await engine.download();
    assert.equal(fs.existsSync(engine.installedPath()), true);
  });
}

test("gguf: the companion draft stops with the same revocation and keeps the finished model", async () => {
  const engine = ggufEngine();
  routes.set(engine.route, serve(engine.body));
  routes.set("/draft.gguf", stall(engine.body));

  const download = engine.download();
  await until(partialStarted(engine.draftPath));
  engine.policy.revoke();

  await assert.rejects(download, { code: "POLICY_MODEL_BLOCKED" });
  assert.equal(fs.existsSync(`${engine.draftPath}.tmp`), false);
  assert.equal(fs.existsSync(engine.draftPath), false);
  assert.equal(fs.statSync(engine.transferPath).size, engine.body.length);
  assert.equal(engine.isIdle(), true);
});

test("gguf: a user cancel during the companion draft keeps the finished model", async () => {
  const engine = ggufEngine();
  routes.set(engine.route, serve(engine.body));
  routes.set("/draft.gguf", stall(engine.body));

  const download = engine.download();
  await until(partialStarted(engine.draftPath));
  await engine.cancel();

  await assert.rejects(download, { code: "DOWNLOAD_CANCELLED" });
  assert.equal(fs.existsSync(`${engine.draftPath}.tmp`), false);
  assert.equal(fs.statSync(engine.transferPath).size, engine.body.length);
  assert.equal(engine.isIdle(), true);
});

test("gguf: a failed download clears its slot, so a retry isn't reported as in progress", async () => {
  const engine = ggufEngine();
  // Deliberate local 404 to test failure cleanup, then restore the fixture route.
  routes.delete(engine.route);

  await assert.rejects(engine.download(), { code: "DOWNLOAD_FAILED" });
  assert.equal(engine.isIdle(), true);

  routes.set(engine.route, serve(engine.body));
  await engine.download();
  assert.equal(fs.existsSync(engine.installedPath()), true);
});

test("gguf: a revocation before the transfer starts takes no download slot", async () => {
  const engine = ggufEngine();
  routes.set(engine.route, serve(engine.body));
  const checkModelValid = engine.manager.checkModelValid.bind(engine.manager);
  engine.manager.checkModelValid = async (modelPath) => {
    engine.policy.revoke();
    return checkModelValid(modelPath);
  };

  await assert.rejects(engine.download(), { code: "POLICY_MODEL_BLOCKED" });
  assert.equal(engine.isIdle(), true);
  assert.equal(fs.existsSync(engine.transferPath), false);
});

test("parakeet: a revocation during extraction kills tar and keeps the finished archive", async (t) => {
  // Windows extracts bz2 archives with the bundled JavaScript fallback, never system tar.
  if (process.platform === "win32") return t.skip("Windows never extracts bz2 with system tar");
  const fakeBin = directory("fake-tar");
  const started = path.join(fakeBin, "started");
  fs.writeFileSync(path.join(fakeBin, "tar"), `#!/bin/sh\ntouch "${started}"\nexec sleep 30\n`, {
    mode: 0o755,
  });
  const originalPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${path.delimiter}${originalPath}`;
  t.after(() => {
    process.env.PATH = originalPath;
  });

  const engine = parakeetEngine();
  routes.set(engine.route, serve(engine.body));

  const startedAt = Date.now();
  const download = engine.download();
  await until(() => fs.existsSync(started));
  engine.policy.revoke();

  await assert.rejects(download, { code: "POLICY_MODEL_BLOCKED" });
  assert.ok(Date.now() - startedAt < 10_000, "tar must not run to its timeout");
  assert.equal(fs.existsSync(engine.transferPath), true);
  assert.equal(
    fs.existsSync(path.join(engine.manager.getModelsDir(), `temp-extract-${PARAKEET_MODEL}`)),
    false
  );
  assert.equal(engine.isIdle(), true);
});
