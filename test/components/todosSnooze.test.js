const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const i18next = require("i18next");
const { I18nextProvider } = require("react-i18next");
const en = require("../../src/locales/en/translation.json");
const { installBrowserGlobals } = require("../lib/rendererTestHarness");

const OriginalDate = Date;
const fixedNow = new Date(2026, 11, 9, 12);
const wake = new Date(2026, 11, 10, 9).toISOString();
const todo = (id, patch = {}) => ({
  id,
  text: `Send report ${id}`,
  status: "open",
  direction: "owe",
  due_date: "2026-12-07",
  snoozed_until: null,
  created_at: "2026-12-01",
  person: null,
  quote: null,
  source_note_id: "1",
  source_note_title: "Work",
  mention_count: 1,
  pinned_fields: "[]",
  source_removed: 0,
  ...patch,
});
const actions = { onComplete() {}, onReject() {}, onDue() {}, onPerson() {}, onOpenNote() {} };
let browser, TodoRow, TodosView, useTodosStore, createRoot, i18n;

test.before(async (t) => {
  const { Window } = await import("happy-dom");
  browser = new Window();
  const globals = { React, IS_REACT_ACT_ENVIRONMENT: true };
  for (const key of [
    "document",
    "navigator",
    "Node",
    "NodeFilter",
    "Element",
    "HTMLElement",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "MutationObserver",
    "KeyboardEvent",
    "MouseEvent",
    "PointerEvent",
    "FocusEvent",
    "Event",
    "CustomEvent",
    "ResizeObserver",
    "DOMRect",
  ])
    globals[key] = browser[key];
  for (const key of ["getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"])
    globals[key] = browser[key].bind(browser);
  installBrowserGlobals(t, { windowInstance: browser, globals });
  ({ createRoot } = require("react-dom/client"));
  TodoRow = require("../../src/components/todos/TodoRow.tsx").default;
  TodosView = require("../../src/components/todos/TodosView.tsx").default;
  ({ useTodosStore } = require("../../src/stores/todosStore.ts"));
  i18n = i18next.createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });
});
test.after(() => browser.close());

function clock(t, initial = fixedNow) {
  let time = initial.getTime();
  global.Date = class extends OriginalDate {
    constructor(...args) {
      super(...(args.length ? args : [time]));
    }
    static now() {
      return time;
    }
  };
  t.after(() => {
    global.Date = OriginalDate;
  });
  return (value) => {
    time = value.getTime();
  };
}
const translated = (element) => React.createElement(I18nextProvider, { i18n }, element);
const rowElement = (row, props = {}) => React.createElement(TodoRow, { ...actions, row, ...props });
function staticRow(row, props) {
  const host = browser.document.createElement("div");
  host.innerHTML = renderToStaticMarkup(translated(rowElement(row, props)));
  return host;
}
async function mount(t, element) {
  const host = browser.document.createElement("div");
  browser.document.body.append(host);
  const root = createRoot(host);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
  });
  await React.act(async () => root.render(translated(element)));
  return host;
}
const click = (element) => React.act(async () => element.click());

test("snoozed row keeps its true date, amber date state, full title and muted wake metadata", (t) => {
  clock(t);
  const host = staticRow(todo("muted", { snoozed_until: wake }), { onSnooze: async () => {} });
  assert.ok(host.querySelector('article[data-snoozed="true"]'));
  assert.equal(host.querySelector("article").hasAttribute("data-overdue"), false);
  const date = host.querySelector("[data-todo-date-column] > span");
  assert.equal(date.textContent, "7 Dec");
  assert.match(date.getAttribute("title"), /Monday, December 7, 2026/);
  assert.match(date.className, /text-amber-solid/);
  assert.match(date.className, /dark:text-/);
  assert.doesNotMatch(date.className, /text-red-solid/);
  const title = [...host.querySelectorAll("div")].find(
    (item) => item.textContent === "Send report muted"
  );
  assert.match(title.className, /text-primary/);
  assert.doesNotMatch(title.className, /opacity|text-secondary/);
  assert.doesNotMatch(host.querySelector("article").className, /opacity/);
  const meta = host.querySelector("button").nextElementSibling.querySelector(".text-secondary");
  assert.match(meta.textContent, /Work· snoozed until Thu.*09:00/);
  assert.equal(host.querySelector('button[aria-label^="Snooze"]'), null);
});

