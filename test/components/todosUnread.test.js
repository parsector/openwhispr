const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { renderToStaticMarkup } = require("react-dom/server");
const { createStore } = require("zustand/vanilla");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");
const { isUnread } = require("../../src/helpers/commitments/unread");

const todo = (id, patch = {}) => ({
  id,
  text: `Todo ${id}`,
  status: "open",
  seen_at: null,
  direction: "owe",
  due_date: null,
  snoozed_until: null,
  created_at: "2026-12-01T12:00:00.000Z",
  person: null,
  quote: null,
  source_note_id: null,
  mention_count: 1,
  pinned_fields: "[]",
  source_removed: 0,
  ...patch,
});
const actions = { onComplete() {}, onReject() {}, onDue() {}, onPerson() {}, onOpenNote() {} };
let browser, TodoRow, TodosView, Sidebar, useTodosStore;

test.before(async (t) => {
  browser = await installHappyDom(t);
  const previousReact = global.React;
  t.after(() => {
    global.React = previousReact;
  });
  global.React = React;
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        import en from '/locales/en/translation.json';
        const t = (key, options = {}) => {
          const lookup = k => k.split('.').reduce((value, part) => value?.[part], en);
          let value = options.count === undefined ? lookup(key) : lookup(key + (options.count === 1 ? '_one' : '_other'));
          value ??= lookup(key) ?? key;
          return String(value).replace(/{{(.*?)}}/g, (_, name) => options[name] ?? '');
        };
        export const useTranslation = () => ({t, i18n: {language: 'en', dir: () => 'ltr'}});
      `,
      "/WorkspaceSwitcher": "export default function WorkspaceSwitcher() { return null; }",
    },
  });
  ({ useTodosStore } = await vite.ssrLoadModule("/stores/todosStore.ts"));
  TodoRow = (await vite.ssrLoadModule("/components/todos/TodoRow.tsx")).default;
  TodosView = (await vite.ssrLoadModule("/components/todos/TodosView.tsx")).default;
  Sidebar = (await vite.ssrLoadModule("/components/ControlPanelSidebar.tsx")).default;
});

test.beforeEach((t) => {
  const previous = useTodosStore.getState();
  t.after(async () => React.act(async () => useTodosStore.setState(previous)));
  useTodosStore.setState({
    rows: [],
    unreadCount: 0,
    overdueCount: 0,
    filter: null,
    showArchived: false,
  });
  browser.electronAPI = {
    isDebugEnabled: async () => false,
    commitmentsList: async () => useTodosStore.getState().rows,
    commitmentsProposalsList: async () => [],
    commitmentsOverdueCount: async () => useTodosStore.getState().overdueCount,
    onCommitmentsUpdated: () => () => {},
  };
});

async function mount(t, element, onRoot = () => {}) {
  const host = globalThis.document.createElement("div");
  globalThis.document.body.append(host);
  const root = createRoot(host);
  onRoot(root);
  t.after(async () => {
    await React.act(async () => root.unmount());
    host.remove();
  });
  await React.act(async () => root.render(element));
  return host;
}
function ConnectedRow({ id }) {
  const row = useTodosStore((state) => state.rows.find((row) => row.id === id));
  return row ? React.createElement(TodoRow, { ...actions, row }) : null;
}
async function setupRow(t, patch = {}) {
  const row = todo("dwell", patch);
  useTodosStore.setState({ rows: [row], unreadCount: isUnread(row) ? 1 : 0 });
  const writes = [];
  browser.electronAPI.commitmentsUpdate = async (id, update) => {
    writes.push([id, update]);
    return { ...row, ...update };
  };
  let root;
  const host = await mount(t, React.createElement(ConnectedRow, { id: row.id }), (value) => {
    root = value;
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return {
    host,
    article: host.querySelector("article"),
    writes,
    unmount: () => React.act(async () => root.render(null)),
  };
}
const tick = (t, ms) => React.act(async () => t.mock.timers.tick(ms));
const pointer = (article, entering) =>
  React.act(async () =>
    article.dispatchEvent(
      new browser.PointerEvent(entering ? "pointerover" : "pointerout", {
        bubbles: true,
        relatedTarget: globalThis.document.body,
      })
    )
  );

test("unread means exactly null seen_at and open, including snoozed, waiting and undated todos", () => {
  assert.equal(isUnread(todo("new")), true);
  assert.equal(isUnread(todo("seen", { seen_at: "2026-12-02T00:00:00.000Z" })), false);
  for (const status of ["completed", "rejected", "proposed"])
    assert.equal(isUnread(todo(status, { status })), false);
  assert.equal(isUnread(todo("parked", { snoozed_until: "2099-12-01T09:00:00.000Z" })), true);
  assert.equal(isUnread(todo("waiting", { direction: "waiting" })), true);
});

test("hover below 300 ms cancels; a fresh 300 ms dwell writes once and fades only the rule", async (t) => {
  const { host, article, writes } = await setupRow(t);
  const initialClass = article.className;
  await pointer(article, true);
  await tick(t, 299);
  await pointer(article, false);
  await tick(t, 500);
  assert.equal(writes.length, 0);
  await pointer(article, true);
  await tick(t, 300);
  assert.equal(writes.length, 1);
  assert.deepEqual(Object.keys(writes[0][1]), ["seen_at"]);
  assert.equal(useTodosStore.getState().unreadCount, 0);
  assert.match(host.querySelector("[data-todo-unread-rule]").className, /opacity-0/);
  assert.equal(article.className, initialClass);
  await tick(t, 150);
  assert.equal(host.querySelector("[data-todo-unread-rule]"), null);
  assert.equal(host.querySelector("[data-todo-unread-gutter]"), null);
  await pointer(article, false);
  await pointer(article, true);
  await tick(t, 1000);
  assert.equal(writes.length, 1);
});

test("row focus and checkbox focus both dwell; blur cancels and internal focus movement preserves contact", async (t) => {
  const { article, writes } = await setupRow(t);
  await React.act(async () => article.focus());
  await tick(t, 299);
  await React.act(async () => article.blur());
  await tick(t, 500);
  assert.equal(writes.length, 0);
  await React.act(async () => article.focus());
  await tick(t, 150);
  await React.act(async () => article.querySelector("button").focus());
  await tick(t, 150);
  assert.equal(writes.length, 1);
  await React.act(async () => article.querySelector("button").blur());
  await React.act(async () => article.querySelector("button").focus());
  await tick(t, 1000);
  assert.equal(writes.length, 1);
});

test("checkbox focus alone writes at 300 ms", async (t) => {
  const { article, writes } = await setupRow(t);
  await React.act(async () => article.querySelector("button").focus());
  await tick(t, 299);
  assert.equal(writes.length, 0);
  await tick(t, 1);
  assert.equal(writes.length, 1);
});

test("failed write logs, keeps the rule and count, and retries on next contact", async (t) => {
  const { host, article } = await setupRow(t);
  const errors = t.mock.method(console, "error", () => {});
  let attempts = 0;
  browser.electronAPI.commitmentsUpdate = async (_, patch) => {
    if (++attempts === 1) throw new Error("save failed");
    return { ...todo("dwell"), ...patch };
  };
  await pointer(article, true);
  await tick(t, 300);
  assert.equal(errors.mock.callCount(), 1);
  assert.equal(useTodosStore.getState().unreadCount, 1);
  assert.match(host.querySelector("[data-todo-unread-rule]").className, /opacity-100/);
  await pointer(article, false);
  await pointer(article, true);
  await tick(t, 300);
  assert.equal(attempts, 2);
  assert.equal(useTodosStore.getState().unreadCount, 0);
});

test("concurrent contacts share one in-flight write", async (t) => {
  const row = todo("shared");
  useTodosStore.setState({ rows: [row], unreadCount: 1 });
  let finish,
    attempts = 0;
  browser.electronAPI.commitmentsUpdate = async (_, patch) => {
    attempts++;
    await new Promise((resolve) => {
      finish = resolve;
    });
    return { ...row, ...patch };
  };
  const host = await mount(
    t,
    React.createElement(
      React.Fragment,
      null,
      React.createElement(ConnectedRow, { id: row.id }),
      React.createElement(ConnectedRow, { id: row.id })
    )
  );
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const articles = host.querySelectorAll("article");
  await pointer(articles[0], true);
  await pointer(articles[1], true);
  await tick(t, 300);
  assert.equal(attempts, 1);
  await React.act(async () => finish());
  await tick(t, 150);
  assert.equal(host.querySelectorAll("[data-todo-unread-rule]").length, 0);
  assert.equal(useTodosStore.getState().unreadCount, 0);
});

test("unmount before dwell expires cancels the write", async (t) => {
  const { article, writes, unmount } = await setupRow(t);
  await pointer(article, true);
  await tick(t, 299);
  await unmount();
  await tick(t, 1000);
  assert.equal(writes.length, 0);
});

test("read and unread rows have identical checkbox positions, a full-height rule and no gutter in both themes", async (t) => {
  const render = (seen_at) =>
    renderToStaticMarkup(
      React.createElement(TodoRow, {
        ...actions,
        row: todo("layout", { seen_at }),
      })
    );
  const unread = render(null),
    read = render("2026-12-02T00:00:00.000Z");
  const parse = (html) => {
    const host = globalThis.document.createElement("div");
    host.innerHTML = html;
    return host;
  };
  const a = parse(unread),
    b = parse(read);
  assert.ok(a.querySelector("[data-todo-unread-rule]"));
  assert.equal(b.querySelector("[data-todo-unread-rule]"), null);
  assert.equal(a.querySelector("article").className, b.querySelector("article").className);
  assert.equal(a.querySelector("[data-todo-unread-gutter]"), null);
  assert.equal(b.querySelector("[data-todo-unread-gutter]"), null);
  const { compile } = require("@tailwindcss/node");
  const compiler = await compile(
    fs.readFileSync(path.resolve(__dirname, "../../src/index.css"), "utf8"),
    {
      base: path.resolve(__dirname, "../../src"),
      onDependency() {},
    }
  );
  const css = compiler.build(
    [...unread.matchAll(/class="([^"]*)"/g)].flatMap((match) => match[1].split(" "))
  );
  const { chromium } = require("playwright");
  const chrome = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  await page.setContent(
    `<style>${css}</style><div id="unread">${unread}</div><div id="read">${read}</div>`
  );
  for (const theme of ["light", "dark"]) {
    await page.evaluate((theme) => {
      globalThis.document.documentElement.className = theme;
    }, theme);
    const positions = await page.evaluate(() =>
      ["unread", "read"].map((id) => {
        const row = globalThis.document.querySelector(`#${id} article`);
        const rule = row.querySelector("[data-todo-unread-rule]");
        const box = (element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return {
            x: x - row.getBoundingClientRect().x,
            y: y - row.getBoundingClientRect().y,
            width,
            height,
          };
        };
        return {
          checkbox: box(row.querySelector(":scope > button")),
          rule: rule ? box(rule) : null,
          rulePosition: rule ? globalThis.getComputedStyle(rule).position : null,
          rowHeight: row.getBoundingClientRect().height,
        };
      })
    );
    const [unreadPosition, readPosition] = positions;
    assert.equal(unreadPosition.checkbox.x, readPosition.checkbox.x, theme);
    assert.equal(unreadPosition.checkbox.x, 26, `${theme}: mock checkbox inset`);
    assert.equal(unreadPosition.rulePosition, "absolute");
    assert.deepEqual(unreadPosition.rule, {
      x: 0,
      y: 0,
      width: 2,
      height: unreadPosition.rowHeight,
    });
    assert.equal(readPosition.rule, null);
  }
});

