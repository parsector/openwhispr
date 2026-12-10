const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

test("transcript chip text and dot mute late tones while genuinely overdue chips stay red", async (t) => {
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
  browser.electronAPI = {
    commitmentsForNote: async () => rows,
    onCommitmentsUpdated: () => () => {},
  };
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({t: key => key});`,
    },
  });
  const { MeetingTranscriptChat } = await vite.ssrLoadModule(
    "/components/notes/MeetingTranscriptChat.tsx"
  );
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
  const muted = host.querySelector('button[title="Parked commitment"]');
  const late = host.querySelector('button[title="Overdue commitment"]');
  assert.ok(muted);
  assert.ok(late);
  assert.doesNotMatch(muted.className, /text-red-solid/);
  assert.doesNotMatch(muted.querySelector("span").className, /bg-red-solid/);
  assert.match(late.className, /text-red-solid/);
  assert.match(late.querySelector("span").className, /bg-red-solid/);
});