test("rendered date classes and computed tones distinguish all four urgency states in both themes", async (t) => {
  const advance = clock(t);
  const cases = [
    ["late", "2026-12-07", null, "red-solid"],
    ["parked", "2026-12-07", wake, "amber-solid"],
    ["today", "2026-12-09", null, "brand"],
    ["tomorrow", "2026-12-10", null, "brand"],
    ["saturday", "2026-12-12", null, "brand"],
    ["sunday", "2026-12-13", null, "brand"],
    ["later", "2026-12-14", null, "secondary"],
    ["parked-soon", "2026-12-10", wake, "amber-solid"],
    ["undated", null, null, "secondary"],
  ];
  let html = cases
    .map(
      ([id, due_date, snoozed_until]) =>
        `<div id="${id}">${renderToStaticMarkup(translated(rowElement(todo(id, { due_date, snoozed_until }))))}</div>`
    )
    .join("");
  advance(new OriginalDate(2026, 11, 11, 12));
  cases.push(["monday-from-friday", "2026-12-14", null, "brand"]);
  html += `<div id="monday-from-friday">${renderToStaticMarkup(translated(rowElement(todo("monday", { due_date: "2026-12-14" }))))}</div>`;

  const { compile } = require("@tailwindcss/node");
  const fs = require("node:fs");
  const path = require("node:path");
  const src = path.resolve(__dirname, "../../src");
  const compiler = await compile(fs.readFileSync(path.join(src, "index.css"), "utf8"), {
    base: src,
    onDependency() {},
  });
  const css = compiler.build(
    [...html.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1].split(" "))
  );
  const chrome = await require("playwright").chromium.launch({
    headless: true,
    args: ["--no-sandbox"],
  });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  await page.setContent(`<style>${css} * { transition: none !important; }</style>${html}`);
  const blueByTheme = [];
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => {
      document.documentElement.className = theme;
    }, theme);
    const colors = {};
    for (const [id, , , tone] of cases) {
      const actual = await page
        .locator(`#${id} [data-todo-date-column] > span`)
        .first()
        .evaluate(
          (date, { tone, theme, id }) => {
            const probe = document.createElement("span");
            // Resolve through the real theme variables, including their dark overrides.
            probe.style.color = `var(--color-${tone === "brand" ? "brand-text" : tone === "secondary" ? "text-secondary" : tone})`;
            if (theme === "dark" && (tone === "red-solid" || tone === "amber-solid"))
              probe.style.color = `color-mix(in srgb, var(--color-${tone}) 80%, var(--color-text-primary))`;
            if (theme === "dark" && tone === "secondary" && id !== "undated")
              probe.style.color = "color-mix(in oklab, var(--color-text-primary) 80%, transparent)";
            document.body.append(probe);
            const expected = getComputedStyle(probe).color;
            probe.remove();
            return { classes: [...date.classList], color: getComputedStyle(date).color, expected };
          },
          { tone, theme, id }
        );
      assert.ok(actual.classes.includes(`text-${tone}`), `${theme} ${id}: text-${tone}`);
      assert.equal(actual.color, actual.expected, `${theme} ${id}: computed tone`);
      if (tone === "brand") {
        assert.ok(actual.classes.includes("bg-brand-surface"), `${theme} ${id}: primary surface`);
        assert.doesNotMatch(actual.classes.join(" "), /amber|red-solid/);
      }
      colors[id] = actual.color;
    }
    assert.equal(new Set([colors.late, colors.parked, colors.today, colors.later]).size, 4, theme);
    blueByTheme.push(colors.today);
  }
  assert.notEqual(blueByTheme[0], blueByTheme[1], "blue uses the existing dark variant");
});

