# Calibration read-only admission fix

Branch: `fix/calibration-readonly-busy`. Base: `9a5636925`.
Verified locally on Linux arm64, Node `v26.7.0`, `better-sqlite3@12.11.1`.

## Finding

The reproduced failure was missing guarded-adapter capability, before any database open or corruption check. At the base revision, `openCalibrationReader()` checks `typeof addon.Database?.prototype.calibrationGuard !== "function"` and throws `calibration_db_readonly_unavailable`. `bindingPath()` selects the upstream, unguarded addon when the staged D8 addon is absent. That reports an installation/build problem as database recovery damage.

The original voice-exemplar test failed locally without another connection holding a lock. Building the guarded Node adapter, without changing application code or the test, made the same test pass.

The release workflow rebuilt upstream `better-sqlite3`, but did not build the guarded adapter. On the base file list, the native-reader test that builds that adapter belongs to shard 1; `voiceExemplarAudio.test.js` belongs to shard 2. Separate CI jobs cannot share that generated binary. No guarded binaries are tracked in Git. This explains why prior local builds can hide the missing setup in a clean CI shard.

I inspected the failed log from [release run 46596805108](https://github.com/parsector/openwhispr/actions/runs/46596805108). It contains the supplied refusal and client stack, but does not expose the original worker cause. The precise CI worker branch cannot be independently recovered from that payload; the missing-capability branch is directly reproduced locally.

There is no `PRAGMA quick_check` in this admission path. The other recovery refusals inspect sidecar readability, read-only/query-only enforcement, SQLite `SQLITE_READONLY*` errors, or the pinned connection's WAL mode. `SQLITE_BUSY*`/`SQLITE_LOCKED*` already translate to `calibration_db_busy`; `SQLITE_CANTOPEN` translates to `calibration_db_unavailable`.

## Changes

- Build the guarded Node adapter before release and nightly test shards, and before standalone voice-exemplar fixtures open their writer connections.
- Give addon loading/capability failures the distinct, non-retryable `calibration_db_adapter_unavailable` code and safe message: “The calibration database reader is unavailable; restart the app and retry”. Existing recovery and corruption messages stay unchanged.
- Retry only raw `SQLITE_BUSY*`/`SQLITE_LOCKED*` errors during admission (open, read-only setup, and snapshot pinning), with backoff from 1 ms up to 16 ms. Include SQLite's own busy-handler waits in the existing **100 ms per-operation budget**. The native check accepts a lower busy-wait cap so retries cannot multiply that budget. Exhaustion stays retryable `calibration_db_busy`. Inventory operations retain the native busy handler and preserve any error: JavaScript must not retry a failed iterator's `next()`, because upstream finalizes it on error and a repeat could silently return end-of-data.
- Preserve the single connection and pinned read transaction, `mode=ro`, `query_only`, 15-second preparation deadline, 5-second pin deadline, WAL bounds, transaction-local fingerprints, and zero-copy preparation. No transaction restart or copy fallback was added.
- Add real SQLite coverage for a transient exclusive WAL write lock, an exhausted lock wait, unavailable adapter capability, and an invalid schema b-tree page. Corruption is attempted once and retains the existing `calibration_db_unavailable` / `SQLITE_CORRUPT` outcome. Hot-journal recovery and unreadable sidecars retain `calibration_db_readonly_unavailable`.

The lock fixture uses the same guarded native library for both connections. A zero-wait read first proves that the writer really blocks the reader with `SQLITE_BUSY`. Full read-only preparation then waits while that writer holds its transaction, succeeds after a commit scheduled 50 ms later, returns one selected row and a fingerprint, reports zero copied bytes, and releases its snapshot. The companion case holds the lock and verifies an honest busy outcome within 250 ms.

## Red runs before the fix

First reproduced command, with the guarded adapter initially absent:

```sh
node --import tsx --test --test-name-pattern='playback, candidate resolution and calibration prefer' test/helpers/voiceExemplarAudio.test.js
```

Actual result: `tests 1`, `pass 0`, `fail 1`; `calibration_db_readonly_unavailable`, message “The database needs recovery or readable sidecars; restart the app and retry”, `sqliteCode: undefined`. No competing connection was introduced. Log: `build/calibration-busy-proof/baseline-voice.tap`.

After `node scripts/build-calibration-sqlite.js node`, that same command passed **1/1**, before application changes. Log: `build/calibration-busy-proof/baseline-staged-voice.tap`.

The new tests were also run before the fix:

```sh
node --import tsx --test --test-reporter=tap --test-name-pattern='unguarded adapter|genuine database corruption|transient write lock' test/helpers/calibrationNativeReader.test.js test/helpers/calibrationReadonlyAdmission.test.js
```

Actual output: `# tests 3`, `# pass 2`, `# fail 1`. The adapter test expected `calibration_db_adapter_unavailable` and received `calibration_db_readonly_unavailable`. Real transient contention and corruption already passed on the base reader once the guarded adapter existed. Log: `build/calibration-busy-proof/red-admission.tap`.

**I did not reproduce a busy/locked error being misclassified as recovery damage.** The red regression is the missing adapter being misclassified. The contention tests preserve and extend coverage of the requested behavior; they were not made artificially red.

## Green runs

Every run below exited 0 with zero failures, cancellations, skips, or todos.

```sh
node --import tsx --test test/helpers/voiceExemplarAudio.test.js
```

Final-code output: `tests 77`, `pass 77`, `fail 0`, `skipped 0`, `duration_ms 39354.142773`. Log: `build/calibration-busy-proof/green-voice-final.tap`.

A separate cold-start setup check, before the final admission-only retry review, also passed 77/77 in 43922.5127 ms after moving the generated guarded binary out of its staging path. The test's setup rebuilt the real adapter successfully. Log: `build/calibration-busy-proof/green-voice-cold.tap`. The temporary backup binary was removed after success.

```sh
node --import tsx --test --test-concurrency=2 test/helpers/voiceExemplarAudio.test.js test/helpers/speakerEmbeddingVersionDatabase.test.js
```

Final-code output: `tests 82`, `pass 82`, `fail 0`, `skipped 0`, `duration_ms 38174.320534`. The neighboring database file uses real `better-sqlite3` connections. Log: `build/calibration-busy-proof/green-concurrent-final.tap`.

```sh
node --import tsx --test --test-reporter=tap test/helpers/calibrationNativeReader.test.js test/helpers/calibrationReadonlyAdmission.test.js test/d8/preparation.test.cjs test/d8/readonlyRecovery.test.cjs test/d8/lifecycle.test.cjs
```

Final-code output: `# tests 29`, `# pass 29`, `# fail 0`, `# skipped 0`, `# duration_ms 18999.220594`. Includes native deadlines, cancellation, pinned snapshot consistency, WAL growth/identity, transient contention, exhausted contention, immediate corruption refusal, transaction-local fingerprints, closure before handoff, memory bounds, hot-journal refusal without recovery writes, and unreadable-sidecar refusal. Log: `build/calibration-busy-proof/green-d8-final.tap`.

Additional successful checks:

```sh
node_modules/.bin/prettier --check src/helpers/calibrationNativeReader.js test/helpers/calibrationNativeReader.test.js test/helpers/calibrationReadonlyAdmission.test.js test/lib/calibrationReadonlyWorker.js .github/workflows/release-fork.yml .github/workflows/nightly-tests.yml
node_modules/.bin/eslint test/helpers/calibrationNativeReader.test.js test/helpers/calibrationReadonlyAdmission.test.js test/lib/calibrationReadonlyWorker.js --max-warnings=0
node --check src/helpers/calibrationNativeReader.js
git diff --check
```

Prettier output: `All matched files use Prettier code style!`. ESLint, syntax, and whitespace checks exited 0 without diagnostics. The two added setup lines in the pre-existing voice test were left in its established formatting; the rest of that file was not reformatted.

## Review steps and changed ranges

1. `098d85aa6` — regression tests first; the adapter classification test is red on the base implementation.
2. `6f35ea1e0` — adapter setup/classification, bounded transient admission retries, and exhausted-lock coverage.
3. This report is committed separately.

Ranges below refer to added/changed lines compared with `9a5636925`; the reader has multiple hunks within the indicated span.

| File                                                | Changed range           |
| --------------------------------------------------- | ----------------------- |
| `.github/workflows/nightly-tests.yml`               | +38–39                  |
| `.github/workflows/release-fork.yml`                | +138–139                |
| `native/calibration-sqlite/methods.cpp`             | +39–40                  |
| `src/helpers/calibrationNativeReader.js`            | +20–260, multiple hunks |
| `test/helpers/calibrationNativeReader.test.js`      | +85–139                 |
| `test/helpers/calibrationReadonlyAdmission.test.js` | +1–84, new file         |
| `test/helpers/voiceExemplarAudio.test.js`           | +26–27                  |
| `test/lib/calibrationReadonlyWorker.js`             | +1–68, new file         |
| `builder-report.md`                                 | New report              |

## Limits

No release workflow or complete four-shard suite was rerun remotely. Local verification uses Node 26/Linux arm64; the failing release gate used Node 24/Ubuntu. The updated native adapter was compiled and exercised for local Node only, not Electron, macOS, or Windows. Real contention produced `SQLITE_BUSY`, not `SQLITE_LOCKED`; the latter shares the retry classification but was not separately reproduced. Generated logs remain in the ignored `build/calibration-busy-proof/` directory and are not committed. No tests were skipped, assertions weakened, or timeouts raised.

## Round 2 — 2026-12-01

Read `/opt/data/dev/plans/openwhispr/readonly/astra-review-readonly-busy.md` in full. The three original commits remain intact. Added implementation commit `e70f0aa1c`. **P1 remains unresolved; this is not the requested complete admission proof or a ship approval.** The adapter classification, CI provisioning, and cold concurrent build checks below are proved locally.

### Changes per finding

- **CI provisioning:** retained the explicit guarded Node adapter build in every `release-fork.yml` gate shard (lines 138–139), and the corresponding nightly prebuild. Added an explicit guarded Electron adapter build to both packaged compatibility workflows, before their tests. Each matrix job builds its own artifact. The packaged probe's existing `beforePack` hook subsequently rechecks that cache under the same lock.
- **Packaging classification:** retained the non-retryable `calibration_db_adapter_unavailable` code from round 1 and changed its message to “The app's guarded database reader is missing or could not load; reinstall or rebuild the app”. Added real missing-library and unloadable-library tests, and strengthened the upstream/unguarded-addon test to require that message. They exercise the pre-open classification without creating a database. The corruption fixture still creates and corrupts a real SQLite database.
- **P2 serialization/publication:** the builder acquires `build/calibration-sqlite/build.lock` using exclusive creation before checking the cache, preparing the Windows toolchain, staging sources, or compiling. This also serializes different runtime/architecture builds sharing that toolchain. Waiters recheck the signature after acquiring the lock. Each cache miss patches a unique temporary source directory. The binary and signature are written to temporary files beside their destinations, the old signature is removed, and the complete binary is renamed into place before the new signature is renamed. Normal success/failure releases the lock and removes temporary sources/publications. A killed builder can leave a stale lock: it is deliberately never stolen from a potentially live compiler; the separate build-lock wait fails after ten minutes with a cleanup diagnostic. No reader timeout changed.
- **P1 proof gap:** a 150 ms release delay was tested against both revisions. Both refuse with `calibration_db_busy`. The branch's retry budget includes SQLite's handler time in the same 100 ms allowance (`retryTransient`); a continuously held lock exceeding that allowance cannot be admitted without extending it. The original 50 ms test remains ordinary contention coverage, not proof of JavaScript retries. No real handler-bypassing admission case was proved. Clarification was requested about this conflict with “No raised timeouts”; no timeout extension or synthetic error injection was applied.

The historical CI explanation remains the pre-open missing-capability branch, not a reproduced CI lock. The historical log lacks the original worker cause/SQLite code, so that branch remains an evidence-backed causal reconstruction rather than a directly logged branch identifier.

### Fresh red-on-base runs

Created an isolated detached worktree at `build/calibration-busy-proof/round2-base`, at exactly `9a563692551c405f11754838b4f8dd94de3d99f3`. Its `src`, `native`, and `scripts` have no changes; its adapter was compiled using the base builder/native sources. Only regression test files were overlaid. Dependencies resolve to this checkout's installed Node dependencies.

From that base worktree:

```sh
node --import tsx --test --test-reporter=tap --test-name-pattern='unguarded adapter|missing guarded adapter|unloadable guarded adapter|genuine database corruption' test/helpers/round2NativeReader.test.js
```

Exit **1**; `tests 4`, `pass 1`, `fail 3`, `skipped 0`, `duration_ms 157469.545272` (includes native compilation). All three adapter tests failed specifically with:

```text
+ code: 'calibration_db_readonly_unavailable'
+ message: 'The database needs recovery or readable sidecars; restart the app and retry'
- code: 'calibration_db_adapter_unavailable'
- message: /guarded database reader is missing or could not load; reinstall or rebuild the app/
ok 4 - D8 genuine database corruption refuses immediately without retry or writes
```

Full failing output: `build/calibration-busy-proof/round2-red-adapter-corruption.tap`. The missing guarded adapter is therefore independently red on base. Corruption passed there, with the original single-attempt, prompt-refusal, and unchanged-bytes assertions.

For the longer-lock experiment, copied the admission test, changed the release delay and elapsed lower bound from 50 to 150 ms, and used the already-built adapter. From the base worktree:

```sh
node --import tsx --test --test-reporter=tap --test-name-pattern='transient write lock' test/helpers/round2BudgetProof.test.js
```

Exit **1**; `tests 1`, `pass 0`, `fail 1`, `skipped 0`, `duration_ms 1583.35129`; refusal `calibration_db_busy`. Saved output: `build/calibration-busy-proof/round2-150ms-base.tap`.

The same experiment on this branch also exited **1** with `calibration_db_busy`, `tests 1`, `pass 0`, `fail 1`, `skipped 0`, `duration_ms 1199.131245`. Saved output: `build/calibration-busy-proof/round2-150ms-branch.tap`. The exploratory test was moved out of the suite into `build/calibration-busy-proof/round2-150ms-repro.test.cjs`, with fixture/worker paths adjusted for that location. Its replay command is:

```sh
node --test --test-reporter=tap --test-name-pattern='transient write lock' build/calibration-busy-proof/round2-150ms-repro.test.cjs
```

Replay also exited **1**: `tests 1`, `pass 0`, `fail 1`, `skipped 0`, `duration_ms 1345.327044`. Output: `build/calibration-busy-proof/round2-150ms-branch-replay.tap`. These are saved counterexamples to the requested green result under the current cap, not claimed regression proof. No failing exploratory test was left in the normal test suite.

### Cold concurrent and D8 checks

Deleted the staged Node binary and its signature before starting the required concurrent command:

```sh
node -e 'const fs = require("node:fs"); const p = "resources/bin/calibration-sqlite/node/" + process.arch + "/better_sqlite3.node"; for (const suffix of ["", ".sha256"]) fs.rmSync(p + suffix, {force:true}); console.log("Removed staged Node adapter and signature:", p);'
node --import tsx --test --test-reporter=tap --test-concurrency=2 test/helpers/voiceExemplarAudio.test.js test/helpers/calibrationNativeReader.test.js test/helpers/calibrationReadonlyAdmission.test.js test/helpers/speakerEmbeddingVersionDatabase.test.js
```

Exit **0**; `tests 98`, `pass 98`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 200260.961407`. Full output: `build/calibration-busy-proof/round2-green-cold-concurrent.tap`. It contains exactly one `Calibration SQLite (node ...)` build completion and one `Waiting for calibration SQLite build lock` message. This includes all 77 voice tests, both admission tests, genuine corruption, and all three packaging-fault assertions.

During compilation, `round2-cold-build-state.json` recorded a lock owner with both `binaryPublished:false` and `signaturePublished:false`. After completion, `round2-published-state.json` recorded `lockExists:false`, a 64-byte signature, all three native guard methods, and no temporary publication files. Both files are under `build/calibration-busy-proof/`.

```sh
node --import tsx --test --test-reporter=tap test/d8/preparation.test.cjs test/d8/readonlyRecovery.test.cjs test/d8/lifecycle.test.cjs
```

Exit **0**; `tests 15`, `pass 15`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 16101.763154`. Output: `build/calibration-busy-proof/round2-green-d8.tap`. The pinned transaction, transaction-local fingerprints, no-copy behavior, hot-journal/unreadable-sidecar refusal, and closure checks remain green. Native deadline, WAL-growth/identity, cancellation, and snapshot tests passed in the cold concurrent run. Thresholds remain `0.65 / 0.08 / 1.6`.

Additional checks exited **0**:

```sh
node_modules/.bin/eslint scripts/build-calibration-sqlite.js test/helpers/calibrationNativeReader.test.js --max-warnings=0
node_modules/.bin/prettier --check scripts/build-calibration-sqlite.js src/helpers/calibrationNativeReader.js test/helpers/calibrationNativeReader.test.js .github/workflows/release-fork.yml .github/workflows/packaged-compatibility.yml .github/workflows/packaged-compatibility-arm64.yml
node --check scripts/build-calibration-sqlite.js
node --check src/helpers/calibrationNativeReader.js
git diff --check
```

ESLint/syntax/whitespace checks produced no diagnostics; Prettier reported `All matched files use Prettier code style!`. Captured lint/format output: `build/calibration-busy-proof/round2-eslint.log` and `round2-prettier.log`. An earlier ESLint invocation included the configured-ignored reader file and correctly failed on its ignore warning; the final invocation checks the lintable changed files, with reader syntax and formatting checked separately.

Round-2 changed ranges relative to `ff809904e`:

| File                                                 | Changed lines                                  |
| ---------------------------------------------------- | ---------------------------------------------- |
| `.github/workflows/packaged-compatibility.yml`       | +35–36                                         |
| `.github/workflows/packaged-compatibility-arm64.yml` | +36–37                                         |
| `scripts/build-calibration-sqlite.js`                | +11–47, +112–238 (wrapped existing build body) |
| `src/helpers/calibrationNativeReader.js`             | 21                                             |
| `test/helpers/calibrationNativeReader.test.js`       | +96–101, +109–129                              |
| `builder-report.md`                                  | Appended round-2 evidence                      |

Remaining limits: **no base-red/branch-green lock regression**, no real `SQLITE_LOCKED` reproduction, no remote workflow rerun, no Electron/macOS/Windows execution, and no forced-crash/stale-lock recovery test. Local verification is Node `v26.7.0`, Linux arm64, `better-sqlite3@12.11.1`. The normal suite has no added skips, weakened assertions, raised reader timeouts, copy fallback, or fake database. Evidence and isolated proof checkout remain in the ignored `build/calibration-busy-proof/` directory; key red output is also preserved above.

## Round 3 — 2026-12-01 — independent lock retry budget

**The 150 ms lock case now differs from base: red on `9a5636925`, green on this branch.** This closes the round-2 P1 proof gap. All existing commits through `3d8e77f7d` are retained.

Admission retries now get a separate **2,000 ms ceiling**, counting both native waits and JavaScript backoff. The absolute retry deadline is clamped to the caller's surviving operation/overall deadline. Each attempt also clamps to the surviving pin deadline and keeps SQLite's individual busy-handler wait at **at most 100 ms**, including the initial constructor before a native guard exists. Backoff remains 1, 2, 4, 8, then at most 16 ms, clamped to the same deadlines. An expired window cannot start another attempt. Exhaustion preserves `calibration_db_busy`; a run/pin deadline preserves `calibration_preparation_timeout`.

Only the retry window changed. The default 15 s operation deadline, 5 s pin deadline, native guard, thresholds, read-only connection, pinned snapshot, and D8 guarantees remain unchanged. Exhaustion assertions now require 1,950–2,250 ms, replacing the old window's under-250 ms assertion; this checks both that the larger budget buys time and that refusal follows promptly after it is spent. The corruption test and its assertions are unchanged.

### Saved red-on-base proof

Reused the isolated detached checkout at `build/calibration-busy-proof/round2-base`, at exactly `9a563692551c405f11754838b4f8dd94de3d99f3`. Its `src`, `native`, and `scripts` still match that commit (`git diff --exit-code 9a5636925 -- src native scripts` exits 0). Its guarded adapter was built from base sources. Overlaid only the round-3 admission test as `test/helpers/round3BudgetProof.test.js` and its test worker.

From that base checkout:

```sh
node --import tsx --test --test-reporter=tap --test-name-pattern='150 ms transient write lock' test/helpers/round3BudgetProof.test.js
```

Exit **1**. Saved full output: `build/calibration-busy-proof/round3-red-base-150ms.tap`. Key actual output:

```text
not ok 1 - D8 preparation waits for a 150 ms transient write lock on the live WAL database
  error: 'The database is busy; retry calibration'
  code: 'calibration_db_busy'
# tests 1
# pass 0
# fail 1
# cancelled 0
# skipped 0
# duration_ms 1359.52253
```

The identical test also failed on this branch **before** the round-3 implementation, using:

```sh
node --import tsx --test --test-reporter=tap --test-name-pattern='150 ms transient write lock' test/helpers/calibrationReadonlyAdmission.test.js
```

Exit **1**; `tests 1`, `pass 0`, `fail 1`, `skipped 0`, `duration_ms 1316.555383`, same `calibration_db_busy`. Output: `build/calibration-busy-proof/round3-red-before-fix-150ms.tap`.

The fixture uses a real writer connection in exclusive WAL locking mode with an active write transaction. A second connection first proves the read is blocked with `SQLITE_BUSY`. Only then does the parent schedule release 150 ms later. No BUSY errors are injected. Success must complete full preparation, return the selected row and fingerprint, copy zero database bytes, close the reader, and allow a truncating checkpoint.

### Green, exhaustion, corruption, and deadline bounds

```sh
node --import tsx --test --test-reporter=tap test/helpers/calibrationReadonlyAdmission.test.js
```

Exit **0**; `tests 3`, `pass 3`, `fail 0`, `cancelled 0`, `skipped 0`, `todo 0`, `duration_ms 5029.587851`. Output: `build/calibration-busy-proof/round3-green-admission.tap`. The 150 ms lock succeeds in 248.421 ms; continuously held contention refuses in 2,005.688 ms with `calibration_db_busy` / `SQLITE_BUSY`; the remaining-180 ms overall budget refuses in 182.960 ms with `calibration_preparation_timeout`.

```sh
node --import tsx --test --test-reporter=tap test/helpers/calibrationNativeReader.test.js test/helpers/calibrationReadonlyAdmission.test.js test/d8/preparation.test.cjs test/d8/readonlyRecovery.test.cjs test/d8/lifecycle.test.cjs
```

Exit **0**. Full output: `build/calibration-busy-proof/round3-green-d8.tap`.

```text
# tests 33
# suites 0
# pass 33
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 16343.25297
```

Results from that combined run:

| Case | Actual result |
| --- | --- |
| Exclusive WAL lock released after 150 ms | Full preparation succeeds in **229.607 ms**; one row, fingerprint, zero copy bytes, closed connection, successful checkpoint |
| Exclusive WAL lock held beyond retry window | **2,005.089 ms**, `calibration_db_busy`, `SQLITE_BUSY`, retryable; no copy |
| Existing native-reader exhaustion case | **2,002.419 ms**, `calibration_db_busy`, `SQLITE_BUSY`; no fallback |
| Overall deadline with 180 ms surviving | Preparation **180.077 ms**, worker result **182.077 ms** including surrounding overhead, `calibration_preparation_timeout`; abort-to-close **0.118 ms** |
| Pin deadline with about 200 ms surviving | **5,001.255 ms** from pin start, `calibration_preparation_timeout`; abort-to-close **0.331 ms** |
| Genuine corruption, unchanged test | Pass, whole fixture/test **10.800 ms**; `calibration_db_unavailable` / `SQLITE_CORRUPT`, non-retryable, exactly one schema-read attempt, refusal under 250 ms, database bytes identical |

The overall-deadline test uses the existing `control.deadlineNs` seam to simulate only 180 ms remaining from the unchanged 15 s budget. The real exclusive WAL lock stays held until the worker has refused and closed. It asserts timeout at that remaining budget (allowing under 50 ms for scheduling/cleanup, less than one native busy wait), rather than at the 2 s retry ceiling. The pin test spends 4,800 ms inside the real deferred-BEGIN call's test wrapper, before the schema-read retry starts; the writer lock stays held. It asserts timeout near the original 5 s pin deadline rather than a new 2 s window ending near 6.8 s. The existing native SQL deadline, pin deadline, cancellation, WAL pressure/identity, snapshot, recovery refusal, fingerprints, closure, and no-copy tests also pass.

Additional checks exited **0**:

```sh
node_modules/.bin/prettier --check src/helpers/calibrationNativeReader.js test/helpers/calibrationNativeReader.test.js test/helpers/calibrationReadonlyAdmission.test.js test/lib/calibrationReadonlyWorker.js
node_modules/.bin/eslint test/helpers/calibrationNativeReader.test.js test/helpers/calibrationReadonlyAdmission.test.js test/lib/calibrationReadonlyWorker.js --max-warnings=0
node --check src/helpers/calibrationNativeReader.js
git diff --check
```

Prettier: `All matched files use Prettier code style!` (`build/calibration-busy-proof/round3-prettier.log`). ESLint has no diagnostics (`build/calibration-busy-proof/round3-eslint.log`); syntax and whitespace checks have no diagnostics.

Round-3 changed ranges relative to `3d8e77f7d`:

| File | Changed lines in final file |
| --- | --- |
| `src/helpers/calibrationNativeReader.js` | 90–113 |
| `test/helpers/calibrationNativeReader.test.js` | 349–351, 383–412 |
| `test/helpers/calibrationReadonlyAdmission.test.js` | 9–99, multiple hunks |
| `test/lib/calibrationReadonlyWorker.js` | 7, 40–57, 68 |
| `builder-report.md` | Appended round-3 evidence, starting at line 204 |

Local verification remains Node `v26.7.0` / Linux arm64. No remote workflows or other platforms were rerun in this focused round. Real contention exercised `SQLITE_BUSY`; `SQLITE_LOCKED` remains covered by the same classifier without a separate real reproduction. Full logs and the base proof checkout remain under the ignored `build/calibration-busy-proof/` directory; the critical red output is preserved above as well.
