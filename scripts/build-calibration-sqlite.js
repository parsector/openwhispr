// Stage the guarded adapter; never patch a shared node_modules tree.
// The upstream version is pinned, and each insertion must match exactly once.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const root = path.resolve(__dirname, "..");

function build({ runtime = "electron", arch = process.arch } = {}) {
  if (!["node", "electron"].includes(runtime)) throw new Error("Unsupported SQLite runtime");
  // All processes (including Node/Electron builds sharing the Windows toolchain)
  // must recheck the cache under this lock before staging or patching anything.
  const stageRoot = path.join(root, "build", "calibration-sqlite");
  fs.mkdirSync(stageRoot, { recursive: true });
  const lock = path.join(stageRoot, "build.lock");
  const waitUntil = performance.now() + 10 * 60 * 1000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  let descriptor;
  let waiting = false;
  for (;;) {
    try {
      descriptor = fs.openSync(lock, "wx");
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (!waiting) {
        console.log(`Waiting for calibration SQLite build lock: ${lock}`);
        waiting = true;
      }
      if (performance.now() >= waitUntil)
        throw new Error(
          `Timed out waiting for ${lock}; remove a stale lock only after its builder has stopped`
        );
      // Never steal an aged lock: a slow compiler may still own it.
      Atomics.wait(sleeper, 0, 0, 50);
    }
  }
  try {
    fs.writeFileSync(descriptor, JSON.stringify({ pid: process.pid, runtime, arch }));
    return buildLocked({ runtime, arch, stageRoot });
  } finally {
    fs.closeSync(descriptor);
    fs.unlinkSync(lock);
  }
}