test("sidebar badges hide at zero, order unread before clock, and update under a page filter", async (t) => {
  const rows = [
    todo("visible"),
    todo("hidden", { direction: "waiting" }),
    todo("parked", { snoozed_until: "2099-12-01T09:00:00.000Z" }),
  ];
  browser.electronAPI.commitmentsList = async () => rows;
  browser.electronAPI.commitmentsOverdueCount = async () => 2;
  browser.electronAPI.commitmentsUpdate = async (id, patch) => ({
    ...rows.find((row) => row.id === id),
    ...patch,
  });
  useTodosStore.setState({ filter: { kind: "note", value: "unrelated" } });
  const host = await mount(
    t,
    React.createElement(Sidebar, {
      activeView: "todos",
      onViewChange() {},
      onOpenSettings() {},
      onOpenHelp() {},
      settingsNavigation: createStore(() => ({ section: null })),
    })
  );
  const unread = () => host.querySelector("[data-todo-unread-count]");
  const overdue = () => host.querySelector("[data-todo-overdue-count]");
  assert.equal(unread().textContent, "3");
  assert.equal(overdue().textContent, "2");
  assert.ok(overdue().querySelector('[data-icon="clock"]'));
  assert.equal(unread().nextElementSibling, overdue());
  await React.act(async () => useTodosStore.getState().markSeen("visible"));
  assert.equal(unread().textContent, "2");
  for (const [unreadCount, overdueCount] of [
    [0, 2],
    [2, 0],
    [0, 0],
  ]) {
    await React.act(async () => useTodosStore.setState({ unreadCount, overdueCount }));
    assert.equal(Boolean(unread()), unreadCount > 0);
    assert.equal(Boolean(overdue()), overdueCount > 0);
  }
});

