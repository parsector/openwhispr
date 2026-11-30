// No app/database/store constructors here: they migrate, repair and enforce
// retention. This worker only reads a consistent online SQLite snapshot.
const { parentPort, workerData: data, threadId } = require("node:worker_threads");
const crypto = require("node:crypto");
const { MeetingAudioStore, defaultCodec } = require("../helpers/meetingAudioStore");
const { runJobLocal, reportStillCurrentLocal } = require("../helpers/speakerInAppCalibration");
const { createSession } = require("../helpers/calibrationAudioSession");
const { refusal } = require("../helpers/calibrationNativeReader");

const job = {
  state: "running",
  cancelled: false,
  abortController: new AbortController(),
  progress: { totalRows: 0, processedRows: 0, reembeddedRows: 0, bytesRead: 0, elapsedMs: 0 },
};
const started = Date.now();
let pendingEmbedding;
let pendingKey;
let pendingModel;
parentPort.on("message", (message) => {
  if (message.type === "cancel") {
    if (data.flag) Atomics.store(new Int32Array(data.flag), 0, 1);
    job.cancelled = true;
    job.abortController.abort();
    pendingEmbedding?.reject(new Error("Calibration cancelled"));
    clearTimeout(pendingKey?.timer);
    pendingKey?.reject(new Error("Calibration cancelled"));
    pendingKey = null;
    clearTimeout(pendingModel?.timer);
    pendingModel?.reject(refusal("calibration_cancelled"));
    pendingModel = null;
  } else if (message.type === "key") {
    const pending = pendingKey;
    pendingKey = null;
    clearTimeout(pending?.timer);
    const key = message.key && Buffer.from(message.key);
    message.key?.fill(0);
    if (pending) pending.resolve(key);
    else key?.fill(0);
  } else if (["modelBound", "modelVerified"].includes(message.type) && pendingModel) {
    const pending = pendingModel;
    pendingModel = null;
    clearTimeout(pending.timer);
    pending.resolve(message.binding);
  } else if (message.type === "embedding" && pendingEmbedding) {
    const pending = pendingEmbedding;
    pendingEmbedding = null;
    clearTimeout(pending.timer);
    message.error ? pending.reject(new Error(message.error)) : pending.resolve(message.vector);
  }
});
const publish = () => {
  job.progress.elapsedMs = Date.now() - started;
  parentPort.postMessage({ type: "progress", progress: job.progress });
};
job.onProgress = publish;
const timer = setInterval(publish, 100);

async function encryption() {
  let key = data.key && Buffer.from(data.key);
  data.key?.fill(0);
  data.key = null;
  // An untouched library may not have unlocked audio in the main process yet.
  // Read the existing credential in this worker; never create/replace a key.
  if (!key) {
    try {
      const { Entry } = require("@napi-rs/keyring");
      const stored = new Entry("OpenWhispr", "secrets-master-key").getPassword();
      if (stored) key = Buffer.from(stored, "base64");
    } catch {
      /* A locked credential store remains an explicit refusal. */
    }
  }
  if (key && key.length !== 32) {
    key.fill(0);
    key = null;
  }
  if (!key) {
    key = await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          pendingKey = null;
          reject(
            data.deadlineNs
              ? refusal("calibration_preparation_timeout")
              : new Error("Calibration key recovery timed out; restart calibration")
          );
        },
        data.deadlineNs
          ? Math.max(1, Number(data.deadlineNs - process.hrtime.bigint()) / 1e6)
          : 60000
      );
      pendingKey = { resolve, reject, timer };
      parentPort.postMessage({ type: "key" });
    });
  }
  const requireKey = () => {
    if (key?.length !== 32)
      throw Object.assign(new Error("Audio encryption key unavailable"), {
        code: "audio_key_unavailable",
      });
  };
  return {
    encryptBytes(bytes) {
      requireKey();
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
      return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
    },
    decryptBytes(bytes) {
      requireKey();
      let plaintext, tail;
      try {
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(-16));
        plaintext = decipher.update(bytes.subarray(12, -16));
        tail = decipher.final();
        // GCM emits the bytes from update. Transfer that owned allocation to
        // preparation/session instead of leaving an unwiped concat input.
        if (!tail.length) {
          const result = plaintext;
          plaintext = null;
          return result;
        }
        return Buffer.concat([plaintext, tail]);
      } catch (cause) {
        throw Object.assign(new Error("Audio authentication failed", { cause }), {
          code: "audio_corrupt",
          decryptedBytes: plaintext?.length || 0,
        });
      } finally {
        plaintext?.fill(0);
        tail?.fill(0);
      }
    },
    clear() {
      key?.fill(0);
    },
  };
}