function buildLocked({ runtime, arch, stageRoot }) {
  const upstream = path.dirname(require.resolve("better-sqlite3/package.json"));
  if (require(path.join(upstream, "package.json")).version !== "12.11.1")
    throw new Error("Review the calibration adapter before upgrading better-sqlite3");
  const version =
    runtime === "node" ? process.versions.node : require("electron/package.json").version;
  const toolchainDirectory = path.join(
    root,
    "build",
    "calibration-toolchain",
    `electron-${version}`
  );
  let toolchain;
  if (runtime === "electron" && process.platform === "win32") {
    execFileSync(
      process.execPath,
      [path.join(__dirname, "prepare-calibration-toolchain.js"), version, toolchainDirectory],
      { stdio: "inherit" }
    );
    toolchain = JSON.parse(fs.readFileSync(path.join(toolchainDirectory, "toolchain.json")));
  }
  const target = path.join(
    root,
    "resources",
    "bin",
    "calibration-sqlite",
    runtime,
    arch,
    "better_sqlite3.node"
  );
  const hash = createHash("sha256").update(
    JSON.stringify({
      runtime,
      version,
      arch,
      platform: process.platform,
      CC: process.env.CC,
      CXX: process.env.CXX,
      CFLAGS: process.env.CFLAGS,
      CXXFLAGS: process.env.CXXFLAGS,
      LDFLAGS: process.env.LDFLAGS,
      toolchain,
    })
  );
  for (const file of [
    __filename,
    path.join(__dirname, "prepare-calibration-toolchain.js"),
    path.join(root, "native/calibration-sqlite/read_guard.hpp"),
    path.join(root, "native/calibration-sqlite/methods.cpp"),
    ...["src", "deps"].flatMap((dir) =>
      fs
        .readdirSync(path.join(upstream, dir), { recursive: true })
        .map((file) => path.join(upstream, dir, file))
    ),
    path.join(upstream, "binding.gyp"),
  ])
    if (fs.statSync(file).isFile()) hash.update(fs.readFileSync(file));
  const signature = hash.digest("hex");
  const marker = `${target}.sha256`;
  if (
    fs.existsSync(target) &&
    fs.existsSync(marker) &&
    fs.readFileSync(marker, "utf8") === signature
  )
    return target;
  const directory = fs.mkdtempSync(path.join(stageRoot, `${runtime}-${version}-${arch}-`));
  const temporaryTarget = `${target}.${process.pid}.tmp`;
  const temporaryMarker = `${marker}.${process.pid}.tmp`;
  try {
    for (const item of ["src", "deps", "binding.gyp"])
      fs.cpSync(path.join(upstream, item), path.join(directory, item), {
        recursive: true,
        preserveTimestamps: true,
      });
    const replace = (file, before, after) => {
      const name = path.join(directory, file);
      const text = fs.readFileSync(name, "utf8");
      if (text.split(before).length !== 2) throw new Error(`Unexpected SQLite source: ${file}`);
      fs.writeFileSync(name, text.replace(before, after));
    };
    // Upstream compiles out the progress hook; adding a method alone is not
    // sufficient. Keep the override confined to this private build.
    replace("deps/defines.gypi", "'SQLITE_OMIT_PROGRESS_CALLBACK',", "");
    // GYP reruns this action even for an unchanged amalgamation. Preserve the
    // generated file timestamps so edits to the guard rebuild only the adapter.
    replace(
      "deps/copy.js",
      "\tfs.copyFileSync(sourceFilepath, destFilepath);",
      "\tif (!fs.existsSync(destFilepath) || !fs.readFileSync(sourceFilepath).equals(fs.readFileSync(destFilepath))) fs.copyFileSync(sourceFilepath, destFilepath);"
    );
    fs.copyFileSync(
      path.join(root, "native/calibration-sqlite/read_guard.hpp"),
      path.join(directory, "src/read_guard.hpp")
    );
    fs.copyFileSync(
      path.join(root, "native/calibration-sqlite/methods.cpp"),
      path.join(directory, "src/calibration_methods.cpp")
    );
    replace(
      "src/better_sqlite3.cpp",
      '#include "objects/database.hpp"',
      '#include "read_guard.hpp"\n#include "objects/database.hpp"'
    );
    replace(
      "src/better_sqlite3.cpp",
      '#include "objects/database.cpp"',
      '#include "objects/database.cpp"\n#include "calibration_methods.cpp"'
    );
    replace(
      "src/objects/database.hpp",
      "\tstatic NODE_METHOD(JS_prepare);",
      "\tstatic NODE_METHOD(JS_calibrationGuard);\n\tstatic NODE_METHOD(JS_calibrationPin);\n\tstatic NODE_METHOD(JS_calibrationCheck);\n\tstd::unique_ptr<CalibrationReadGuard> calibration_guard;\n\tstatic NODE_METHOD(JS_prepare);"
    );
    replace(
      "src/objects/database.cpp",
      '\tSetPrototypeMethod(isolate, data, t, "prepare", JS_prepare);',
      '\tSetPrototypeMethod(isolate, data, t, "calibrationGuard", JS_calibrationGuard);\n\tSetPrototypeMethod(isolate, data, t, "calibrationPin", JS_calibrationPin);\n\tSetPrototypeMethod(isolate, data, t, "calibrationCheck", JS_calibrationCheck);\n\tSetPrototypeMethod(isolate, data, t, "prepare", JS_prepare);'
    );
    replace(
      "src/objects/database.cpp",
      "\tif (sqlite3_open_v2(*utf8, &db_handle, mask, NULL)",
      "\tif (readonly) mask |= SQLITE_OPEN_URI;\n\tif (sqlite3_open_v2(*utf8, &db_handle, mask, NULL)"
    );
    replace(
      "src/objects/database.cpp",
      "\t\topen = false;",
      '\t\topen = false;\n\t\tsqlite3_progress_handler(db_handle, 0, nullptr, nullptr);\n\t\tif (!sqlite3_get_autocommit(db_handle)) sqlite3_exec(db_handle, "ROLLBACK", nullptr, nullptr, nullptr);'
    );
    const args = [require.resolve("node-gyp/bin/node-gyp.js"), "configure", `--arch=${arch}`];
    const buildArgs = [args[0], "build", "--jobs=2"];
    if (runtime === "electron")
      args.push(`--target=${version}`, "--dist-url=https://electronjs.org/headers");
    if (toolchain) {
      replace(
        "binding.gyp",
        "'includes': ['deps/common.gypi'],",
        `'includes': ['deps/common.gypi', ${JSON.stringify(path.join(toolchainDirectory, "libcxx.gypi").replaceAll("\\", "/"))}],`
      );
      replace(
        "binding.gyp",
        "'target_name': 'better_sqlite3',\n      'dependencies': ['deps/sqlite3.gyp:sqlite3'],",
        "'target_name': 'better_sqlite3',\n      'dependencies': ['deps/sqlite3.gyp:sqlite3', 'calibration_libcxx'],"
      );
      // Clang emits native COFF objects, not MSVC's /GL intermediate format.
      args.push("--node_with_ltcg=false");
    }
    execFileSync(process.execPath, args, { cwd: directory, stdio: "inherit" });
    if (toolchain) {
      // node-gyp 12 treats build arguments as MSBuild target names. Invoke the
      // MSBuild it discovered directly so compiler properties remain properties.
      const config = JSON.parse(
        fs.readFileSync(path.join(directory, "build/config.gypi"), "utf8").replace(/^#.*\n/, "")
      );
      execFileSync(
        config.variables.msbuild_path,
        [
          "build/binding.sln",
          "/p:Configuration=Release",
          `/p:Platform=${{ x64: "x64", arm64: "ARM64", ia32: "Win32", arm: "ARM" }[arch]}`,
          "/p:CLToolExe=clang-cl.exe",
          `/p:CLToolPath=${path.join(toolchain.compilerDirectory, "bin")}`,
          "/m:2",
          "/nodeReuse:false",
          "/nologo",
          "/clp:Verbosity=minimal",
        ],
        { cwd: directory, stdio: "inherit" }
      );
    } else {
      execFileSync(process.execPath, buildArgs, { cwd: directory, stdio: "inherit" });
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Readers can only observe complete binaries. Publish the signature last;
    // interruption leaves an absent marker, forcing the next builder to rebuild.
    fs.copyFileSync(path.join(directory, "build/Release/better_sqlite3.node"), temporaryTarget);
    fs.writeFileSync(temporaryMarker, signature);
    fs.rmSync(marker, { force: true });
    fs.renameSync(temporaryTarget, target);
    fs.renameSync(temporaryMarker, marker);
    console.log(`Calibration SQLite (${runtime} ${version} ${arch}): ${target}`);
    return target;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(temporaryTarget, { force: true });
    fs.rmSync(temporaryMarker, { force: true });
  }
}

if (require.main === module)
  build({ runtime: process.argv[2] || "electron", arch: process.argv[3] || process.arch });
module.exports = { build };
