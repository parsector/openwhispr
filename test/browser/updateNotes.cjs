/* global window, document, getComputedStyle */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

process.env.RAYON_NUM_THREADS ??= "2";
const repo = path.join(__dirname, "../..");
const src = path.join(repo, "src");
const screenshotDir = process.env.UPDATE_NOTES_SCREENSHOT_DIR;
const notes = fs
  .readFileSync(path.join(repo, "CHANGELOG.md"), "utf8")
  .split("## [1.17.1]")[1]
  .split("\n## [")[0];
const actualNotes = `## [1.17.1]${notes}`.trim();

test("update panel renders markdown, omits absent notes, and contains long notes in both themes", async (t) => {
  const entry = path.join(src, "update-notes.browser.tsx");
  fs.copyFileSync(path.join(__dirname, "fixtures/update-notes.tsx"), entry);
  t.after(() => fs.rmSync(entry, { force: true }));
  const { createServer } = await import("vite");
  const server = await createServer({
    root: src,
    configFile: path.join(src, "vite.config.mjs"),
    plugins: [
      {
        name: "update-notes-fixture",
        enforce: "pre",
        resolveId(source) {
          if (source.endsWith("/stores/settingsStore")) return "\0update-notes-settings";
        },
        load(id) {
          if (id === "\0update-notes-settings")
            return `
          const settings = { autoUpdatesEnabled: true, setAutoUpdatesEnabled() {} };
          export const useSettingsStore = (selector) => selector(settings);
        `;
        },
        configureServer(vite) {
          vite.middlewares.use("/update-notes.fixture.json", (_req, res) => {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify(actualNotes));
          });
          vite.middlewares.use("/update-notes.browser.html", async (_req, res, next) => {
            try {
              const html = await vite.transformIndexHtml(
                "/update-notes.browser.html",
                '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Update notes</title></head><body><div id="root"></div><script type="module" src="/update-notes.browser.tsx"></script></body></html>'
              );
              res.setHeader("Content-Type", "text/html");
              res.end(html);
            } catch (error) {
              next(error);
            }
          });
        },
      },
    ],
    server: { port: 0, strictPort: false, host: "127.0.0.1" },
  });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch({
    executablePath: process.env.UPDATE_NOTES_CHROMIUM_PATH || chromium.executablePath(),
    args: ["--no-sandbox"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 800, height: 700 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/update-notes.browser.html`);
  await page.getByText("What's new in v1.17.1", { exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  const update = (payload) => page.evaluate((value) => window.setUpdateNotes(value), payload);

  await t.test("realistic markdown renders as elements with external links", async () => {
    await update(
      "## Release notes\n\nA **clearer** update with `inline code`.\n\n### Added\n\n- **Snooze any Todo** until tomorrow.\n- Read the [release details](https://openwhispr.com/releases).\n\n### Fixed\n\n- Dates agree everywhere."
    );
    await page.getByRole("heading", { name: "Release notes" }).waitFor();
    assert.equal(
      await page
        .locator("h3")
        .filter({ hasText: /^Added$/ })
        .count(),
      1
    );
    assert.equal(await page.locator("strong").count(), 2);
    assert.equal(await page.locator("code").textContent(), "inline code");
    assert.equal(await page.locator("ul > li").count(), 3);
    const link = page.getByRole("link", { name: "release details" });
    assert.equal(await link.getAttribute("href"), "https://openwhispr.com/releases");
    assert.equal(await link.getAttribute("target"), "_blank");
    assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
    assert.doesNotMatch(await page.locator("main").innerText(), /##|\*\*|`inline code`/);
  });

  await t.test("absent or empty notes add no heading, spacing or scroll area", async () => {
    const heights = [];
    for (const payload of [undefined, null, "", "  \n", [], [{ version: "1.17.1", note: "" }]]) {
      await update(payload);
      await page.getByRole("heading", { name: "Release notes" }).waitFor({ state: "detached" });
      assert.equal(await page.getByText(/What's new/).count(), 0);
      assert.equal(await page.locator(".overflow-y-auto").count(), 0);
      heights.push((await page.locator("main").boundingBox()).height);
    }
    assert.equal(new Set(heights).size, 1);
  });

  await t.test(
    "actual 1.17.1 notes and very long notes scroll without moving controls",
    async () => {
      for (const width of [800, 412]) {
        await page.setViewportSize({ width, height: 700 });
        for (const theme of ["light", "dark"]) {
          await page.evaluate(
            (dark) => document.documentElement.classList.toggle("dark", dark),
            theme === "dark"
          );
          await update(actualNotes);
          await page.getByRole("heading", { name: "[1.17.1] - 2026-12-10" }).waitFor();
          const scroll = page.locator(".overflow-y-auto");
          assert.equal(await scroll.count(), 1);
          await scroll.evaluate((element) => {
            element.scrollTop = 0;
          });
          const measure = await scroll.evaluate((element) => {
            const heading = element.querySelector("h3");
            const style = getComputedStyle(heading);
            return {
              height: element.clientHeight,
              contentHeight: element.scrollHeight,
              width: element.clientWidth,
              contentWidth: element.scrollWidth,
              fontSize: style.fontSize,
              marginTop: parseFloat(style.marginTop),
              marginBottom: parseFloat(style.marginBottom),
              overflow: getComputedStyle(element).overflowY,
            };
          });
          assert.ok(measure.contentHeight > measure.height);
          assert.ok(measure.height <= 256);
          assert.ok(measure.contentWidth <= measure.width);
          assert.equal(measure.fontSize, "12px");
          assert.ok(measure.marginTop > measure.marginBottom);
          assert.equal(measure.overflow, "auto");
          const controls = page.getByRole("button", { name: "Check for Updates", exact: true });
          const before = await controls.boundingBox();
          if (screenshotDir) {
            fs.mkdirSync(screenshotDir, { recursive: true });
            await page.screenshot({
              path: path.join(screenshotDir, `updates-1.17.1-${width}-${theme}.png`),
              animations: "disabled",
            });
          }
          await update(actualNotes.repeat(50));
          await page.waitForFunction(() => document.querySelectorAll("h3").length > 100);
          assert.deepEqual(await controls.boundingBox(), before);
          assert.ok(before.y + before.height <= 700, "controls remain in view");
          await scroll.evaluate((element) => {
            element.scrollTop = element.scrollHeight;
          });
          assert.ok(await scroll.evaluate((element) => element.scrollTop > 0));
          assert.deepEqual(await controls.boundingBox(), before);
        }
      }
    }
  );
  assert.deepEqual(errors, []);
});
