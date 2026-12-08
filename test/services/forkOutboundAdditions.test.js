const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("fork feedback replacement rejects attachments without contacting a vendor", async (t) => {
  let requests = 0;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        cloudApiRequest: async () => {
          requests++;
          throw Error("unexpected network");
        },
      },
    },
  });
  const server = await createRendererServer(t);
  const feedback = await server.ssrLoadModule("/services/FeedbackService.ts");
  await assert.rejects(
    feedback.sendFeedback({
      kind: "bug",
      message: "Private",
      diagnostics: { os: "Private OS" },
      screenshots: ["private screenshot"],
    }),
    { code: "FEATURE_REMOVED" }
  );
  assert.equal(requests, 0);
});

test("fork capture retains submission-time egress and excludes new context and metering paths", () => {
  const root = path.resolve(__dirname, "../..");
  const main = fs.readFileSync(path.join(root, "src/helpers/ipcHandlers.js"), "utf8");
  const renderer = fs.readFileSync(
    path.join(root, "src/components/chat/chatTurnEngine.ts"),
    "utf8"
  );
  assert.doesNotMatch(
    main,
    /createMeetingUsageMeter|meetingUsageMeter\.(start|stop)|preuploadCloud|sanitizeMainActiveWindow|uploadScreenContext\(/
  );
  assert.doesNotMatch(renderer, /formatActiveWindowSuffix/);
  assert.doesNotMatch(
    fs.readFileSync(path.join(root, "src/components/settings/HelpSection.tsx"), "utf8"),
    /supportMailto|supportGmailComposeUrl|githubIssueUrl/
  );
  assert.match(main, /resolvePreuploadedScreenContextId = async \(\) => null/);
});

test("fork settings replacement refuses commerce targets while preserving People and Help", async (t) => {
  installBrowserGlobals(t);
  const server = await createRendererServer(t);
  const { createSettingsNavigationStore } = await server.ssrLoadModule(
    "/stores/settingsNavigationStore.ts"
  );
  const navigation = createSettingsNavigationStore();
  for (const target of ["plansBilling", "plansBilling:workspace:123", "upgradePrompt"]) {
    navigation.getState().openSettings(target);
    assert.equal(navigation.getState().section, "account");
  }
  navigation.getState().openSettings("people");
  assert.equal(navigation.getState().section, "people");
  navigation.getState().openSettings("help");
  assert.equal(navigation.getState().section, "help");
});

test("fork commerce replacements reject seat and personal purchase entry points", async (t) => {
  let requests = 0;
  installBrowserGlobals(t, {
    window: {
      electronAPI: { cloudApiRequest: async () => { requests++; throw Error("unexpected commerce request"); } },
    },
  });
  const server = await createRendererServer(t);
  const { createSettingsNavigationStore } = await server.ssrLoadModule("/stores/settingsNavigationStore.ts");
  const { WorkspacesService } = await server.ssrLoadModule("/services/WorkspacesService.ts");
  const navigation = createSettingsNavigationStore();
  for (const target of ["addSeats", "buySeats", "personalPlan", "plansBilling:workspace:123"]) {
    navigation.getState().openSettings(target);
    assert.equal(navigation.getState().section, "account");
  }
  for (const method of ["addSeats", "previewSeats", "billingCheckout", "billingPortal", "upgradeToEnterprise"]) {
    assert.equal(WorkspacesService[method], undefined, method);
  }
  assert.equal(typeof WorkspacesService.list, "function");
  assert.equal(typeof WorkspacesService.listMembers, "function");
  assert.equal(requests, 0);
});
