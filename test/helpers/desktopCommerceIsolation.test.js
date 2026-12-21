const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const root = process.cwd();
const { createRendererServer, installBrowserGlobals } = require(path.join(root, "test/lib/rendererTestHarness"));

test("personal and workspace subscriptions can grant access without enabling commerce", async (t) => {
  const calls = [];
  const record = (operation) => (...args) => calls.push({ operation, args });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        cloudApiRequest: record("cloud"),
        openExternal: record("external"),
        openSettingsSection: record("section"),
        billingCheckout: record("checkout"),
        openBillingPortal: record("portal"),
      },
    },
  });
  const server = await createRendererServer(t);
  const load = (name) => server.ssrLoadModule("/" + name + ".ts");
  const { buildSettingsNav, resolveSettingsSection } = await load("lib/settingsNav");
  const { normalizeUsage, isPastDueUsage, storeBillingOf } = await load("lib/usageStore");
  const { workspaceCan, teamCreationFor } = await load("lib/capabilities");
  const { createSettingsNavigationStore } = await load("stores/settingsNavigationStore");
  const { WorkspacesService } = await load("services/WorkspacesService");
  const id = "3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b";
  const navigation = createSettingsNavigationStore();
  const rejected = [
    "upgradePrompt", "personalPlan", "workspacePlan", "plansBilling", "plansBilling:workspace:" + id,
    "billingPortal", "addSeats", "buySeats", "openCheckout",
  ];
  for (const role of ["owner", "admin", "member", null]) {
    for (const plan of ["free", "pro", "business", "enterprise"]) {
      for (const billingInterval of ["monthly", "annual", null]) {
        const workspace = role && { id, role, plan, billingInterval };
        const admin = role === "owner" || role === "admin";
        assert.equal(workspaceCan(workspace, "manage_settings"), admin);
        assert.equal(workspaceCan(workspace, "manage_billing"), role === "owner");
        assert.equal(teamCreationFor(workspace), admin ? "allowed" : "unavailable");
        const nav = buildSettingsNav({
          isSignedIn: !!role, hasWorkspace: !!workspace, canManageSettings: admin,
        });
        assert.equal(nav.some(({ id }) => id === "workspaceDeveloper"), admin);
        assert.equal(resolveSettingsSection("people", nav), "people");
        for (const target of rejected) {
          assert.equal(resolveSettingsSection(target, nav), "account", target);
          navigation.getState().openSettings(target);
          assert.equal(navigation.getState().section, "account", target);
        }
        for (const status of ["active", "trialing", "past_due", "unpaid", "incomplete", "canceled"]) {
          const base = { plan, billingInterval, status, wordsUsed: 110, limit: 100 };
          const usage = normalizeUsage(base);
          assert.equal(usage.plan, plan);
          assert.equal(usage.billingInterval, billingInterval);
          assert.equal(usage.wordsUsed, 110);
          assert.equal(usage.limit, 100);
          assert.equal(usage.entitlementSources.personal,
            plan !== "free" && ["active", "trialing"].includes(status));
          assert.equal(isPastDueUsage(usage), plan !== "free" && status === "past_due");
          assert.equal(storeBillingOf(usage), null);
          for (const provider of [true, false]) {
            const workspaceIds = role ? [id] : [];
            const covered = normalizeUsage({
              ...base,
              entitlementSources: { personal: false, provider, workspaceIds },
            });
            assert.deepEqual(covered.entitlementSources.workspaceIds, workspaceIds);
            assert.equal(covered.entitlementSources.personal, false);
            assert.equal(!!storeBillingOf(covered), provider);
            if (provider) assert.equal(isPastDueUsage(covered), false);
          }
        }
        assert.deepEqual(calls, [], JSON.stringify(workspace));
      }
    }
  }
  for (const method of ["billingPortal", "billingCheckout", "upgradeToEnterprise", "previewSeats", "addSeats"]) {
    assert.equal(WorkspacesService[method], undefined, method);
  }
  assert.equal(typeof WorkspacesService.listMembers, "function");
  assert.deepEqual(calls, []);
});

test("plan cards and pricing grids cannot render or dispatch checkout actions", () => {
  for (const file of [
    "src/components/settings/billing", "src/components/settings/WorkspaceBillingCard.tsx",
    "src/lib/personalPlanState.ts", "src/lib/workspacePlanState.ts",
  ]) assert.equal(fs.existsSync(path.join(root, file)), false, file);
  for (const file of [
    "src/components/SettingsPage.tsx", "src/components/SettingsModal.tsx",
    "src/components/ControlPanel.tsx", "src/hooks/useUsage.ts", "src/lib/settingsNav.ts",
    "src/services/WorkspacesService.ts", "src/components/onboarding/SetupChoiceStep.tsx",
  ]) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    assert.doesNotMatch(source, /PersonalPlanView|WorkspacePlanCard|WorkspaceBilling|PlansGrid|plansBilling|checkout|upgradePrompt|billingPortal|onUpgrade|upgrade-success/i, file);
  }
});