test("header pill shares the title flex row and keeps overdue and snoozed segments without unread", async (t) => {
  useTodosStore.setState({
    rows: [
      todo("late", { due_date: "2020-01-01" }),
      todo("parked", { due_date: "2020-01-01", snoozed_until: "2099-12-01T09:00:00.000Z" }),
    ],
    unreadCount: 2,
  });
  const host = await mount(
    t,
    React.createElement(TodosView, { onOpenNote() {}, onOpenAgentJob() {} })
  );
  const pill = host.querySelector("h1").nextElementSibling;
  assert.match(pill.textContent, /1 overdue· 1 snoozed/);
  const topline = host.querySelector("h1").parentElement;
  assert.equal(pill.parentElement, topline);
  assert.ok(topline.classList.contains("flex"));
  assert.ok(topline.classList.contains("items-center"));
  assert.ok(topline.classList.contains("justify-between"));
  assert.doesNotMatch(pill.textContent, /new|unread/i);
  assert.equal(pill.querySelector("[data-todo-unread-count]"), null);
});

test("a refresh begun before a seen write cannot restore unread state or a stale count", async () => {
  const row = todo("race");
  useTodosStore.setState({ rows: [row], unreadCount: 1 });
  let finish;
  browser.electronAPI.commitmentsList = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  browser.electronAPI.commitmentsUpdate = async (_, patch) => ({ ...row, ...patch });
  const refresh = useTodosStore.getState().refresh();
  await useTodosStore.getState().markSeen(row.id);
  finish([row]);
  await refresh;
  assert.ok(useTodosStore.getState().rows[0].seen_at);
  assert.equal(useTodosStore.getState().unreadCount, 0);
});

