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
