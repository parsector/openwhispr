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