test("dwell receipt crosses the real IPC allowlist and SQLite boundary exactly once", async (t) => {
  const { db, store, update } = require("../lib/commitmentsIpcHarness")(t);
  const row = store.create({ text: "Read through IPC" });
  store.create({ text: "Still unread" });
  browser.electronAPI.commitmentsList = async () => store.list();
  browser.electronAPI.commitmentsUpdate = async (id, patch) => update(id, patch);
  await useTodosStore.getState().refresh();
  const before = useTodosStore.getState().unreadCount;
  assert.equal(before, 2);
  const host = await mount(t, React.createElement(ConnectedRow, { id: row.id }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await pointer(host.querySelector("article"), true);
  await tick(t, 300);
  const saved = db.prepare("SELECT * FROM commitments WHERE id=?").get(row.id);
  assert.ok(saved.seen_at);
  assert.equal(isUnread(saved), false);
  assert.equal(store.list().filter(isUnread).length, before - 1);
  assert.equal(useTodosStore.getState().unreadCount, before - 1);
  await tick(t, 150);
  assert.equal(host.querySelector("[data-todo-unread-rule]"), null);
  const changes = db.prepare("SELECT total_changes() AS n").get().n;
  update(row.id, { seen_at: "2099-01-01T00:00:00.000Z" });
  update(row.id, { seen_at: null });
  assert.equal(store.get(row.id).seen_at, saved.seen_at);
  assert.equal(db.prepare("SELECT total_changes() AS n").get().n, changes);
});

test("snooze expires while view and sidebar stay mounted, reschedules and cleans up timers", async (t) => {
  const { store } = require("../lib/commitmentsIpcHarness")(t);
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date(2026, 11, 9, 12).getTime() });
  const pending = new Map();
  const setTimer = globalThis.setTimeout;
  const clearTimer = globalThis.clearTimeout;
  t.mock.method(globalThis, "setTimeout", (callback, delay, ...args) => {
    const id = setTimer(() => {
      pending.delete(id);
      callback(...args);
    }, delay);
    pending.set(id, delay);
    return id;
  });
  t.mock.method(globalThis, "clearTimeout", (id) => {
    pending.delete(id);
    clearTimer(id);
  });
  const row = store.create({ text: "Wake automatically", due_date: "2026-12-07" });
  store.update(
    row.id,
    { snoozed_until: new Date(Date.now() + 30000).toISOString() },
    { user: true }
  );
  browser.electronAPI.commitmentsList = async () => store.list();
  browser.electronAPI.commitmentsOverdueCount = async () => store.overdueCount();
  let root;
  const host = await mount(
    t,
    React.createElement(
      React.Fragment,
      null,
      React.createElement(TodosView, { onOpenNote() {}, onOpenAgentJob() {} }),
      React.createElement(Sidebar, {
        activeView: "todos",
        onViewChange() {},
        onOpenSettings() {},
        onOpenHelp() {},
        settingsNavigation: createStore(() => ({ section: null })),
      })
    ),
    (value) => {
      root = value;
    }
  );
  const pill = () => host.querySelector("h1").nextElementSibling;
  assert.match(pill().textContent, /0 overdue· 1 snoozed/);
  assert.ok(host.querySelector('article[data-snoozed="true"]'));
  assert.equal(host.querySelector("[data-todo-overdue-count]"), null);
  await tick(t, 30001);
  assert.ok(host.querySelector('article[data-overdue="true"]'));
  assert.equal(host.querySelector('article[data-snoozed="true"]'), null);
  assert.doesNotMatch(host.querySelector("article").textContent, /snoozed until/);
  assert.match(pill().textContent, /1 overdue/);
  assert.doesNotMatch(pill().textContent, /snoozed/);
  assert.equal(host.querySelector("[data-todo-overdue-count]").textContent, "1");
  // The new row set must arm a new expiry, and unmount must cancel it.
  store.update(
    row.id,
    { snoozed_until: new Date(Date.now() + 30000).toISOString() },
    { user: true }
  );
  await React.act(async () => useTodosStore.getState().refresh());
  assert.match(pill().textContent, /1 snoozed/);
  assert.ok([...pending.values()].includes(30000));
  await React.act(async () => root.render(null));
  assert.equal(pending.size, 0, "no expiry or midnight timer survives unmount");
  await tick(t, 86400000);
  assert.equal(pending.size, 0);
});