test("only late open owed rows offer the tab-reachable hover and focus snooze control", (t) => {
  clock(t);
  const props = { onSnooze: async () => {} };
  const host = staticRow(todo("late"), props);
  const control = host.querySelector('button[aria-label="Snooze, 2 days late"]');
  assert.ok(control);
  assert.equal(control.disabled, false);
  assert.notEqual(control.tabIndex, -1);
  assert.match(control.className, /focus-visible:outline/);
  const [label, pill] = control.children;
  assert.equal(label.textContent, "2 days late");
  assert.doesNotMatch(label.className, /^invisible/);
  assert.match(label.className, /group-hover:invisible/);
  assert.match(label.className, /group-focus-within:invisible/);
  assert.match(label.className, /group-focus-visible\/snooze:invisible/);
  assert.equal(pill.textContent, "Snooze");
  assert.match(pill.className, /invisible group-hover:visible/);
  assert.match(pill.className, /group-focus-within:visible/);
  assert.match(pill.className, /group-focus-visible\/snooze:visible/);
  assert.equal(control.parentElement.getAttribute("data-todo-date-column"), "true");
  assert.match(control.parentElement.className, /w-\[76px\]/);
  for (const patch of [
    { direction: "waiting" },
    { due_date: null },
    { due_date: "2026-12-10" },
    { status: "proposed" },
    { status: "completed" },
    { snoozed_until: wake },
  ]) {
    assert.equal(
      staticRow(todo("ineligible", patch), props).querySelector('button[aria-label^="Snooze"]'),
      null
    );
  }
});

