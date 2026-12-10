/* global document, getComputedStyle */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

process.env.RAYON_NUM_THREADS ??= "2";
const repo = path.join(__dirname, "../..");
const src = path.join(repo, "src");
const browserPath = process.env.TODO_CHROMIUM_PATH || chromium.executablePath();
const screenshotDir = process.env.TODO_SCREENSHOT_DIR;

test("todo dates and actions occupy mutually exclusive boxes in every bucket and theme", async (t) => {
  const entry = path.join(src, "todo-row-actions.browser.tsx");
  fs.copyFileSync(path.join(__dirname, "fixtures/todo-row-actions.tsx"), entry);
  t.after(() => fs.rmSync(entry, { force: true }));
  const { createServer } = await import("vite");
  const server = await createServer({
    root: src,
    configFile: path.join(src, "vite.config.mjs"),
    plugins: [
      {
        name: "todo-row-fixture",
        configureServer(vite) {
          vite.middlewares.use("/todo-row-actions.browser.html", async (_req, res, next) => {
            try {
              const html = await vite.transformIndexHtml(
                "/todo-row-actions.browser.html",
                '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Todo row actions</title></head><body><div id="root"></div><script type="module" src="/todo-row-actions.browser.tsx"></script></body></html>'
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
  const browser = await chromium.launch({ executablePath: browserPath, args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 }, timezoneId: "UTC" });
  await page.clock.install({ time: new Date("2026-12-10T10:00:00Z") });
  await page.goto(
    `http://127.0.0.1:${server.httpServer.address().port}/todo-row-actions.browser.html`
  );
  await page.locator("article").first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  const measurements = [];
  const failures = [];
  const measure = async (row, theme, state) => {
    const result = await row.evaluate((article) => {
      const read = (element) => {
        if (!element) return null;
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return {
          display: style.display,
          visibility: style.visibility,
          opacity: style.opacity,
          gap: style.columnGap,
          transitionDuration: style.transitionDuration,
          transitionProperty: style.transitionProperty,
          rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height, right: rect.right },
        };
      };
      const titleText = document.createRange();
      titleText.selectNodeContents(article.querySelector(".whitespace-pre-wrap"));
      return {
        bucket: article.parentElement.dataset.case,
        dateText: article.querySelector("[data-todo-date]")?.textContent.trim(),
        date: read(article.querySelector("[data-todo-date]")),
        actions: read(article.querySelector("[data-todo-actions]")),
        zone: read(article.querySelector("[data-todo-date-column]")),
        title: read(article.querySelector(".whitespace-pre-wrap")),
        titleText: titleText.getBoundingClientRect().toJSON(),
        actionItems: [...article.querySelector("[data-todo-actions]").children].map(read),
        controls: [
          ...article.querySelectorAll(
            "[data-todo-actions] > button, [data-todo-actions] > details > summary"
          ),
        ].map((control) => ({
          label: control.getAttribute("aria-label") || control.textContent,
          rect: read(control).rect,
        })),
      };
    });
    measurements.push({ theme, state, ...result });
    const { date, actions } = result;
    // At rest the transparent actions reserve their intrinsic width, keeping the
    // title still. Only exposed rectangles can collide; record raw boxes too.
    const exposed = (element) =>
      element &&
      element.display !== "none" &&
      element.visibility === "visible" &&
      Number(element.opacity) > 0;
    const intersects =
      exposed(date) &&
      exposed(actions) &&
      date.rect.width > 0 &&
      date.rect.height > 0 &&
      actions.rect.width > 0 &&
      actions.rect.height > 0 &&
      date.rect.x < actions.rect.right &&
      actions.rect.x < date.rect.right &&
      date.rect.y < actions.rect.y + actions.rect.height &&
      actions.rect.y < date.rect.y + date.rect.height;
    const prefix = `${theme}/${result.bucket}/${state}`;
    if (intersects) failures.push(`${prefix}: date and action rectangles intersect`);
    const active = !["rest", "leaving-hover"].includes(state);
    if (active && date && date.display !== "none")
      failures.push(
        `${prefix}: date remains in layout (display=${date.display}, opacity=${date.opacity})`
      );
    if (active && (actions.display === "none" || actions.opacity !== "1"))
      failures.push(`${prefix}: actions are not fully shown`);
    if (!active && (!exposed(date) || exposed(actions)))
      failures.push(`${prefix}: rest must expose only the date`);
    if (/\b(opacity|all)\b/.test(actions.transitionProperty) && actions.transitionDuration !== "0s")
      failures.push(`${prefix}: fading actions can overlap the date when leaving hover`);
    const rest = measurements.find(
      (item) => item.theme === theme && item.bucket === result.bucket && item.state === "rest"
    );
    if (rest && active) {
      // The title column gains space when Snooze disappears; the text stays put.
      assert.deepEqual(result.titleText, rest.titleText, `${prefix}: title must stay still`);
      assert.equal(actions.rect.right, rest.date.rect.right, `${prefix}: shared right edge`);
      assert.equal(
        actions.rect.y + actions.rect.height / 2,
        rest.date.rect.y + rest.date.rect.height / 2,
        `${prefix}: shared vertical axis`
      );
    }
    return result;
  };
  const assertUndatedSpacing = (current, dated) => {
    assert.deepEqual(
      current.controls.map((control) => control.label),
      ["Complete", "Reject", "Todo actions"]
    );
    assert.equal(current.actionItems.length, 3, "no sizing spacer or Snooze popover");
    assert.equal(current.actions.gap, dated.actions.gap, "same standard group gap");
    const gap = Number.parseFloat(current.actions.gap);
    assert.equal(gap, 2, "standard gap-0.5 spacing");
    for (let index = 1; index < current.actionItems.length; index++) {
      assert.equal(
        current.actionItems[index].rect.x - current.actionItems[index - 1].rect.right,
        gap,
        "adjacent actions have exactly the group's gap"
      );
    }
    assert.equal(current.actions.rect.right, dated.actions.rect.right, "same group right edge");
  };
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("DOM.enable");
  await cdp.send("CSS.enable");
  const { root } = await cdp.send("DOM.getDocument");
  const { nodeIds } = await cdp.send("DOM.querySelectorAll", {
    nodeId: root.nodeId,
    selector: "article",
  });
  for (const theme of ["light", "dark"]) {
    await page.evaluate(
      (dark) => document.documentElement.classList.toggle("dark", dark),
      theme === "dark"
    );
    await page.mouse.move(0, 0);
    const rows = await page.locator("article").all();
    for (const row of rows) await measure(row, theme, "rest");
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      await page.screenshot({ path: path.join(screenshotDir, `${theme}-rest.png`) });
    }
    for (const row of rows) {
      await row.hover();
      const current = await measure(row, theme, "hover");
      const undated = ["no-date", "empty-date"].includes(current.bucket);
      assert.equal(
        await row.locator('button[aria-label^="Snooze"]').count(),
        undated || current.bucket === "snoozed" ? 0 : 1,
        `${theme}/${current.bucket}: only dated, unparked rows render Snooze`
      );
      if (undated) {
        const dated = measurements.find(
          (item) => item.theme === theme && item.bucket === "tomorrow" && item.state === "hover"
        );
        assertUndatedSpacing(current, dated);
        assert.equal(current.title.rect.x, dated.title.rect.x, "same title start");
      }
    }
    for (const nodeId of nodeIds)
      await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: ["hover"] });
    await page.waitForTimeout(150);
    if (screenshotDir)
      await page.screenshot({ path: path.join(screenshotDir, `${theme}-hover.png`) });
    await page.mouse.move(0, 0);
    for (const nodeId of nodeIds)
      await cdp.send("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: [] });
    // Sample any opacity transition halfway through: the old fade leaves the
    // returning date painted over the still-visible action group. The fixed
    // instant swap has no such transition to pause.
    await page.evaluate(() => {
      for (const animation of document.getAnimations()) {
        if (
          animation.transitionProperty === "opacity" &&
          animation.effect.target.matches("[data-todo-actions]")
        ) {
          animation.pause();
          animation.currentTime = Number(animation.effect.getTiming().duration) / 2;
        }
      }
    });
    for (const row of rows) await measure(row, theme, "leaving-hover");
    if (screenshotDir)
      await page.screenshot({ path: path.join(screenshotDir, `${theme}-leaving-hover.png`) });
    await page.evaluate(() => document.getAnimations().forEach((animation) => animation.finish()));
    for (const row of rows) {
      await row.locator(":scope > button").focus();
      await measure(row, theme, "focus");
      await row.locator("summary").click();
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.activeElement.blur());
      const open = await measure(row, theme, "menu-open");
      if (["no-date", "empty-date"].includes(open.bucket)) {
        const dated = measurements.find(
          (item) => item.theme === theme && item.bucket === "tomorrow" && item.state === "hover"
        );
        assertUndatedSpacing(open, dated);
      }
      if (screenshotDir && (await row.locator("..").getAttribute("data-case")) === "no-date")
        await page.screenshot({ path: path.join(screenshotDir, `${theme}-undated-overflow.png`) });
      await page.keyboard.press("Escape");
      await measure(row, theme, "rest");
    }
    for (const id of ["tomorrow", "no-date", "empty-date", "snoozed"]) {
      const row = page.locator(`[data-case="${id}"] article`);
      await row.locator(":scope > button").focus();
      const labels =
        id === "tomorrow"
          ? ["Complete", "Snooze", "Reject", "Todo actions"]
          : ["Complete", "Reject", "Todo actions"];
      for (const label of labels) {
        await page.keyboard.press("Tab");
        assert.equal(
          await page.evaluate(
            () =>
              document.activeElement.getAttribute("aria-label") ||
              document.activeElement.textContent
          ),
          label,
          `${theme}/${id}: keyboard order`
        );
      }
    }
    const editable = page.locator('[data-case="tomorrow"] article');
    await editable.hover();
    const before = await measure(editable, theme, "before-clear");
    await editable.locator("summary").click();
    await editable.locator('input[type="date"]').fill("");
    assert.equal(await editable.locator('button[aria-label^="Snooze"]').count(), 0);
    const after = await measure(editable, theme, "after-clear");
    assert.deepEqual(after.titleText, before.titleText, "clearing the date keeps the title still");
    assertUndatedSpacing(after, before);
    await editable.locator("summary").click();
    await editable.locator('input[type="date"]').fill("2026-12-11");
    assert.equal(await editable.locator('button[aria-label^="Snooze"]').count(), 1);
    await page.mouse.move(0, 0);
    await page.evaluate(() => document.activeElement.blur());
  }
  if (screenshotDir)
    fs.writeFileSync(
      path.join(screenshotDir, "rectangles.json"),
      `[\n${measurements.map((item) => `  ${JSON.stringify(item)}`).join(",\n")}\n]\n`
    );
  assert.deepEqual(failures, [], failures.join("\n"));
});
