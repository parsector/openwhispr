const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { compile } = require("@tailwindcss/node");
const { chromium } = require("playwright");

test("real sidebar badge classes meet 4.5:1 contrast in both themes", async (t) => {
  const src = path.resolve(__dirname, "../../src");
  const sidebar = fs.readFileSync(path.join(src, "components/ControlPanelSidebar.tsx"), "utf8");
  const badges = ["personal-notes", "routines"].map((id) => {
    const match = sidebar.match(new RegExp(`item.id === "${id}" && \\w+ > 0 && \\(\\s*<span className="([^"]+)"`));
    assert.ok(match, `${id} must use the real badge class values`);
    return `<span id="${id}" class="${match[1]}">20</span>`;
  });
  const html = badges.join("");
  const compiler = await compile(fs.readFileSync(path.join(src, "index.css"), "utf8"), {
    base: src,
    onDependency() {},
  });
  const css = compiler.build([...html.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1].split(" ")));
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<style>${css} * { transition: none !important; }</style>${html}`);
  const ratios = {};
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => { document.documentElement.className = theme === "dark" ? "dark" : ""; }, theme);
    ratios[theme] = await page.evaluate(() => {
      const ctx = document.createElement("canvas").getContext("2d");
      const luminance = (color) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const rgb = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
        return rgb.map((value) => {
          value /= 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
      };
      return Object.fromEntries(["personal-notes", "routines"].map((id) => {
        const style = getComputedStyle(document.getElementById(id));
        const fg = luminance(style.color);
        const bg = luminance(style.backgroundColor);
        return [id, (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05)];
      }));
    });
  }
  t.diagnostic(JSON.stringify(ratios));
  for (const [theme, pills] of Object.entries(ratios))
    for (const [name, ratio] of Object.entries(pills))
      assert.ok(ratio >= 4.5, `${theme} ${name}: ${ratio.toFixed(2)}:1`);
});

test("shared unread counts meet 4.5:1 over real folder and Run history backgrounds", async (t) => {
  const src = path.resolve(__dirname, "../../src");
  const read = (file) => fs.readFileSync(path.join(src, file), "utf8");
  const count = read("components/notes/UnreadDot.tsx")
    .split("export function UnreadCount(")[1]
    .match(/<span className="([^"]+)"/);
  assert.ok(count, "use the shared count's real classes");
  const folder = read("components/notes/SpacesTree.tsx").split("function FolderRow(")[1];
  assert.match(folder, /<UnreadCount count=\{unreadCount\}/);
  const states = folder.match(/isActive\s*\? "([^"]+)"\s*: "([^"]+)"/);
  assert.ok(states, "use the folder's real selected and hover classes");
  const panel = read("components/ControlPanel.tsx")
    .match(/className="([^"]*rounded-\(--radius-shell\)[^"]*bg-surface-primary[^"]*)"/);
  assert.ok(panel, "use the actual content panel background");
  const routines = read("components/routines/RoutinesView.tsx");
  assert.ok(
    /<Button size="sm" variant="ghost" onClick=\{\(\) => void showHistory\(routine\.id\)\}>\s*\{t\("routines.history"\)\}\s*<UnreadCount/.test(routines),
    "Run history must use the ghost button and shared count"
  );
  const card = routines.match(/<section key=\{routine.id\} className="([^"]+)"/);
  assert.ok(card, "use the actual routine card background");
  const ghost = read("components/ui/button.tsx").match(/ghost: \[([\s\S]*?)\]\.join\(" "\)/);
  assert.ok(ghost, "use the Run history button's real ghost variant");
  const buttonClass = [...ghost[1].matchAll(/"([^"]+)"/g)].map((match) => match[1]).join(" ");
  const badge = (id) => `<span id="${id}" class="${count[1]}">20</span>`;
  const cases = [
    ["folder-plain", states[2], false],
    ["folder-selected", states[1], false],
    ["folder-hovered", states[2], true],
    ["folder-selected-hovered", states[1], true],
    ["history-plain", buttonClass, false],
    ["history-hovered", buttonClass, true],
  ];
  const html = `<main class="${panel[1]}">${cases.map(([id, classes]) =>
    id.startsWith("history")
      ? `<section class="${card[1]}"><button data-row="${id}" class="${classes}">Run history ${badge(id)}</button></section>`
      : `<div data-row="${id}" class="${classes}">${badge(id)}</div>`
  ).join("")}</main>`;
  const compiler = await compile(read("index.css"), { base: src, onDependency() {} });
  const css = compiler.build([...html.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1].split(" ")));
  const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<style>${css} * { transition: none !important; }</style>${html}`);
  const ratios = {};
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => { document.documentElement.className = theme === "dark" ? "dark" : ""; }, theme);
    ratios[theme] = {};
    for (const [id, , hovered] of cases) {
      await page.mouse.move(1000, 700);
      if (hovered) await page.locator(`[data-row="${id}"]`).hover();
      ratios[theme][id] = await page.evaluate((id) => {
        const element = document.getElementById(id);
        const ctx = document.createElement("canvas").getContext("2d");
        const luminance = (rgb) => rgb.slice(0, 3).map((value) => {
          value /= 255;
          return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
        }).reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0);
        // Paint outermost to innermost: the translucent badge and row fills
        // must be composited over the content panel, never measured alone.
        const backgrounds = [];
        for (let ancestor = element; ancestor; ancestor = ancestor.parentElement)
          backgrounds.unshift(getComputedStyle(ancestor).backgroundColor);
        ctx.fillStyle = "white";
        ctx.fillRect(0, 0, 1, 1);
        for (const color of backgrounds) {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
        }
        const bg = luminance([...ctx.getImageData(0, 0, 1, 1).data]);
        ctx.fillStyle = getComputedStyle(element).color;
        ctx.fillRect(0, 0, 1, 1);
        const fg = luminance([...ctx.getImageData(0, 0, 1, 1).data]);
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      }, id);
    }
  }
  t.diagnostic(JSON.stringify(ratios));
  for (const [theme, badges] of Object.entries(ratios))
    for (const [name, ratio] of Object.entries(badges))
      assert.ok(ratio >= 4.5, `${theme} ${name}: ${ratio.toFixed(2)}:1`);
});
