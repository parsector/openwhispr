const fs = require("fs");
const path = require("path");
const debugLogger = require("./debugLogger");
const { getModelsDirForService } = require("./modelDirUtils");
const { hasCompleteDiarizationModels } = require("./diarizationModelsDir");
const onnxWorkerClient = require("./onnxWorkerClient");
const {
  EMBEDDING_DIM,
  EMBEDDING_MODEL_FILE: MODEL_FILE,
} = require("../constants/speakerDetection.json");

const SAMPLE_RATE = 16000;
const MIN_SEGMENT_SECONDS = 1.5;
const MIN_SEGMENT_SAMPLES = SAMPLE_RATE * MIN_SEGMENT_SECONDS;
const MAX_EMBEDDING_SECONDS = 8;
const MAX_EMBEDDING_SAMPLES = SAMPLE_RATE * MAX_EMBEDDING_SECONDS;
const BYTES_PER_SAMPLE = 2;
// Same as the meeting path's per-speaker centroids.
const CENTROID_SEGMENTS_PER_CLUSTER = 3;
// Enough for the RIFF, fmt and metadata chunks ffmpeg writes before "data".
const WAV_HEADER_READ_BYTES = 64 * 1024;
// Live meetings extract during remote speech, so this normally fires once a meeting and its
// post-meeting diarization are done (a longer silence mid-meeting costs one reload). The
// unload lets the idle ONNX worker exit.
const IDLE_TIMEOUT_MS = 5 * 60 * 1000;

class SpeakerEmbeddings {
  constructor() {
    this.loadPromise = null;
    this.loadedGeneration = null;
    this.loadedModel = null;
    this.operationQueue = Promise.resolve();
    this.idleTimer = null;
  }

  getDevModelsDir() {
    if (typeof __dirname !== "string") return null;
    return path.resolve(__dirname, "..", "..", "resources", "bin", "diarization-models");
  }

  getModelPath() {
    if (process.resourcesPath) {
      const bundledPath = path.join(process.resourcesPath, "bin", "diarization-models", MODEL_FILE);
      if (fs.existsSync(bundledPath)) {
        return bundledPath;
      }
    }

    const devModelsDir = this.getDevModelsDir();
    if (hasCompleteDiarizationModels(devModelsDir, fs)) {
      return path.join(devModelsDir, MODEL_FILE);
    }

    return path.join(getModelsDirForService("diarization"), MODEL_FILE);
  }

  isAvailable() {
    return fs.existsSync(this.getModelPath());
  }

  _ensureLoaded() {
    if (this.loadPromise && this.loadedGeneration === onnxWorkerClient.generation) {
      return this.loadPromise;
    }
    if (!this.isAvailable()) {
      return Promise.reject(
        new Error(`Speaker embedding model not found at ${this.getModelPath()}`)
      );
    }
    const modelPath = this.getModelPath();
    debugLogger.debug("speaker-embeddings loading model", { modelPath });
    this.loadedGeneration = onnxWorkerClient.generation;
    this.loadPromise = onnxWorkerClient
      .request("speaker.load", { modelPath })
      .then((loaded) => {
        this.loadedModel = loaded;
        debugLogger.debug("speaker-embeddings model loaded");
      })
      .catch((err) => {
        this.loadPromise = null;
        throw err;
      });
    return this.loadPromise;
  }

  _enqueue(operation) {
    const result = this.operationQueue.then(operation);
    this.operationQueue = result.catch(() => {});
    return result;
  }

