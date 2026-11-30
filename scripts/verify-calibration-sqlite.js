const path = require("node:path");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const { Arch } = require("app-builder-lib");

function verifyCalibrationSqlite(context) {
  const { appOutDir, electronPlatformName: platform, packager } = context;
  if (platform !== process.platform)
    throw new Error("D8 packaged SQLite proof must run on its target operating system");
  const app =
    platform === "darwin" && !appOutDir.endsWith(".app")
      ? path.join(appOutDir, `${packager.appInfo.productFilename}.app`)
      : appOutDir;
  const resources =
    platform === "darwin" ? path.join(app, "Contents/Resources") : path.join(app, "resources");
  // Replace the packaged default addon, rather than shipping a second SQLite
  // library. Writers and worker readers must share SQLite's lock registry.
  const addon = path.join(
    resources,
    "app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node"
  );
  if (!fs.existsSync(addon)) throw new Error("Packaged default SQLite addon is missing");
  fs.copyFileSync(
    path.resolve(
      __dirname,
      "../resources/bin/calibration-sqlite/electron",
      Arch[context.arch],
      "better_sqlite3.node"
    ),
    addon
  );
  const executable =
    platform === "darwin"
      ? path.join(app, "Contents/MacOS", packager.appInfo.productFilename)
      : path.join(app, `${packager.executableName}${platform === "win32" ? ".exe" : "-app"}`);
  const probe = path.join(resources, "app.asar.unpacked/src/workers/calibrationNativeProbe.js");
  execFileSync(
    executable,
    ["-e", "require(process.argv[1]).run().catch(e=>{console.error(e);process.exitCode=1})", probe],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      timeout: 15000,
      stdio: "inherit",
    }
  );
}

module.exports = { verifyCalibrationSqlite };
