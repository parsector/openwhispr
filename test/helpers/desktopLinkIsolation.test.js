const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");
const root = process.cwd();
const main = fs.readFileSync(path.join(root, "main.js"), "utf8").replace(/\r\n/g, "\n");
const guard = require(path.join(root, "src/helpers/oauthDeepLinkGuard"));

function part(start, end) {
  const offset = main.indexOf(start);
  const limit = main.indexOf(end, offset + start.length);
  assert.ok(offset !== -1 && limit > offset, start);
  return main.slice(offset, limit);
}

for (const platform of ["linux", "win32", "darwin"]) {
  test(platform + " cold and warm links cannot stage, resolve or redeem attribution", async () => {
    const calls = [];
    const handlers = {};
    const record = (operation) => (...args) => calls.push([operation, ...args]);
    const env = { OPENWHISPR_AFFILIATE_DOMAIN: "try.openwhispr.com" };
    const context = vm.createContext({
      OAUTH_PROTOCOL: "openwhispr",
      parseLinuxControlArgv: require("../../src/helpers/linuxCliControl").parseLinuxControlArgv,
      process: { platform, env, argv: [] },
      URL,
      oauthDeepLinkGuard: guard,
      completeDesktopOAuthSignIn: record("sign-in"),
      debugLogger: { error: record("error"), warn() {} },
      app: { on: (name, fn) => (handlers[name] = fn), whenReady: async () => {} },
      windowManager: null,
      isLiveWindow: () => false,
      handleEnterpriseAudioLink: () => false,
      handleNoteDeepLink: record("note"),
      handleInvitationDeepLink: record("invite"),
      flushPendingNoteDeepLink: async () => {},
      require: record("module"),
      fetch: record("network"),
    });
    for (const name of ["isNoteDeepLink", "isInvitationDeepLink", "handleOAuthDeepLink"]) {
      const prefix = name === "handleOAuthDeepLink" ? "async " : "";
      vm.runInContext(part(prefix + "function " + name + "(", "\n}\n") + "\n}", context);
    }
    vm.runInContext(part('app.on("open-url"', "\n});") + "\n});", context);
    vm.runInContext(part('app.on("second-instance"', "\n  });") + "\n  });", context);
    const cold = vm.runInContext(
      "(async () => {" + part("const initialProtocolUrl =", "await hotkeyManager.hyprlandRegistrationReady") + "})",
      context
    );
    const link = (url) => handlers["open-url"]({ preventDefault() {} }, url);
    const links = [
      "openwhispr://affiliate?dub_id=first",
      "openwhispr://affiliate?link=https%3A%2F%2Ftry.openwhispr.com%2Fcreator",
      "openwhispr://affiliate?link=https%3A%2F%2Fother.test%2Fcreator",
      "openwhispr://affiliate?dub_id=second",
    ];
    for (const enabled of [undefined, "false", "true"]) {
      env.OPENWHISPR_AFFILIATE_ENABLED = enabled;
      context.windowManager = null;
      for (const url of links) {
        context.process.argv = ["app", url];
        if (platform === "darwin") link(url);
        await cold();
      }
      context.windowManager = {
        showControlPanel() {}, createMainWindow() {}, createControlPanelWindow() {},
      };
      for (const url of links) {
        link(url);
        await handlers["second-instance"]({}, ["app", url]);
      }
      assert.deepEqual(calls, []);
    }
    link("openwhispr://notes/test");
    link("openwhispr://invitations/test");
    assert.deepEqual(calls, [
      ["note", "openwhispr://notes/test"],
      ["invite", "openwhispr://invitations/test"],
    ]);
    assert.doesNotMatch(main, /affiliate|dub_id|try\.openwhispr\.com/i);
  });
}