  _clearIdleTimer() {
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  _armIdleTimer() {
    this._clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.unload().catch((err) =>
        debugLogger.warn("speaker-embeddings idle unload failed", { error: err?.message })
      );
    }, IDLE_TIMEOUT_MS);
    this.idleTimer.unref();
  }

  // Calibration binds to the hash of the exact bytes handed to ONNX, plus its
  // process/session generation. A pre-existing unverified cache is reloaded.
  bindCalibrationModel(expected) {
    return this._enqueue(async () => {
      const { assertFile } = require("./calibrationModelIdentity");
      const { refusal } = require("./calibrationNativeReader");
      assertFile(expected);
      let modelLoadBytesRead = 0;
      if (
        !this.loadPromise ||
        this.loadedGeneration !== onnxWorkerClient.generation ||
        this.loadedModel?.fingerprint !== expected.fingerprint
      ) {
        this._clearIdleTimer();
        await onnxWorkerClient.request("speaker.unload", {});
        this.loadPromise = null;
        this.loadedModel = null;
        this.loadedGeneration = onnxWorkerClient.generation;
        let loaded;
        try {
          loaded = await onnxWorkerClient.request("speaker.load", {
            modelPath: expected.modelPath,
            expectedFingerprint: expected.fingerprint,
          });
        } catch (cause) {
          throw refusal("calibration_model_changed", cause);
        }
        if (loaded.fingerprint !== expected.fingerprint || !Number.isInteger(loaded.generation))
          throw refusal("calibration_model_changed");
        this.loadedModel = loaded;
        modelLoadBytesRead = loaded.bytesRead || 0;
        this.loadPromise = Promise.resolve();
      }
      assertFile(expected);
      const verified = await onnxWorkerClient.request("speaker.verify", {});
      if (
        verified.fingerprint !== this.loadedModel.fingerprint ||
        verified.generation !== this.loadedModel.generation
      )
        throw refusal("calibration_model_changed");
      return Object.freeze({
        ...expected,
        processGeneration: this.loadedGeneration,
        sessionGeneration: this.loadedModel.generation,
        modelLoadBytesRead,
      });
    });
  }

  assertCalibrationModel(binding) {
    if (
      this.getModelPath() !== binding.modelPath ||
      this.loadedGeneration !== binding.processGeneration ||
      onnxWorkerClient.generation !== binding.processGeneration ||
      this.loadedModel?.generation !== binding.sessionGeneration ||
      this.loadedModel?.fingerprint !== binding.fingerprint
    )
      throw require("./calibrationNativeReader").refusal("calibration_model_changed");
    require("./calibrationModelIdentity").assertFile(binding);
  }

  validateCalibrationModel(binding) {
    return this._enqueue(async () => {
      this.assertCalibrationModel(binding);
      const loaded = await onnxWorkerClient.request("speaker.verify", {});
      if (
        loaded.generation !== binding.sessionGeneration ||
        loaded.fingerprint !== binding.fingerprint
      )
        throw require("./calibrationNativeReader").refusal("calibration_model_changed");
      this.assertCalibrationModel(binding);
    });
  }

  _extractEmbeddingFromSamples(samples, binding) {
    // A timer armed by an earlier extract must not queue an unload behind this one.
    this._clearIdleTimer();
    return this._enqueue(async () => {
      let samplesBuffer;
      try {
        if (binding) this.assertCalibrationModel(binding);
        else await this._ensureLoaded();

        samplesBuffer = samples.buffer.slice(
          samples.byteOffset,
          samples.byteOffset + samples.byteLength
        );

        // No transfer-list: MessagePortMain can't transfer ArrayBuffers, so the samples are cloned.
        const { embeddingBuffer } = await onnxWorkerClient.request("speaker.extract", {
          samplesBuffer,
          expectedModel: binding && {
            fingerprint: binding.fingerprint,
            generation: binding.sessionGeneration,
          },
        });

        if (binding) this.assertCalibrationModel(binding);

        if (!embeddingBuffer) return null;
        return new Float32Array(embeddingBuffer);
      } finally {
        if (samplesBuffer) new Uint8Array(samplesBuffer).fill(0);
        this._armIdleTimer();
      }
    });
  }

  unload() {
    return this._enqueue(async () => {
      try {
        await onnxWorkerClient.request("speaker.unload", {});
      } finally {
        this.loadPromise = null;
        this.loadedGeneration = null;
        this.loadedModel = null;
        await onnxWorkerClient.releaseIfIdle();
      }
    });
  }

  async extractEmbeddingFromSamples(samples, binding) {
    if (samples.length < MIN_SEGMENT_SAMPLES) return null;
    const capped =
      samples.length > MAX_EMBEDDING_SAMPLES
        ? samples.subarray(samples.length - MAX_EMBEDDING_SAMPLES)
        : samples;
    return this._extractEmbeddingFromSamples(capped, binding);
  }

  async extractEmbedding(wavPath, startSec, endSec) {
    if (endSec - startSec < MIN_SEGMENT_SECONDS) return null;

    const buf = Buffer.isBuffer(wavPath) ? wavPath : fs.readFileSync(wavPath);
    const { byteOffset, numSamples } = this._embeddingWindow(
      this._parseWavHeader(buf),
      startSec,
      endSec
    );
    return this._extractEmbeddingFromSamples(this._decodePcm16(buf, byteOffset, numSamples));
  }

  // Subtracts intervals overlapped by any other speaker so cluster centroids are
  // extracted from clean solo speech whenever possible.
  _subtractOtherSpeakerOverlaps(segment, allSegments) {
    let intervals = [{ start: segment.start, end: segment.end }];
    for (const other of allSegments) {
      if (other.speaker === segment.speaker) continue;
      if (other.end <= segment.start || other.start >= segment.end) continue;
      const next = [];
      for (const cur of intervals) {
        if (other.end <= cur.start || other.start >= cur.end) {
          next.push(cur);
          continue;
        }
        if (other.start > cur.start) next.push({ start: cur.start, end: other.start });
        if (other.end < cur.end) next.push({ start: other.end, end: cur.end });
      }
      intervals = next;
      if (intervals.length === 0) break;
    }
    return intervals.filter((iv) => iv.end - iv.start >= MIN_SEGMENT_SECONDS);
  }

  // One voice per diarized cluster, from its longest segments. Reads only the
  // audio each embedding uses: an upload's WAV runs about 115 MB an hour. A
  // cluster whose extraction fails goes without a voice; the others keep theirs.
  async extractClusterCentroids(wavPath, segments, { signal = null, diagnostics = null } = {}) {
    const soloBySpeaker = new Map();
    const rawBySpeaker = new Map();
    for (const segment of segments) {
      if (!(segment.end > segment.start)) continue;
      if (!rawBySpeaker.has(segment.speaker)) rawBySpeaker.set(segment.speaker, []);
      rawBySpeaker.get(segment.speaker).push(segment);

      const soloSpans = this._subtractOtherSpeakerOverlaps(segment, segments);
      if (soloSpans.length > 0) {
        if (!soloBySpeaker.has(segment.speaker)) soloBySpeaker.set(segment.speaker, []);
        for (const span of soloSpans) {
          soloBySpeaker.get(segment.speaker).push({ ...segment, start: span.start, end: span.end });
        }
      }
    }

    const bySpeaker = new Map();
    for (const [speaker, rawSegments] of rawBySpeaker) {
      const soloSegments = soloBySpeaker.get(speaker);
      bySpeaker.set(speaker, soloSegments?.length ? soloSegments : rawSegments);
    }

    const centroids = new Map();
    const memory = Buffer.isBuffer(wavPath) ? wavPath : null;
    const fd = memory ? null : fs.openSync(wavPath, "r");
    try {
      const read = (position, length) =>
        memory
          ? memory.subarray(position, position + length)
          : this._readBytes(fd, position, length);
      const header = this._parseWavHeader(read(0, WAV_HEADER_READ_BYTES));
      for (const [speaker, speakerSegments] of bySpeaker) {
        if (signal?.aborted) break;
        const eligible = speakerSegments.filter(
          (segment) => segment.end - segment.start >= MIN_SEGMENT_SECONDS
        );
        const longest = eligible
          .sort((a, b) => b.end - b.start - (a.end - a.start))
          .slice(0, CENTROID_SEGMENTS_PER_CLUSTER);
        try {
          const embeddings = [];
          for (const segment of longest) {
            const { byteOffset, numSamples } = this._embeddingWindow(
              header,
              segment.start,
              segment.end
            );
            const pcm = read(byteOffset, numSamples * BYTES_PER_SAMPLE);
            const samples = this._decodePcm16(pcm, 0, numSamples);
            if (
              Math.sqrt(
                samples.reduce((sum, sample) => sum + sample * sample, 0) / samples.length
              ) <= 0.001
            ) {
              if (diagnostics) diagnostics[speaker] = "silent_cluster";
              continue;
            }
            const embedding = await this._extractEmbeddingFromSamples(samples);
            if (embedding) embeddings.push(embedding);
          }
          if (!eligible.length) {
            const pieces = [];
            let total = 0;
            const shortSegments = [...speakerSegments]
              .filter((segment) => segment.end > segment.start)
              .sort((a, b) => a.start - b.start);
            if (
              shortSegments.reduce((sum, segment) => sum + segment.end - segment.start, 0) <
              MIN_SEGMENT_SECONDS
            ) {
              if (diagnostics) diagnostics[speaker] = "no_eligible_segments";
              continue;
            }
            for (const segment of shortSegments) {
              if (!(segment.end > segment.start)) continue;
              const { byteOffset, numSamples } = this._embeddingWindow(
                header,
                segment.start,
                segment.end
              );
              const pcm = this._decodePcm16(
                read(byteOffset, numSamples * BYTES_PER_SAMPLE),
                0,
                numSamples
              );
              pieces.push(pcm);
              total += pcm.length;
              if (total >= MAX_EMBEDDING_SAMPLES) break;
            }
            if (total >= MIN_SEGMENT_SAMPLES) {
              const joined = new Float32Array(Math.min(total, MAX_EMBEDDING_SAMPLES));
              let offset = 0;
              for (const piece of pieces) {
                const take = Math.min(piece.length, joined.length - offset);
                joined.set(piece.subarray(0, take), offset);
                offset += take;
                if (offset === joined.length) break;
              }
              const rms = Math.sqrt(
                joined.reduce((sum, sample) => sum + sample * sample, 0) / joined.length
              );
              if (rms > 0.001) {
                const embedding = await this._extractEmbeddingFromSamples(joined);
                if (embedding) embeddings.push(embedding);
                if (diagnostics)
                  diagnostics[speaker] = embedding
                    ? "concatenated_short_spans"
                    : "embedding_extraction_failed";
              } else if (diagnostics) diagnostics[speaker] = "silent_cluster";
            } else if (diagnostics) diagnostics[speaker] = "no_eligible_segments";
          }
          if (embeddings.length > 0) centroids.set(speaker, this.computeCentroid(embeddings));
          else if (diagnostics && !diagnostics[speaker])
            diagnostics[speaker] = "embedding_extraction_failed";
        } catch (error) {
          if (diagnostics) diagnostics[speaker] = "embedding_extraction_failed";
          debugLogger.warn("speaker-embeddings cluster voice unavailable", {
            speaker,
            error: error.message,
          });
        }
      }
    } finally {
      if (fd != null) fs.closeSync(fd);
    }
    return centroids;
  }

  _readBytes(fd, position, length) {
    const buf = Buffer.alloc(length);
    const bytesRead = fs.readSync(fd, buf, 0, length, position);
    return buf.subarray(0, bytesRead);
  }

  // The last MAX_EMBEDDING_SECONDS of the segment, as a byte offset into the WAV.
  _embeddingWindow({ sampleRate, dataOffset }, startSec, endSec) {
    const cappedSeconds = Math.min(endSec - startSec, MAX_EMBEDDING_SECONDS);
    const startSample = Math.floor((endSec - cappedSeconds) * sampleRate);
    const numSamples = Math.floor(endSec * sampleRate) - startSample;
    return { byteOffset: dataOffset + startSample * BYTES_PER_SAMPLE, numSamples };
  }

  // Samples past the end of buf stay silent.
  _decodePcm16(buf, offset, numSamples) {
    const samples = new Float32Array(numSamples);
    for (let i = 0; i < numSamples; i++) {
      const bytePos = offset + i * BYTES_PER_SAMPLE;
      if (bytePos + 1 >= buf.length) break;
      samples[i] = buf.readInt16LE(bytePos) / 32768;
    }
    return samples;
  }

  _parseWavHeader(buf) {
    let offset = 12;
    let sampleRate = 16000;
    let dataOffset = 44;

    while (offset < buf.length - 8) {
      const chunkId = buf.toString("ascii", offset, offset + 4);
      const chunkSize = buf.readUInt32LE(offset + 4);

      if (chunkId === "fmt ") {
        sampleRate = buf.readUInt32LE(offset + 12);
      } else if (chunkId === "data") {
        dataOffset = offset + 8;
        break;
      }

      offset += 8 + chunkSize + (chunkSize & 1);
    }

    return { sampleRate, dataOffset };
  }

  computeCentroid(embeddings) {
    if (embeddings.length === 0) return new Float32Array(EMBEDDING_DIM);

    const centroid = new Float32Array(EMBEDDING_DIM);
    for (const emb of embeddings) {
      for (let i = 0; i < EMBEDDING_DIM; i++) {
        centroid[i] += emb[i];
      }
    }
    for (let i = 0; i < EMBEDDING_DIM; i++) {
      centroid[i] /= embeddings.length;
    }
    return centroid;
  }

  cosineSimilarity(a, b) {
    // Vectors from different embedding models (e.g. a profile stored before a model
    // change) are not comparable; treat them as unrelated instead of reading past the end.
    if (a.length !== b.length) return 0;
    let dot = 0;
    let normA = 0;
    let normB = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }
    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    return denom === 0 ? 0 : dot / denom;
  }
}

const MIN_EMBEDDING_NORM = 1e-8;

function bufferToFloat32(buf) {
  if (!buf) return null;
  if (buf instanceof Float32Array) {
    return buf.length > 0 ? buf : null;
  }
  if (!ArrayBuffer.isView(buf) || buf.BYTES_PER_ELEMENT !== 1) return null;
  if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null;
  if (buf.byteOffset % 4 === 0) {
    return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  }
  const aligned = new Uint8Array(buf.byteLength);
  aligned.set(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  return new Float32Array(aligned.buffer);
}

function normalizeEmbedding(vec) {
  if (!vec || typeof vec.length !== "number" || vec.length === 0) return null;
  let sumSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const value = vec[i];
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    sumSq += value * value;
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= MIN_EMBEDDING_NORM) return null;
  const unit = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    unit[i] = vec[i] / norm;
  }
  return unit;
}

const instance = new SpeakerEmbeddings();
module.exports = instance;
module.exports.SpeakerEmbeddings = SpeakerEmbeddings;
module.exports.MAX_EMBEDDING_SECONDS = MAX_EMBEDDING_SECONDS;
module.exports.bufferToFloat32 = bufferToFloat32;
module.exports.normalizeEmbedding = normalizeEmbedding;
