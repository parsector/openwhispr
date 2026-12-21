const test = require("node:test");
const assert = require("node:assert/strict");
const { createElement } = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function load(t) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-help-controls-" });
  return vite.ssrLoadModule("/components/settings/HelpControls.tsx");
}

test("the desktop has no billing components or billing tone module", async (t) => {
  const ui = await load(t);
  const fs = require("node:fs");
  const path = require("node:path");
  const directory = path.resolve(__dirname, "../../src/components/settings/billing");
  assert.equal(fs.existsSync(directory), false);
  assert.deepEqual(Object.keys(ui).sort(), [
    "DetailRows",
    "HelpBlock",
    "HelpBox",
    "HelpRow",
    "PillButton",
  ]);
});

for (const tone of ["neutral", "info", "warning", "destructive"]) {
  test("Help renders no plan badge, banner or billing action for " + tone, async (t) => {
    const ui = await load(t);
    const html = renderToStaticMarkup(
      createElement(
        ui.HelpBlock,
        {
          title: "Help",
          tone,
          badge: { label: "Monthly", tone },
          action: createElement(ui.PillButton, { variant: "primary" }, "Upgrade"),
        },
        createElement(ui.HelpBox, null, "Support")
      )
    );
    assert.match(html, /Help/);
    assert.match(html, /Support/);
    assert.doesNotMatch(html, /Monthly|Upgrade|<button|role="(?:alert|status)"|ml-1\.5/);
    assert.equal(ui.BillingBanner, undefined);
    assert.equal(ui.PlanName, undefined);
  });
}

test("no plan meter is exported and usage percentages cannot create one", async (t) => {
  const ui = await load(t);
  assert.equal(ui.UsageMeterRow, undefined);
  assert.equal(ui.UsageValueRow, undefined);
  for (const percent of [140, -5, 40]) {
    const html = renderToStaticMarkup(createElement(ui.HelpRow, { percent }, "Support"));
    assert.doesNotMatch(html, /width:|progressbar|percent=/);
  }
});

test("PillButton busy is disabled, spins and keeps its label", async (t) => {
  const ui = await load(t);
  const html = renderToStaticMarkup(
    createElement(ui.PillButton, { variant: "primary", busy: true }, "Upgrade")
  );
  assert.match(html, /<button[^>]*\sdisabled(=""|\s|>)/);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /animate-spin/);
  assert.match(html, /Upgrade/);
  const idle = renderToStaticMarkup(
    createElement(ui.PillButton, { variant: "primary" }, "Upgrade")
  );
  assert.doesNotMatch(idle, /\sdisabled=""/);
  assert.doesNotMatch(idle, /aria-busy/);
});

test("PillButton names its variant, so a test reads it without parsing classes", async (t) => {
  const ui = await load(t);
  const primary = renderToStaticMarkup(createElement(ui.PillButton, { variant: "primary" }, "A"));
  const secondary = renderToStaticMarkup(
    createElement(ui.PillButton, { variant: "secondary" }, "B")
  );
  assert.match(primary, /data-variant="primary"/);
  assert.match(secondary, /data-variant="secondary"/);
});

test("Help detail rows accept isolated values and detect the label direction", async (t) => {
  const ui = await load(t);
  const html = renderToStaticMarkup(
    createElement(ui.DetailRows, {
      rows: [{ label: "الأعضاء", value: createElement("bdi", null, "12") }],
    })
  );
  assert.match(html, /<bdi>12<\/bdi>/);
  assert.match(html, /<span dir="auto"[^>]*><bdi>/);
  assert.match(html, /<span dir="auto"[^>]*>الأعضاء<\/span>/);
});

test("markup holds no hard-coded colours", async (t) => {
  const ui = await load(t);
  const html = [
    createElement(ui.HelpBlock, { title: "A" }, createElement(ui.HelpBox, null, "x")),
    createElement(ui.HelpRow, null, "Example"),
    createElement(ui.PillButton, { variant: "secondary" }, "Help"),
    createElement(ui.DetailRows, { rows: [{ label: "a", value: "b" }] }),
  ]
    .map((el) => renderToStaticMarkup(el))
    .join("");
  assert.doesNotMatch(html, /#[0-9a-fA-F]{3,8}\b|rgb\(/);
});
