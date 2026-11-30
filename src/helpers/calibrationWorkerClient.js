const path = require("node:path");
const fs = require("node:fs/promises");
const { Worker } = require("node:worker_threads");

const jobsDirectory = (store) => `${store.root}.calibration-jobs`;

// Called once when IPC is registered, before any calibration can start. Only
// disposable job scratch from interrupted runs lives in this directory.
async function recover(store) {
  await fs.rm(jobsDirectory(store), { recursive: true, force: true });
}

async function runWorker(entry, database, store, scope, budget, model, options = {}) {
  const { job } = entry;
  job.abortController = new AbortController();
  const signal = job.abortController.signal;
  const started = Date.now();
  const launchedNs = process.hrtime.bigint();
  const deadlineNs = launchedNs + 15000n * 1000000n;
  const flag = new SharedArrayBuffer(4);
  let readerClosed = false,
    terminalState = "failed";
  const base = jobsDirectory(store);
  let directory;
  let worker;
  let heartbeat;
  let lastMessage = Date.now();
  const brokered = new Set();
  let modelBinding;
  let filesystemEvidence;
  let finalCheckError;
  try {
    await fs.mkdir(base, { recursive: true, mode: 0o700 });
    directory = await fs.mkdtemp(path.join(base, "run-"));
    if (job.cancelled || signal.aborted) {
      job.cancelled = true;
      job.state = "cancelled";
      return;
    }
    model ||= require("./speakerEmbeddings");
    const WorkerClass = options.WorkerClass || Worker;
    const key = store.encryption.getWorkerKey?.() ?? null;
    try {
      worker = new WorkerClass(path.join(__dirname, "../workers/calibrationWorker.js"), {
        // This entry and its dependencies are runtime JavaScript. Inheriting a
        // parent test/renderer TypeScript loader adds startup work to every job.
        execArgv: [],
        workerData: {
          databasePath: database.db.name,
          activeAccountId: database.activeAccountId ?? null,
          root: store.root,
          now: store.now(),
          directory,
          scope,
          budget,
          key,
          modelPath: model.isAvailable() ? model.getModelPath() : null,
          codecModule: options.codecModule,
          validateReport: options.validateReport,
          launchedNs,
          deadlineNs,
          flag,
        },
      });
    } finally {
      key?.fill(0);
    }
    await new Promise((resolve, reject) => {
      let finished = false;
      const finish = (error) => {
        if (finished) return;
        finished = true;
        signal.removeEventListener("abort", cancel);
        error ? reject(error) : resolve();
      };
      const cancel = () => {
        job.cancelled = true;
        Atomics.store(new Int32Array(flag), 0, 1);
        job.progress.phase = "cancelling";
        send({ type: "cancel" });
      };
      const send = (message, transfer = []) => {
        if (finished) return;
        try {
          worker.postMessage(message, transfer);
        } catch (error) {
          finish(error);
        }
      };
      signal.addEventListener("abort", cancel, { once: true });
      heartbeat = setInterval(() => {
        job.progress.elapsedMs = Date.now() - started;
        if (job.cancelled) cancel();
        else if (!readerClosed && process.hrtime.bigint() >= deadlineNs)
          Atomics.compareExchange(new Int32Array(flag), 0, 0, 2);
        if (Date.now() - lastMessage > 60000)
          finish(new Error("Calibration worker stopped responding; restart calibration"));
      }, 100);
      worker.on("error", finish);
      worker.on("messageerror", finish);
      worker.on("exit", (code) => {
        if (!finished) finish(new Error(`Calibration worker exited before completion (${code})`));
      });
      worker.on("message", (message) => {
        if (finished) return;
        lastMessage = Date.now();
        if (message.type === "bindModel") {
          const binding = Promise.resolve()
            .then(async () => {
              if (!model.bindCalibrationModel)
                throw require("./calibrationNativeReader").refusal("calibration_model_changed");
              modelBinding = Object.freeze({
                ...(await model.bindCalibrationModel(message.expected)),
                brokerToken: require("node:crypto").randomUUID(),
              });
              if (!finished && !job.cancelled) send({ type: "modelBound", binding: modelBinding });
            })
            .catch(finish)
            .finally(() => brokered.delete(binding));
          brokered.add(binding);
        } else if (message.type === "verifyModel") {
          const verification = Promise.resolve()
            .then(async () => {
              if (!modelBinding || message.modelGeneration !== modelBinding.brokerToken)
                throw require("./calibrationNativeReader").refusal("calibration_model_changed");
              await model.validateCalibrationModel(modelBinding);
              if (!finished && !job.cancelled)
                send({ type: "modelVerified", binding: modelBinding });
            })
            .catch(finish)
            .finally(() => brokered.delete(verification));
          brokered.add(verification);
        } else if (message.type === "readerClosed") {
          readerClosed = true;
          job.progress.preparation = message.preparation;
          job.readerClosed = true;
        } else if (message.type === "prepared") {
          if (!readerClosed) {
            finish(Error("Prepared before reader closure"));
            return;
          }
          job.progress.phase = "measuring";
          job.progress.preparation = message.preparation;
        } else if (message.type === "progress") {
          if (job.cancelled) return;
          Object.assign(job.progress, message.progress);
          job.progress.elapsedMs = Date.now() - started;
          job.onProgress?.();
        } else if (message.type === "key") {
          Promise.resolve()
            .then(() => store.encryption.recoverWorkerKey?.() ?? null)
            .then((key) => {
              let bytes;
              try {
                if (finished || job.cancelled) return;
                // Transfer a dedicated buffer, then erase the broker's copy.
                bytes = key && new Uint8Array(key);
                send({ type: "key", key: bytes }, bytes ? [bytes.buffer] : []);
              } finally {
                key?.fill(0);
                // A failed send leaves the transfer buffer attached locally.
                if (bytes?.byteLength) bytes.fill(0);
              }
            })
            .catch(finish);
        } else if (message.type === "embedding") {
          if (!readerClosed || job.cancelled) {
            message.samples.fill(0);
            message.samples.buffer.transfer(0);
            if (!readerClosed) finish(Error("Embedding requested before reader closure"));
            return;
          }
          // ONNX is already isolated in its utility process. Keep that shared
          // lifecycle, but move PCM conversion and all other CPU work away.
          const pending = Promise.resolve()
            .then(() => {
              if (finished) return null;
              if (!modelBinding || message.modelGeneration !== modelBinding.brokerToken)
                throw require("./calibrationNativeReader").refusal("calibration_model_changed");
              model.assertCalibrationModel(modelBinding);
              return model.extractEmbeddingFromSamples(message.samples, modelBinding);
            })
            .then(
              (vector) => {
                send({ type: "embedding", vector });
              },
              (error) => {
                // Generation refusals must not become a per-row exclusion.
                if (error.code === "calibration_model_changed") {
                  finish(error);
                  return;
                }
                send({ type: "embedding", error: error.message });
              }
            )
            .catch(finish)
            .finally(() => {
              message.samples.fill(0);
              // Inference has settled and no caller owns this transferred PCM.
              // Release its backing allocation now: leaving thousands of wiped
              // buffers for GC causes main-thread pauses during calibration.
              message.samples.buffer.transfer(0);
              brokered.delete(pending);
            });
          brokered.add(pending);
        } else if (message.type === "complete") {
          if (!readerClosed) {
            finish(Error("Completion before reader closure"));
            return;
          }
          if (job.cancelled) {
            terminalState = "cancelled";
            finish();
            return;
          }
          try {
            job.checkModelGeneration = modelBinding
              ? () => model.assertCalibrationModel(modelBinding)
              : () => {
                  if (model.isAvailable())
                    throw require("./calibrationNativeReader").refusal("calibration_model_changed");
                };
            job.checkModelGeneration();
            job.report =
              message.reportJson === undefined ? message.report : JSON.parse(message.reportJson);
            job.validationCurrent = message.validationCurrent;
            filesystemEvidence = message.filesystemEvidence;
            job.metrics = message.metrics;
            Object.assign(job.progress, message.progress);
            terminalState = "complete";
            finish();
          } catch (error) {
            finish(error);
          }
        } else if (message.type === "cancelled") {
          Object.assign(job.progress, message.progress);
          job.progress.phase = "cancelling";
          terminalState = "cancelled";
          finish();
        } else if (message.type === "failed") {
          Object.assign(job.progress, message.progress);
          const details =
            typeof message.error === "string" ? { message: message.error } : message.error;
          job.errorDetails = details;
          finish(Object.assign(new Error(details.message), details));
        }
      });
    });
  } catch (error) {
    if (job.cancelled) terminalState = "cancelled";
    else {
      delete job.report;
      job.validationCurrent = false;
      job.errorDetails ||= { code: error.code, message: error.message };
      job.progress.phase = "failing";
      job.error = error.message;
      throw error;
    }
  } finally {
    clearInterval(heartbeat);
    // Allow an async decoder to observe abort and kill its child before thread
    // termination. Termination also interrupts synchronous report/SQLite work.
    if (job.cancelled && worker) await new Promise((resolve) => setTimeout(resolve, 25));
    entry.cleanup = async () => {
      try {
        await worker?.terminate();
        job.workerStopped = true;
        // Terminating the calibration thread does not cancel the shared model
        // queue. Wait until every brokered extraction releases its PCM copies.
        await Promise.allSettled([...brokered]);
        if (directory) await fs.rm(directory, { recursive: true, force: true });
        entry.cleanupFailed = false;
      } catch (error) {
        entry.cleanupFailed = true;
        throw error;
      }
    };
    await entry.cleanup();
    if (terminalState === "complete" && !job.cancelled) {
      try {
        // Termination, broker draining and scratch removal all yield. Recheck
        // captured source files after those awaits, before publishing success.
        await require("./calibrationFilesystemEvidence").verify(
          filesystemEvidence,
          () => job.cancelled
        );
        if (!job.cancelled) job.checkModelGeneration?.();
      } catch (error) {
        delete job.report;
        job.validationCurrent = false;
        terminalState = "failed";
        job.error = error.message;
        job.errorDetails = { code: error.code, message: error.message, phase: "finishing" };
        finalCheckError = error;
      }
    }
    if (job.cancelled) {
      terminalState = "cancelled";
      job.progress.phase = "cancelling";
      job.report = null;
      job.validationCurrent = false;
    }
    job.state = terminalState;
    job.progress.elapsedMs = Date.now() - started;
  }
  if (finalCheckError) throw finalCheckError;
}
// Track every worker, including report freshness validation, by audio library.
const active = new Map();
const erasures = new Map();
async function run(job, database, store, ...args) {
  if (erasures.has(store.root)) {
    await erasures.get(store.root);
    return run(job, database, store, ...args);
  }
  const pendingCleanup = [...(active.get(store.root) || [])];
  if (pendingCleanup.length) {
    await Promise.all(pendingCleanup.map((entry) => entry.done));
    if (pendingCleanup.some((entry) => entry.cleanupFailed))
      throw Error("Calibration cleanup is incomplete");
    return run(job, database, store, ...args);
  }
  const entry = { job };
  entry.done = runWorker(entry, database, store, ...args);
  if (!active.has(store.root)) active.set(store.root, new Set());
  const jobs = active.get(store.root);
  jobs.add(entry);
  try {
    return await entry.done;
  } finally {
    entry.settled = true;
    if (!entry.cleanupFailed) jobs.delete(entry);
    if (!jobs.size) active.delete(store.root);
  }
}
async function withVoiceErasure(store, erase) {
  // Invalidate reports whose validation worker has already released its reader.
  // The final writer handoff must also see an erasure that is still draining.
  require("./calibrationValidationMarker").invalidate(store.root);
  const previous = erasures.get(store.root);
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  erasures.set(store.root, barrier);
  try {
    await previous;
    const jobs = [...(active.get(store.root) || [])];
    for (const { job } of jobs) {
      job.cancelled = true;
      job.abortController?.abort();
    }
    // Cleanup failures must prevent an erasure acknowledgement.
    await Promise.all(
      jobs.map(async (entry) => {
        if (entry.settled && entry.cleanupFailed) {
          await entry.cleanup();
          const tracked = active.get(store.root);
          tracked?.delete(entry);
          if (!tracked?.size) active.delete(store.root);
        } else await entry.done;
      })
    );
    return await require("./voiceEnrollmentAnalysis").withVoiceErasure(store, erase);
  } finally {
    if (erasures.get(store.root) === barrier) erasures.delete(store.root);
    release();
  }
}
module.exports = { run, recover, withVoiceErasure };
