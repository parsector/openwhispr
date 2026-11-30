// Electron's Windows V8 API returns Chromium libc++ types (std::__Cr), not
// MSVC STL types. Build with its exact Clang, libc++ headers and libc++ sources.
// Keep all downloads and generated build configuration in the private stage.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const tar = require("tar");
const unzipper = require("unzipper");

async function get(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Toolchain download failed: ${response.status} ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

async function chromiumFile(revision, file) {
  const encoded = await get(
    `https://chromium.googlesource.com/chromium/src/+/${revision}/${file}?format=TEXT`
  );
  return Buffer.from(encoded.toString(), "base64").toString();
}

function match(text, pattern, label) {
  const value = text.match(pattern)?.[1];
  if (!value) throw new Error(`Cannot determine Electron ${label}`);
  return value;
}

async function prepare(version, directory) {
  const marker = path.join(directory, "toolchain.json");
  const scriptHash = createHash("sha256").update(fs.readFileSync(__filename)).digest("hex");
  if (fs.existsSync(marker) && JSON.parse(fs.readFileSync(marker)).scriptHash === scriptHash)
    return;
  fs.mkdirSync(directory, { recursive: true });
  const deps = (
    await get(`https://raw.githubusercontent.com/electron/electron/v${version}/DEPS`)
  ).toString();
  const chromium = match(deps, /'chromium_version':\s*'([^']+)'/, "Chromium revision");
  const chromiumDeps = await chromiumFile(chromium, "DEPS");
  const libcxx = match(chromiumDeps, /'libcxx_revision':\s*'([^']+)'/, "libc++ revision");
  const llvmLibc = match(chromiumDeps, /'llvm_libc_revision':\s*'([^']+)'/, "LLVM libc revision");
  const update = await chromiumFile(chromium, "tools/clang/scripts/update.py");
  const clang = `${match(update, /CLANG_REVISION = '([^']+)'/, "Clang revision")}-${match(
    update,
    /CLANG_SUB_REVISION = (\d+)/,
    "Clang subrevision"
  )}`;
  console.log(
    `Calibration Windows toolchain: Electron ${version}, Clang ${clang}, libc++ ${libcxx}`
  );

  const compilerDirectory = path.join(directory, "clang");
  const compilerArchive = path.join(directory, "clang.tar.xz");
  if (!fs.existsSync(compilerArchive))
    fs.writeFileSync(
      compilerArchive,
      await get(
        `https://commondatastorage.googleapis.com/chromium-browser-clang/Win/clang-${clang}.tar.xz`
      )
    );
  fs.mkdirSync(compilerDirectory, { recursive: true });
  // Use Windows' bundled bsdtar even when packaging runs from Git Bash.
  // Relative archive paths also prevent GNU tar treating D: as a remote host.
  const archiveTool =
    process.platform === "win32" ? path.join(process.env.SystemRoot, "System32", "tar.exe") : "tar";
  execFileSync(archiveTool, ["-xf", "clang.tar.xz", "-C", "clang"], {
    cwd: directory,
    stdio: "inherit",
  });

  const libcxxDirectory = path.join(directory, "libcxx");
  // @electron/get verifies the release's SHA256 checksum for these headers,
  // which also contain Electron's patched ABI configuration (__Cr, ABI v1).
  const { downloadArtifact } = await import("@electron/get");
  const headers = await downloadArtifact({
    version,
    artifactName: "libcxx_headers.zip",
    isGeneric: true,
  });
  await (await unzipper.Open.file(headers)).extract({ path: libcxxDirectory });
  const sourceDirectory = path.join(libcxxDirectory, "src");
  const sourceArchive = path.join(directory, "libcxx-src.tgz");
  fs.writeFileSync(
    sourceArchive,
    await get(
      `https://chromium.googlesource.com/external/github.com/llvm/llvm-project/libcxx.git/+archive/${libcxx}/src.tar.gz`
    )
  );
  fs.mkdirSync(sourceDirectory, { recursive: true });
  await tar.x({ file: sourceArchive, cwd: sourceDirectory });

  // libc++'s from_chars implementation uses this header-only LLVM libc
  // dependency. Match Chromium's revision and LIBC_NAMESPACE configuration.
  const llvmLibcDirectory = path.join(directory, "llvm-libc");
  const llvmLibcArchive = path.join(directory, "llvm-libc.tgz");
  fs.writeFileSync(
    llvmLibcArchive,
    await get(
      `https://chromium.googlesource.com/external/github.com/llvm/llvm-project/libc.git/+archive/${llvmLibc}.tar.gz`
    )
  );
  fs.mkdirSync(llvmLibcDirectory, { recursive: true });
  await tar.x({ file: llvmLibcArchive, cwd: llvmLibcDirectory });

  // Use Chromium's source list for this release. The Windows runtime uses
  // vcruntime for the language ABI; no separate libc++abi DLL is shipped.
  const gn = await chromiumFile(chromium, "buildtools/third_party/libc++/BUILD.gn");
  const library = gn.slice(gn.indexOf('target(libcxx_target_type, "libc++")'));
  const common = match(library, /sources = \[([\s\S]*?)\]/, "libc++ sources");
  const windows = match(
    library,
    /if \(is_win\) \{\s*sources \+= \[([\s\S]*?)\]/,
    "Windows libc++ sources"
  );
  const files = [
    ...`${common}${windows}`.matchAll(/"\/\/third_party\/libc\+\+\/src\/src\/([^"]+)"/g),
  ].map((entry) => entry[1]);
  files.push("new.cpp");
  const sources = files.map((file) => path.join(sourceDirectory, file).replaceAll("\\", "/"));
  for (const file of sources)
    if (!fs.existsSync(file)) throw new Error(`Missing Electron libc++ source: ${file}`);
  const includeDirs = [path.join(libcxxDirectory, "include"), libcxxDirectory, sourceDirectory].map(
    (file) => file.replaceAll("\\", "/")
  );
  const defines = [
    "_LIBCPP_DISABLE_VISIBILITY_ANNOTATIONS",
    "_LIBCPP_HARDENING_MODE=_LIBCPP_HARDENING_MODE_EXTENSIVE",
  ];
  const settings = {
    target_defaults: { include_dirs: includeDirs, defines },
    targets: [
      {
        target_name: "calibration_libcxx",
        type: "static_library",
        win_delay_load_hook: "false",
        sources,
        include_dirs: [llvmLibcDirectory.replaceAll("\\", "/")],
        defines: ["_LIBCPP_BUILDING_LIBRARY", "LIBC_NAMESPACE=__llvm_libc_cr"],
        msvs_settings: {
          VCCLCompilerTool: {
            AdditionalOptions: [
              "/std:c++latest",
              "/clang:-Wno-macro-redefined",
              // libc++ owns the reserved standard-library init priority 100.
              "/clang:-Wno-init-priority-reserved",
            ],
            ExceptionHandling: 1,
            RuntimeTypeInfo: "true",
          },
        },
      },
    ],
  };
  fs.writeFileSync(path.join(directory, "libcxx.gypi"), JSON.stringify(settings, null, 2));
  fs.writeFileSync(
    marker,
    JSON.stringify({ scriptHash, version, chromium, clang, libcxx, llvmLibc, compilerDirectory })
  );
}

if (require.main === module)
  prepare(process.argv[2], path.resolve(process.argv[3])).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });

module.exports = { prepare };
