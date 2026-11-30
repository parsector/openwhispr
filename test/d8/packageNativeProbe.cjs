// A small real ASAR package, exercising the production native build/install/
// verification hooks without downloading app models or building its renderer.
const fs = require("node:fs");
const path = require("node:path");
const { Arch } = require("app-builder-lib");
const { createPackageWithOptions } = require("@electron/asar");
const root = path.resolve(__dirname, "../..");

async function main() {
  const base = path.join(root, "build/d8-packaged-probe");
  fs.rmSync(base, { recursive: true, force: true });
  const source = path.join(base, "source");
  const appOutDir = path.join(base, "app");
  const context = {
    appOutDir,
    electronPlatformName: process.platform,
    arch: Arch[process.arch],
    packager: { executableName: "openwhispr-d8", appInfo: { productFilename: "OpenWhispr" } },
  };
  await require("../../scripts/beforePack").default(context);
  const electronDist = path.join(path.dirname(require.resolve("electron/package.json")), "dist");
  const bundle = path.join(appOutDir, "OpenWhispr.app");
  if (process.platform === "darwin") {
    fs.cpSync(path.join(electronDist, "Electron.app"), bundle, {
      recursive: true,
      verbatimSymlinks: true,
    });
    fs.renameSync(
      path.join(bundle, "Contents/MacOS/Electron"),
      path.join(bundle, "Contents/MacOS/OpenWhispr")
    );
  } else {
    fs.cpSync(electronDist, appOutDir, { recursive: true });
    fs.renameSync(
      path.join(appOutDir, process.platform === "win32" ? "electron.exe" : "electron"),
      path.join(appOutDir, process.platform === "win32" ? "openwhispr-d8.exe" : "openwhispr-d8-app")
    );
  }
  const resources =
    process.platform === "darwin"
      ? path.join(bundle, "Contents/Resources")
      : path.join(appOutDir, "resources");
  fs.mkdirSync(resources, { recursive: true });
  for (const module of ["better-sqlite3", "bindings", "file-uri-to-path"]) {
    const directory = path.dirname(require.resolve(`${module}/package.json`));
    fs.cpSync(directory, path.join(source, "node_modules", module), { recursive: true });
  }
  for (const file of [
    "src/helpers/calibrationNativeReader.js",
    "src/workers/calibrationNativeProbe.js",
  ]) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.copyFileSync(path.join(root, file), path.join(source, file));
  }
  const stagedAddon = path.join(
    source,
    "node_modules/better-sqlite3/build/Release/better_sqlite3.node"
  );
  fs.mkdirSync(path.dirname(stagedAddon), { recursive: true });
  fs.copyFileSync(
    path.join(
      root,
      "resources/bin/calibration-sqlite/electron",
      process.arch,
      "better_sqlite3.node"
    ),
    stagedAddon
  );
  // Every file required by this probe is unpacked by the production config too.
  await createPackageWithOptions(source, path.join(resources, "app.asar"), { unpack: "**/*" });
  require("../../scripts/verify-calibration-sqlite").verifyCalibrationSqlite(context);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
