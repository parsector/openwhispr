# Guarded calibration reader

Calibration and validation use this live read-only reader in a worker, with no
database copy fallback. The required Windows and macOS packaged proofs preceded
removal of the old copy path; revision-specific evidence is in the D8 builder report.

The build stages the pinned better-sqlite3 12.11.1 sources under `build/`;
it never changes the installed `node_modules`. It removes
`SQLITE_OMIT_PROGRESS_CALLBACK`, enables native URI opening for read-only
connections, and adds three internal methods. The handler runs every 1,000 VM
instructions, reads a shared atomic flag and `uv_hrtime()`, and observes WAL
identity/header/size at most 50 ms apart during active SQL. It never enters
JavaScript or issues SQL. JS statement/iterator boundaries also check the guard
and clamp lock waits to the remaining deadline, up to 100 ms.

Limits: 15 s overall preparation, 5 s from pinning, observed growth alarm at
64 MiB, absolute pressure above 128 MiB. These are retention and observation
bounds, without writer capacity reservations. Abort reasons latch until close.
The native close path disables the hook, rolls back any remaining transaction,
finalizes statements, and closes SQLite before releasing its guard state.

Writers and readers **must load the same compiled library**. Two separately
linked SQLite copies in a process have separate POSIX lock registries. This
breaks lock coordination even if they contain identical SQLite source. The
packaging hooks therefore install the guarded build at the packaged default
better-sqlite3 addon path, and the reader uses that same path. No second SQLite
library is loaded alongside the application binding. The new methods are idle
on ordinary application connections.

Source `npm start` and `npm run dev` build the Electron adapter through
`compile:native`. `calibrationNativeReader.bindingPath()` selects the staged
`resources/bin/calibration-sqlite/electron/<arch>/better_sqlite3.node` under
Electron and the corresponding `node` directory under Node. The application
writer uses that same selector. Run `npm run compile:calibration-sqlite` to build
the source Electron adapter directly; it does not patch shared dependencies.
Packaged runs use the installed guarded default addon when no staged build exists.

Build and test the isolated native seam:

```sh
npm run compile:calibration-sqlite -- node
PATH=/opt/data/cache/scratch/bin:$PATH ELECTRON_OVERRIDE_DIST_PATH=/tmp REQUIRE_DB_TESTS=1 taskset -c 2,3 node --import tsx --test test/helpers/calibrationNativeReader.test.js
```

The native test fixture builds its binding if needed, without a skipped-test
fallback. Its writer and reader use the same staged addon. The installed stock
addon remains untouched.

`beforePack` builds for the target Electron ABI and architecture. `afterPack`
installs the addon and executes `calibrationNativeProbe` with the packaged
executable. The probe uses a real WAL writer and a worker reader, checks
read-only/query-only enforcement, old-generation reads after a concurrent write,
synchronous SQL deadline and shared cancellation, close acknowledgement,
checkpoint reuse, and reopening. A failed probe fails packaging. Cross-OS
packaging is refused because it cannot run this target-runtime proof.

On Windows, Electron's `SharedArrayBuffer::GetBackingStore()` returns a
Chromium libc++ `std::__Cr::shared_ptr`; MSVC's STL has a different ABI.
`prepare-calibration-toolchain.js` stages the Clang revision selected by the
target Electron's Chromium release, the release's checksum-verified libc++
headers and ABI configuration, its pinned libc++ sources, and their LLVM libc
header dependency. The addon links
that static runtime using Chromium's Windows source list. MSVC link-time code
generation is disabled for these Clang COFF objects. This keeps the real V8
backing-store ownership API and the guard unchanged. macOS uses its compatible
system libc++; Node builds retain their own runtime toolchain.

The smaller ASAR fixture uses these same build/install/probe hooks on the
current operating system:

```sh
node test/d8/packageNativeProbe.cjs
```

It is a native packaging fixture, not a full application release build. Evidence
applies only to the operating system where it ran. The dedicated Actions workflow
runs the named compatibility test on Windows and macOS; an unexecuted workflow
is not evidence for either target.