test("popover offers only presets, dismisses with Escape, and closes after a successful choice", async (t) => {
  clock(t);
  const chosen = [];
  const host = await mount(
    t,
    rowElement(todo("late"), { onSnooze: async (row, until) => chosen.push([row.id, until]) })
  );
  const trigger = host.querySelector('button[aria-label^="Snooze"]');
  await click(trigger);
  let popover = browser.document.querySelector('[role="dialog"][aria-label="Snooze"]');
  assert.ok(popover);
  assert.deepEqual(
    [...popover.querySelectorAll("button > span:first-child")].map((span) => span.textContent),
    ["Later today", "Tomorrow", "Weekend", "Next week"]
  );
  assert.equal(popover.querySelector("input"), null);
  await React.act(async () =>
    popover.dispatchEvent(new browser.KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  );
  assert.equal(browser.document.querySelector('[role="dialog"]'), null);
  assert.equal(chosen.length, 0);
  await click(trigger);
  popover = browser.document.querySelector('[role="dialog"]');
  await click(
    [...popover.querySelectorAll("button")].find((button) =>
      button.textContent.startsWith("Tomorrow")
    )
  );
  assert.deepEqual(chosen, [["late", wake]]);
  assert.equal(browser.document.querySelector('[role="dialog"]'), null);
});

test("a popover left open past 17:00 cannot write the expired later-today choice", async (t) => {
  const advance = clock(t, new OriginalDate(2026, 11, 9, 17));
  const chosen = [];
  const host = await mount(
    t,
    rowElement(todo("cutoff"), { onSnooze: async (_, until) => chosen.push(until) })
  );
  await click(host.querySelector('button[aria-label^="Snooze"]'));
  advance(new OriginalDate(2026, 11, 9, 17, 0, 0, 1));
  await click(browser.document.querySelector('[role="dialog"] button'));
  assert.deepEqual(chosen, []);
  assert.equal(browser.document.querySelectorAll('[role="dialog"] button').length, 3);
  assert.match(browser.document.querySelector('[role="dialog"] button').textContent, /^Tomorrow/);
});

test("failed snooze stays open with inline feedback and can be retried", async (t) => {
  clock(t);
  let attempts = 0;
  const host = await mount(
    t,
    rowElement(todo("retry"), {
      onSnooze: async () => {
        if (++attempts === 1) throw new Error("save failed");
      },
    })
  );
  await click(host.querySelector('button[aria-label^="Snooze"]'));
  await click(browser.document.querySelector('[role="dialog"] button'));
  assert.equal(
    browser.document.querySelector('[role="alert"]').textContent,
    "Could not snooze. Try again."
  );
  await click(browser.document.querySelector('[role="dialog"] button'));
  assert.equal(attempts, 2);
  assert.equal(browser.document.querySelector('[role="dialog"]'), null);
});

test("TodosView saves only snoozed_until, keeps row position, and refreshes counts at wake time", async (t) => {
  const advance = clock(t);
  let rows = [
    todo("late"),
    todo("muted", { snoozed_until: wake }),
    todo("future", { due_date: "2026-12-20" }),
  ];
  const updates = [];
  browser.electronAPI = {
    isDebugEnabled: async () => false,
    commitmentsList: async () => rows,
    commitmentsProposalsList: async () => [],
    commitmentsOverdueCount: async () =>
      rows.filter((item) => require("../../src/helpers/commitments/overdue").isOverdue(item))
        .length,
    onCommitmentsUpdated: () => () => {},
    commitmentsUpdate: async (id, patch) => {
      updates.push([id, patch]);
      rows = rows.map((item) => (item.id === id ? { ...item, ...patch } : item));
      return rows.find((item) => item.id === id);
    },
  };
  const previous = useTodosStore.getState();
  t.after(async () => {
    await React.act(async () => useTodosStore.setState(previous));
  });
  useTodosStore.setState({ rows: [], filter: null, showArchived: false });
  const host = await mount(
    t,
    React.createElement(TodosView, { onOpenNote() {}, onOpenAgentJob() {} })
  );
  const header = () => host.querySelector("h1").nextElementSibling;
  assert.match(header().textContent, /1 overdue· 1 snoozed/);
  assert.ok(header().querySelector('[data-icon="clock"]'));
  assert.match(header().children[1].className, /text-red-solid/);
  assert.match(header().children[2].className, /text-amber-solid/);
  assert.equal(host.querySelector("#overdue-heading span").textContent, "1");
  await click(host.querySelector('button[aria-label^="Snooze"]'));
  await click(
    [...browser.document.querySelectorAll('[role="dialog"] button')].find((button) =>
      button.textContent.startsWith("Tomorrow")
    )
  );
  assert.deepEqual(updates, [["late", { snoozed_until: wake }]]);
  assert.match(header().textContent, /0 overdue· 2 snoozed/);
  assert.equal(useTodosStore.getState().overdueCount, 0);
  assert.equal(rows[0].due_date, "2026-12-07");
  assert.equal(host.querySelector("#overdue-heading span").textContent, "0");
  assert.deepEqual(
    [...host.querySelectorAll("article .whitespace-pre-wrap")].map((title) => title.textContent),
    ["Send report late", "Send report muted", "Send report future"]
  );
  advance(new OriginalDate(wake));
  await React.act(async () => useTodosStore.getState().refresh());
  assert.match(header().textContent, /2 overdue/);
  assert.doesNotMatch(header().textContent, /snoozed/);
  assert.equal(host.querySelector("#overdue-heading span").textContent, "2");
  assert.equal(useTodosStore.getState().overdueCount, 2);
  rows = rows.map((item) => ({ ...item, status: "completed", archived_at: wake }));
  await React.act(async () => useTodosStore.getState().refresh());
  assert.equal(
    host.querySelector("h1").nextElementSibling.tagName,
    "P",
    "pill disappears when both counts are zero"
  );
});

for (const status of ["completed", "rejected"]) {
  test(`${status} legacy mute has no amber date, wake metadata or parked segment`, async (t) => {
    clock(t);
    const archived = todo(status, { status, snoozed_until: wake, archived_at: fixedNow.toISOString() });
    const host = staticRow(archived);
    assert.equal(host.querySelector("article").hasAttribute("data-snoozed"), false);
    assert.doesNotMatch(host.querySelector("[data-todo-date-column]").innerHTML, /text-amber-solid/);
    assert.doesNotMatch(host.textContent, /snoozed until/i);
    const previous = useTodosStore.getState();
    t.after(async () => React.act(async () => useTodosStore.setState(previous)));
    browser.electronAPI = {
      isDebugEnabled: async () => false,
      commitmentsList: async () => [archived],
      commitmentsProposalsList: async () => [],
      commitmentsOverdueCount: async () => 0,
      onCommitmentsUpdated: () => () => {},
    };
    useTodosStore.setState({ rows: [archived], showArchived: true, filter: null });
    const view = await mount(t, React.createElement(TodosView, { onOpenNote() {}, onOpenAgentJob() {} }));
    assert.equal(view.querySelectorAll("article").length, 1);
    assert.doesNotMatch(view.querySelector("h1").parentElement.textContent, /snoozed/);
  });
}

test("a parked row still offers Reject", async (t) => {
  clock(t);
  const rejected = [];
  const host = await mount(t, rowElement(todo("parked", { snoozed_until: wake }), {
    menuOpen: true,
    onReject: (row, reason) => rejected.push([row.id, reason]),
  }));
  await click([...host.querySelectorAll("button")].find((button) => button.textContent === "Reject"));
  await click([...host.querySelectorAll("button")].find((button) => button.textContent === "Reject"));
  assert.equal(rejected[0][0], "parked");
});
