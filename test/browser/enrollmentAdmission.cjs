const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const createTempDir = require("../lib/tempDir");
const { chromium } = require("playwright");

test("enrolment shows ready rows only, refreshes analysis counts, and cancels polling on close", async (t) => {
  const repo = path.join(__dirname, "../..");
  const root = path.join(repo, "src");
  const html = path.join(root, "b45-admission.browser.html");
  const tsx = path.join(root, "b45-admission.browser.tsx");
  fs.writeFileSync(
    html,
    fs
      .readFileSync(path.join(__dirname, "fixtures/people-proof.html"), "utf8")
      .replace("/people-proof.tsx", "/b45-admission.browser.tsx")
  );
  fs.copyFileSync(path.join(__dirname, "fixtures/people-proof.tsx"), tsx);
  t.after(() => {
    fs.rmSync(html, { force: true });
    fs.rmSync(tsx, { force: true });
  });
  const cacheDir = createTempDir("b45-vite-");
  t.after(() => fs.rmSync(cacheDir, { recursive: true, force: true }));
  const { createServer } = await import("vite");
  const server = await createServer({
    root,
    cacheDir,
    configFile: path.join(root, "vite.config.mjs"),
    server: { port: 0, host: "127.0.0.1" },
  });
  await server.listen();
  t.after(() => server.close());
  await server.transformRequest("/b45-admission.browser.tsx");
  await server.environments.client.depsOptimizer?.scanProcessing;
  await server.waitForRequestsIdle();
  const executablePath = process.env.PEOPLE_CHROMIUM_PATH || chromium.executablePath();
  assert.ok(fs.existsSync(executablePath), "Chromium is required for this gate");
  const browser = await chromium.launch({ executablePath, headless: true, args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/b45-admission.browser.html`,
    { waitUntil: "domcontentloaded" }
  );
  await page.locator('[data-enroll-trigger="1"]').waitFor();
  await page.evaluate(() => {
    window.admissionCalls = 0;
    window.admissionReady = false;
    window.electronAPI.listVoiceEnrollmentCandidates = async () => {
      window.admissionCalls++;
      return {
        candidates: window.admissionReady
          ? [
              {
                id: "ready-span",
                profileId: 1,
                noteId: 42,
                noteTitle: "Ready audio",
                meetingDate: "2026-11-30",
                rowIds: ["row"],
                track: "mic",
                startSample: 6000,
                endSample: 90000,
                durationSeconds: 3.5,
                everCorrected: false,
              },
            ]
          : [],
        reasons: {
          short: 0,
          long: 0,
          audio: 0,
          overlap: 0,
          uncertain: 0,
          reviewed: 0,
          limit: 0,
          resolution: 0,
          analysing: window.admissionReady ? 1 : 2,
        },
      };
    };
  });
  await page.locator('[data-enroll-trigger="1"]').click();
  const panel = page.getByRole("dialog", { name: /Enrol voice/ });
  await panel.getByText("Analysing audio — 0 ready, 2 remaining").waitFor();
  assert.equal(await panel.getByRole("button", { name: "Listen", exact: true }).count(), 0);
  assert.equal(await panel.getByRole("button", { name: "Approve", exact: true }).count(), 0);
  assert.equal(await panel.getByText("No suitable spans").count(), 0);
  const screenshots = process.env.B45_ARTIFACT_DIR;
  for (const width of [1440, 412]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(
        (dark) => document.documentElement.classList.toggle("dark", dark),
        theme === "dark"
      );
      if (screenshots) {
        fs.mkdirSync(screenshots, { recursive: true });
        await page.screenshot({ path: path.join(screenshots, `${width}-${theme}-analysing.png`) });
      }
      assert.equal(await panel.getByRole("button", { name: "Listen", exact: true }).count(), 0);
    }
  }
  await page.evaluate(() => {
    window.admissionReady = true;
  });
  await panel.getByText("Analysing audio — 1 ready, 1 remaining").waitFor();
  assert.equal(await panel.getByRole("button", { name: "Listen", exact: true }).count(), 1);
  assert.equal(
    await panel.getByRole("button", { name: "Approve", exact: true }).isDisabled(),
    true
  );
  await panel.getByRole("button", { name: "Cancel", exact: true }).click();
  await page.waitForTimeout(1100);
  const before = await page.evaluate(() => window.admissionCalls);
  await page.waitForTimeout(1100);
  assert.equal(await page.evaluate(() => window.admissionCalls), before);
});
