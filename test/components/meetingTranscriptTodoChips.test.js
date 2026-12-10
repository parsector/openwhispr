const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

async function mountTranscript(t, electronAPI, beforeRender = async () => {}) {
  let root, host;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    host?.remove();
  });
  const browser = await installHappyDom(t);
  // happy-dom has no layout; give the real virtualizer a visible viewport.
  Object.defineProperty(browser.HTMLElement.prototype, "offsetHeight", { get: () => 600 });
  Object.defineProperty(browser.HTMLElement.prototype, "offsetWidth", { get: () => 800 });
  const previousReact = global.React;
  global.React = React;
  t.after(() => {
    global.React = previousReact;
  });
  browser.electronAPI = electronAPI;
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({t: key => key});`,
    },
  });
  const { MeetingTranscriptChat } = await vite.ssrLoadModule(
    "/components/notes/MeetingTranscriptChat.tsx"
  );
  await beforeRender(vite);
  host = browser.document.createElement("div");
  browser.document.body.append(host);
  root = createRoot(host);
  await React.act(async () =>
    root.render(
      React.createElement(MeetingTranscriptChat, {
        noteId: 1,
        segments: [{ id: "source", text: "I will send the report", source: "mic", timestamp: 1 }],
      })
    )
  );
  return {
    host,
    unmount: async () => {
      await React.act(async () => root.unmount());
      root = null;
    },
  };
}

test("transcript chip text and dot mute late tones while genuinely overdue chips stay red", async (t) => {
  const rows = [
    {
      id: "muted",
      text: "Parked commitment",
      status: "open",
      direction: "owe",
      due_date: "2020-01-01",
      snoozed_until: "2099-12-10T09:00:00Z",
      quote_segment_index: 0,
    },
    {
      id: "late",
      text: "Overdue commitment",
      status: "open",
      direction: "owe",
      due_date: "2020-01-01",
      snoozed_until: null,
      quote_segment_index: 0,
    },
  ];
  const { host } = await mountTranscript(t, {
    commitmentsForNote: async () => rows,
    onCommitmentsUpdated: () => () => {},
  });
  const muted = host.querySelector('button[title="Parked commitment"]');
  const late = host.querySelector('button[title="Overdue commitment"]');
  assert.ok(muted);
  assert.ok(late);
  assert.doesNotMatch(muted.className, /text-red-solid/);
  assert.doesNotMatch(muted.querySelector("span").className, /bg-red-solid/);
  assert.match(late.className, /text-red-solid/);
  assert.match(late.querySelector("span").className, /bg-red-solid/);
});

test("transcript chips repaint on scheduled mute expiry and store updates, and unsubscribe on unmount", async (t) => {
  const now = new Date("2026-12-09T12:00:00Z").getTime();
  let rows = [
    {
      id: "muted",
      text: "Parked commitment",
      status: "open",
      direction: "owe",
      due_date: "2026-12-07",
      snoozed_until: new Date(now + 1000).toISOString(),
      quote_segment_index: 0,
    },
  ];
  const reads = t.mock.fn(async () => rows);
  const listeners = new Set();
  const unsubscribe = [];
  let useTodosStore;
  const { host, unmount } = await mountTranscript(
    t,
    {
      commitmentsForNote: reads,
      commitmentsList: async () => rows,
      commitmentsProposalsList: async () => [],
      commitmentsOverdueCount: async () =>
        rows.filter((row) => require("../../src/helpers/commitments/overdue").isOverdue(row))
          .length,
      onCommitmentsUpdated: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    async (vite) => {
      ({ useTodosStore } = await vite.ssrLoadModule("/stores/todosStore.ts"));
      const { scheduleSnoozeExpiry } = await vite.ssrLoadModule("/utils/snoozeExpiry.ts");
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
      useTodosStore.setState({ rows, overdueCount: 0 });
      const subscribe = useTodosStore.subscribe;
      t.mock.method(useTodosStore, "subscribe", (listener) => {
        const off = t.mock.fn(subscribe(listener));
        unsubscribe.push(off);
        return off;
      });
      // The sidebar uses this same scheduler to refresh the shared store.
      const stop = scheduleSnoozeExpiry(rows, useTodosStore.getState().refresh);
      t.after(stop);
    }
  );
  const chip = () => host.querySelector('button[title="Parked commitment"]');
  assert.ok(chip());
  assert.equal(useTodosStore.getState().overdueCount, 0);
  assert.doesNotMatch(chip().className, /text-red-solid/);
  assert.doesNotMatch(chip().querySelector("span").className, /bg-red-solid/);
  await React.act(async () => t.mock.timers.tick(999));
  assert.doesNotMatch(chip().className, /text-red-solid/);
  assert.equal(reads.mock.callCount(), 1);

  await React.act(async () => t.mock.timers.tick(2));
  assert.equal(useTodosStore.getState().overdueCount, 1);
  assert.match(chip().className, /text-red-solid/);
  assert.match(chip().querySelector("span").className, /bg-red-solid/);

  rows = [{ ...rows[0], snoozed_until: new Date(now + 60000).toISOString() }];
  await React.act(async () => useTodosStore.setState({ rows }));
  assert.doesNotMatch(chip().className, /text-red-solid/);
  assert.doesNotMatch(chip().querySelector("span").className, /bg-red-solid/);

  rows = [{ ...rows[0], snoozed_until: null }];
  await React.act(async () => listeners.forEach((listener) => listener()));
  assert.match(chip().className, /text-red-solid/);
  assert.match(chip().querySelector("span").className, /bg-red-solid/);

  assert.equal(unsubscribe.length, 1);
  await unmount();
  assert.equal(unsubscribe[0].mock.callCount(), 1);
  assert.equal(listeners.size, 0);
  const readsBeforeUpdate = reads.mock.callCount();
  await React.act(async () => useTodosStore.setState({ rows: [...rows] }));
  assert.equal(reads.mock.callCount(), readsBeforeUpdate);
});
