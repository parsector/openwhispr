const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

test("overflow rows retain localized unread state when filtered and lose it on acknowledgement", async (t) => {
  let root;
  t.after(() => root && React.act(async () => root.unmount()));
  const browser = await installHappyDom(t);
  browser.electronAPI = {};
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = key => key === 'notes.unread' ? 'Ungelesen' : key;
        const i18n = { language: 'de', dir: () => 'ltr' };
        export const useTranslation = () => ({t, i18n});
      `,
      "/ui/popover": `
        import React from 'react';
        export const Popover = ({children}) => children;
        export const PopoverTrigger = ({children}) => children;
        export const PopoverContent = ({children}) => React.createElement('div', null, children);
      `,
      "/icons": `export const FileText = () => null; export const FolderOpen = () => null;
        export const MoreHorizontal = () => null; export const Search = () => null; export const X = () => null;`,
      "/stores/noteStore": `export const folderContainerKey = id => id;
        export const loadContainerNotes = async () => [];`,
    },
  });
  const { useNoteReadStore } = await vite.ssrLoadModule("/stores/noteReadStore.ts");
  useNoteReadStore.setState({ noteIds: new Set([7]) });
  const { FolderNotesPopover } = await vite.ssrLoadModule(
    "/components/notes/FolderNotesPopover.tsx"
  );
  const container = globalThis.document.createElement("div");
  globalThis.document.body.append(container);
  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(FolderNotesPopover, {
        folder: { id: 1, name: "Briefs", is_default: 0 },
        notes: [
          { id: 7, title: "Daily brief", updated_at: "2026-12-01 09:00:00" },
          { id: 8, title: "Weekly report", updated_at: "2026-12-01 09:00:00" },
        ],
        total: 7,
        hiddenCount: 2,
        activeNoteId: null,
        level: 3,
        open: true,
        onOpenChange() {},
        onPick() {},
        a11y: {},
      })
    )
  );
  const unreadRow = () =>
    [...container.querySelectorAll("button")].find((row) =>
      row.textContent.includes("Daily brief")
    );
  assert.equal(unreadRow().querySelector("[data-unread]").getAttribute("aria-hidden"), "true");
  assert.match(unreadRow().textContent, /Ungelesen/);
  assert.equal(container.querySelectorAll("[data-unread]").length, 1);
  const input = container.querySelector("input");
  await React.act(async () => {
    const props = input[Object.keys(input).find((key) => key.startsWith("__reactProps$"))];
    props.onChange({ target: { value: "Daily" } });
  });
  assert.equal(container.querySelectorAll("time").length, 1, "filtered results are rendered");
  assert.equal(container.querySelectorAll("[data-unread]").length, 1);
  await React.act(async () => useNoteReadStore.setState({ noteIds: new Set() }));
  assert.equal(container.querySelectorAll("[data-unread]").length, 0);
  assert.doesNotMatch(unreadRow().textContent, /Ungelesen/);
});

test("every locale supplies unread text and history exposes it alongside its decorative dot", () => {
  const root = path.resolve(__dirname, "../../src");
  for (const locale of fs
    .readdirSync(path.join(root, "locales"), { withFileTypes: true })
    .filter((item) => item.isDirectory())) {
    const translation = JSON.parse(
      fs.readFileSync(path.join(root, "locales", locale.name, "translation.json"))
    );
    assert.ok(translation.notes.unread, locale.name);
  }
  const history = fs.readFileSync(path.join(root, "components/routines/RoutinesView.tsx"), "utf8");
  assert.match(
    history,
    /unreadNoteIds\.has\(run\.note_id\) && \(\s*<span className="sr-only">\{t\("notes.unread"\)\}/
  );
  for (const file of [
    "components/notes/SpacesTree.tsx",
    "components/notes/overview/OverviewNoteList.tsx",
    "components/CommandSearch.tsx",
  ])
    assert.match(fs.readFileSync(path.join(root, file), "utf8"), /<UnreadDot noteId=\{note.id\}/);
});