async function main() {
  let cipher,
    session,
    terminal,
    modelBytesRead = 0,
    modelInferenceLoadBytesRead = 0,
    modelBytesAccounted = false,
    preparationStarted = false;
  const check = () => {
    if (job.cancelled || Atomics.load(new Int32Array(data.flag), 0) === 1)
      throw refusal("calibration_cancelled");
    if (process.hrtime.bigint() >= data.deadlineNs)
      throw refusal("calibration_preparation_timeout");
  };
  try {
    job.progress.phase = "preparing";
    publish();
    check();
    cipher = await encryption();
    check();
    // Identify the model before pinning the read mark.
    const identity = require("../helpers/calibrationModelIdentity");
    const expectedModel = data.modelPath
      ? await identity.identify(data.modelPath, (bytes) => {
          modelBytesRead += bytes;
          check();
        })
      : null;
    const modelFingerprint = expectedModel?.fingerprint ?? null;
    const binding = expectedModel
      ? await new Promise((resolve, reject) => {
          const timer = setTimeout(
            () => reject(refusal("calibration_preparation_timeout")),
            Math.max(1, Number(data.deadlineNs - process.hrtime.bigint()) / 1e6)
          );
          pendingModel = { resolve, reject, timer };
          parentPort.postMessage({ type: "bindModel", expected: expectedModel });
        })
      : null;
    modelInferenceLoadBytesRead = binding?.modelLoadBytesRead || 0;
    check();
    const store = Object.assign(Object.create(MeetingAudioStore.prototype), {
      root: data.root,
      now: () => data.now,
      encryption: cipher,
      codec: data.codecModule ? require(data.codecModule) : defaultCodec,
    });
    preparationStarted = true;
    const prepared = await require("../helpers/calibrationPreparation").prepareCalibrationInputs(
      {
        databasePath: data.databasePath,
        activeAccountId: data.activeAccountId,
        scope: data.scope,
        budget: data.budget,
        validateReport: data.validateReport,
        store,
      },
      {
        flag: data.flag,
        deadlineNs: data.deadlineNs,
        onRows(totalRows) {
          job.progress.totalRows = totalRows;
          publish();
        },
        onProgress(preparation) {
          job.progress.preparation = preparation;
          publish();
        },
        onClosed(preparation) {
          job.progress.preparation = preparation;
          parentPort.postMessage({ type: "readerClosed", preparation });
        },
      }
    );
    check();
    prepared.preparation.materializationMs = prepared.preparation.preparationMs;
    prepared.preparation.preparationMs = Number(process.hrtime.bigint() - data.launchedNs) / 1e6;
    prepared.preparation.modelIdentificationBytesRead = modelBytesRead;
    prepared.preparation.modelInferenceLoadBytesRead = modelInferenceLoadBytesRead;
    prepared.preparation.filesystemBytesRead +=
      modelBytesRead + prepared.preparation.modelInferenceLoadBytesRead;
    modelBytesAccounted = true;
    parentPort.postMessage({ type: "prepared", preparation: prepared.preparation });
    prepared.signal = job.abortController.signal;
    job.progress.phase = "measuring";
    publish();
    session = createSession(prepared.store, data.directory);
    session.metrics.executionThreadId = threadId;
    const model = {
      isAvailable: () => Boolean(data.modelPath),
      getModelPath: () => data.modelPath,
      fingerprint: modelFingerprint,
      extractEmbeddingFromSamples(samples) {
        if (job.cancelled || Atomics.load(new Int32Array(data.flag), 0) === 1)
          return Promise.reject(refusal("calibration_cancelled"));
        prepared.preparation.timeToFirstEmbeddingMs ??=
          Number(process.hrtime.bigint() - data.launchedNs) / 1e6;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pendingEmbedding = null;
            reject(Error("Calibration embedding timed out"));
          }, 35000);
          pendingEmbedding = { resolve, reject, timer };
          parentPort.postMessage(
            { type: "embedding", samples, modelGeneration: binding?.brokerToken },
            [samples.buffer]
          );
        });
      },
    };
    if (data.validateReport) {
      const validationCurrent = await reportStillCurrentLocal(
        data.validateReport,
        prepared.database,
        session,
        model,
        prepared
      );
      terminal = {
        type: "complete",
        validationCurrent,
        progress: job.progress,
        metrics: session.metrics,
      };
    } else {
      await runJobLocal(job, prepared.database, session, data.scope, data.budget, model, prepared);
      terminal = {
        type: "complete",
        progress: job.progress,
        metrics: session.metrics,
      };
    }
    if (binding) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(refusal("calibration_model_changed")), 35000);
        pendingModel = { resolve, reject, timer };
        parentPort.postMessage({ type: "verifyModel", modelGeneration: binding.brokerToken });
      });
    }
    if (expectedModel) {
      const finalModel = await identity.identify(data.modelPath, (bytes) => {
        job.progress.preparation.filesystemBytesRead += bytes;
        job.progress.preparation.modelRecheckBytesRead =
          (job.progress.preparation.modelRecheckBytesRead || 0) + bytes;
      });
      if (
        finalModel.fingerprint !== expectedModel.fingerprint ||
        finalModel.identity !== expectedModel.identity
      )
        throw refusal("calibration_model_changed");
    }
    await prepared.verifyFilesystem();
    terminal.filesystemEvidence = prepared.filesystemEvidence;
    if (!data.validateReport) terminal.reportJson = JSON.stringify(job.report);
    job.progress.phase = "finishing";
    if (job.cancelled || Atomics.load(new Int32Array(data.flag), 0) === 1)
      terminal = { type: "cancelled", progress: job.progress };
  } catch (error) {
    job.progress.preparation = error.preparation ||
      job.progress.preparation || { databaseCopyBytes: 0 };
    if (!modelBytesAccounted) {
      job.progress.preparation.modelIdentificationBytesRead = modelBytesRead;
      job.progress.preparation.modelInferenceLoadBytesRead = modelInferenceLoadBytesRead;
      job.progress.preparation.filesystemBytesRead =
        (job.progress.preparation.filesystemBytesRead || 0) +
        modelBytesRead +
        modelInferenceLoadBytesRead;
    }
    if (job.progress.phase === "preparing") {
      job.progress.preparation.materializationMs = job.progress.preparation.preparationMs ?? null;
      job.progress.preparation.preparationMs =
        Number(process.hrtime.bigint() - data.launchedNs) / 1e6;
    }
    terminal = {
      type: error.code === "calibration_cancelled" ? "cancelled" : "failed",
      error: {
        code: error.code,
        sqliteCode: error.sqliteCode,
        phase: error.phase || job.progress.phase,
        retryable: Boolean(error.retryable),
        message: error.message,
        preparation: error.preparation || job.progress.preparation,
      },
      progress: job.progress,
    };
  } finally {
    clearInterval(timer);
    clearTimeout(pendingEmbedding?.timer);
    clearTimeout(pendingKey?.timer);
    clearTimeout(pendingModel?.timer);
    session?.close();
    cipher?.clear();
    data.key?.fill(0);
    if (!preparationStarted)
      parentPort.postMessage({ type: "readerClosed", preparation: { connectionOpened: false } });
    parentPort.postMessage(terminal || { type: "cancelled", progress: job.progress });
    parentPort.close();
  }
}
main();
