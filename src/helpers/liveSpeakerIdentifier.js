const fs = require("fs");
const rosterPolicy = require("./speakerRosterPolicy");
const speakerScope = require("./noteSpeakerScope");
const debugLogger = require("./debugLogger");
const speakerEmbeddings = require("./speakerEmbeddings");
const { MAX_EMBEDDING_SECONDS } = speakerEmbeddings;
const { downsample24kTo16k, pcm16ToFloat32 } = require("../utils/audioUtils");
const { MAX_SPEAKER_COUNT } = require("../constants/speakerDetection.json");
const { normalizeSpeakerIndexBase } = require("./speakerIndexBase");
const speakerThresholds = require("./speakerDecisionThresholds");

function clampMaxSpeakers(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return MAX_SPEAKER_COUNT;
  return Math.max(1, Math.min(MAX_SPEAKER_COUNT, Math.floor(n)));
}

// onnxruntime-node ships no darwin/x64 prebuilt binding since 1.24, so the
// require throws on Intel Macs (#1500). A missing binding must degrade live
// speaker identification, never fail the meeting start that triggers it.
let ortLoadFailed = false;

function loadOnnxRuntime() {
  if (ortLoadFailed) return null;
  try {
    return require("onnxruntime-node");
  } catch (error) {
    ortLoadFailed = true;
    debugLogger.warn(
      "onnxruntime-node binding failed to load — live speaker identification disabled",
      { error: error.message, platform: process.platform, arch: process.arch }
    );
    return null;
  }
}

const SAMPLE_RATE = 16000;
const VAD_WINDOW_SIZE = 512;
const LIVE_IDENTIFICATION_INTERVAL_SECONDS = 1.0;
const LIVE_IDENTIFICATION_INTERVAL_SAMPLES = Math.round(
  SAMPLE_RATE * LIVE_IDENTIFICATION_INTERVAL_SECONDS
);
const MAX_EMBEDDING_SAMPLES = SAMPLE_RATE * MAX_EMBEDDING_SECONDS;
const SPEECH_CHUNKS_MAX_SAMPLES = MAX_EMBEDDING_SAMPLES * 4;
// Local VAD and reclustering guards remain uncalibrated guesses.
const SPEECH_THRESHOLD = 0.15;
const SILENCE_THRESHOLD = 0.08;
const SILENCE_WINDOWS_TO_END = 24;
// Anchor defaults below are still guesses until an owner report is applied.
const matchFloor = () => speakerThresholds.effectivePolicy().similarityFloor;
const matchMargin = () => speakerThresholds.effectivePolicy().runnerUpMargin;
const anchorFloor = () =>
  speakerThresholds.current().statuses?.similarityFloor === "calibrated" ? matchFloor() : 0.6;
const anchorMargin = () =>
  speakerThresholds.current().statuses?.runnerUpMargin === "calibrated" ? matchMargin() : 0.08;
const anchorMinSamples = () =>
  SAMPLE_RATE *
  (speakerThresholds.current().statuses?.minimumVoicedSeconds === "calibrated"
    ? speakerThresholds.effectivePolicy().minimumVoicedSeconds
    : 3);
const ANCHOR_MIN_CONSISTENCY = 0.8;
const RECLUSTER_SIMILARITY = 0.93;
const RECLUSTER_MARGIN = 0.08;
const CANDIDATE_MIN_SEGMENTS = 3;
const CANDIDATE_MIN_SECONDS = 8;
const CANDIDATE_SOLO_SECONDS = 12;
const MAX_CANDIDATES = 8;
const AUTO_MATCH_THRESHOLD = 0.45;
const DEFAULT_CANDIDATE_RULE = Object.freeze({
  minSegments: CANDIDATE_MIN_SEGMENTS,
  minSeconds: CANDIDATE_MIN_SECONDS,
  soloSeconds: CANDIDATE_SOLO_SECONDS,
  matchThreshold: AUTO_MATCH_THRESHOLD,
});
const LIVE_WINDOW_PADDING_SECONDS = 0.75;
// The 24 kHz -> 16 kHz resampler restarts on every buffer and only divides
// evenly on whole groups of 3 input samples (6 bytes). Capture buffers come in
// arbitrary sizes (PipeWire quantum, coalesced pipe reads, renderer loopback
// frames, recovery silence), so a partial group is carried into the next
// buffer; dropping it pulls the identifier clock behind real time.
const RESAMPLE_GROUP_BYTES = 6;
const DEFAULT_VAD_STATE_SHAPE = [2, 1, 64];
// The VAD graph is tiny (~64 ops per 512-sample window at ~31 Hz); ORT's
// default thread pool spins one worker per core for no throughput gain.
const VAD_SESSION_OPTIONS = {
  intraOpNumThreads: 1,
  interOpNumThreads: 1,
  executionMode: "sequential",
};
const STREAM_STATE_FIELDS = [
  "pcmRemainder",
  "audioRemainder",
  "vadStates",
  "speechChunks",
  "speechVoicedSamples",
  "speechActive",
  "silenceWindows",
  "sampleCursor",
  "segmentStartSample",
  "segmentEndSample",
  "currentSegmentSpeakerId",
  "currentSegmentSpeakerName",
  "lastLiveIdentificationSample",
  "lastLiveIdentificationVoicedSamples",
  "segmentHasVoiceBoundary",
];

function appendFloat32(existing, next) {
  if (!existing.length) return next;
  if (!next.length) return existing;

  const merged = new Float32Array(existing.length + next.length);
  merged.set(existing, 0);
  merged.set(next, existing.length);
  return merged;
}

function totalSampleCount(chunks) {
  let total = 0;
  for (const chunk of chunks) total += chunk.length;
  return total;
}

function concatFloat32Arrays(chunks) {
  if (chunks.length === 0) return new Float32Array(0);
  if (chunks.length === 1) return chunks[0];

  const merged = new Float32Array(totalSampleCount(chunks));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }

  return merged;
}

function trimChunksToMaxSamples(chunks, maxSamples) {
  let total = totalSampleCount(chunks);
  while (total > maxSamples && chunks.length > 0) {
    total -= chunks[0].length;
    chunks.shift();
  }
}

function selectBestEmbeddingWindow(samples) {
  if (samples.length <= MAX_EMBEDDING_SAMPLES) return samples;

  const stride = SAMPLE_RATE;
  let bestStart = 0;
  let bestEnergy = -Infinity;

  for (let start = 0; start + MAX_EMBEDDING_SAMPLES <= samples.length; start += stride) {
    let energy = 0;
    for (let i = start; i < start + MAX_EMBEDDING_SAMPLES; i++) {
      energy += Math.abs(samples[i]);
    }
    if (energy > bestEnergy) {
      bestEnergy = energy;
      bestStart = start;
    }
  }

  return samples.subarray(bestStart, bestStart + MAX_EMBEDDING_SAMPLES);
}

function cloneFloat32Array(value) {
  return new Float32Array(value);
}

function addToRunningMean(mean, count, embedding) {
  const next = new Float32Array(embedding.length);
  for (let i = 0; i < embedding.length; i += 1) {
    next[i] = (mean[i] * count + embedding[i]) / (count + 1);
  }
  return next;
}

function normalizeVadShape(shape) {
  if (!Array.isArray(shape) || shape.length === 0) {
    return DEFAULT_VAD_STATE_SHAPE;
  }

  return shape.map((dim) => (typeof dim === "number" && dim > 0 ? dim : 1));
}

function getBufferFloat32View(buffer) {
  return new Float32Array(buffer.buffer, buffer.byteOffset, buffer.byteLength / 4);
}

class LiveSpeakerIdentifier {
  constructor() {
    this.session = null;
    this.running = false;
    this.queue = Promise.resolve();
    this.onSpeakerIdentified = null;
    this.getSpeakerProfiles = null;
    this.getSpeakerScope = null;
    this.transientDecisions = new Map();
    this.humanClusters = new Set();
    this.pcmRemainder = Buffer.alloc(0);
    this.audioRemainder = new Float32Array(0);
    this.vadStateInputs = [];
    this.vadStateOutputs = [];
    this.vadStates = new Map();
    this.speechChunks = [];
    this.speechVoicedSamples = 0;
    this.speechActive = false;
    this.silenceWindows = 0;
    this.sampleCursor = 0;
    this.segmentStartSample = 0;
    this.segmentEndSample = 0;
    this.transientDecisions = new Map();
    this.humanClusters = new Set();
    this.transientEmbeddings = new Map();
    this.transientCounts = new Map();
    this.transientDisplayNames = new Map();
    this.transientProfileIds = new Map();
    // Acoustic identity guards clustering even when note scope hides its name.
    // These identities never supply a display name or portable assignment.
    this.transientAcousticIdentities = new Map();
    this.transientNoteIds = new Map();
    this.transientMergeOrigins = new Map();
    this.transientCohorts = new Map();
    this.transientVoicedSamples = new Map();
    this.transientObservations = new Map();
    this.transientMinimumSimilarity = new Map();
    this.anchors = new Map();
    this.acousticAnchors = new Map();
    this.clusterEligibility = new Map();
    this.dismissedReconsiderations = new Set();
    this.onEvidenceChanged = null;
    this.activeRunId = null;
    this._candidates = [];
    this.nextLiveIndex = 0;
    this.currentSegmentSpeakerId = null;
    this.currentSegmentSpeakerName = null;
    this.lastLiveIdentificationSample = 0;
    this.lastLiveIdentificationVoicedSamples = 0;
    this.segmentHasVoiceBoundary = false;
    this._diarizationManager = null;
    this.maxSpeakers = MAX_SPEAKER_COUNT;
    this.gated = false;
    this.candidateRule = DEFAULT_CANDIDATE_RULE;
    this._candidates = [];
    this.enabled = true;
    this.stopping = false;

    this.enabledFromSample = 0;
    this.activeCohort = "system";
    this.streamStates = new Map();
    this._saveStreamState();
  }

  setDiarizationManager(manager) {
    this._diarizationManager = manager;
  }

  isAvailable() {
    return (
      this._diarizationManager?.isVadModelDownloaded() &&
      speakerEmbeddings.isAvailable() &&
      loadOnnxRuntime() !== null
    );
  }

  getTransientState() {
    this._revalidateNames();
    const state = {};

    for (const [speakerId, embedding] of this.transientEmbeddings.entries()) {
      state[speakerId] = {
        embedding: Array.from(embedding),
        displayName: this.transientDisplayNames.get(speakerId) || null,
        profileId: this.transientProfileIds.get(speakerId) ?? null,
        noteId: this.transientNoteIds.get(speakerId) ?? null,
        cohort: this.transientCohorts.get(speakerId) || "system",
        speakerDecision: this.transientDecisions.get(speakerId),
        humanAssigned: this.humanClusters.has(speakerId),
      };
    }

    return state;
  }

  getSpeakerEmbedding(speakerId) {
    const embedding = this.transientEmbeddings.get(speakerId);
    return embedding ? cloneFloat32Array(embedding) : null;
  }

  getAnchorState(speakerId) {
    return this.anchors.get(speakerId)?.state || null;
  }

  getEligibilityState(speakerId) {
    return this.clusterEligibility.get(speakerId) || null;
  }

  setEligibilityState(speakerId, state) {
    this.clusterEligibility.set(speakerId, state);
  }

  dismissReconsideration(speakerId) {
    this.dismissedReconsiderations.add(speakerId);
    this.clusterEligibility.set(speakerId, "owner-rejected");
  }

  matchEligibleCluster(speakerId, rowEmbedding = null, context = {}) {
    if (!context.evaluateRow && this.clusterEligibility.get(speakerId) !== "eligible-unmatched")
      return null;
    const centroid = rowEmbedding || this.transientEmbeddings.get(speakerId);
    if (!centroid) return null;
    let profiles = [];
    const rejected = (reason, best = null, runnerUp = 0) => ({
      reason,
      speakerDecision: speakerScope.decision(context.scope || this._scope(), {
        runId: this.activeRunId,
        path: "live_reconsideration",
        profile: best?.profile,
        profiles,
        scores: best ? { best: best.similarity, runnerUp } : null,
        effectiveThresholds: { similarityFloor: matchFloor(), runnerUpMargin: matchMargin() },
        rejectionReason: reason,
      }),
    });
    try {
      profiles = context.profiles || this.getSpeakerProfiles?.() || [];
    } catch {
      return rejected("profile_unavailable");
    }
    const ranked = profiles
      .filter((profile) => profile.voice_usable === 1 && profile.embedding)
      .map((profile) => ({
        profile,
        similarity: speakerEmbeddings.cosineSimilarity(
          centroid,
          profile.embedding instanceof Float32Array
            ? profile.embedding
            : Array.isArray(profile.embedding)
              ? Float32Array.from(profile.embedding)
              : getBufferFloat32View(profile.embedding)
        ),
      }))
      .sort((a, b) => b.similarity - a.similarity);
    const best = ranked[0];
    if (!best || best.similarity < matchFloor()) return rejected("no_match", best);
    let runnerUp = ranked[1]?.similarity || 0;
    for (const [id, other] of this.transientEmbeddings)
      if (
        id !== speakerId &&
        (this.transientCohorts.get(id) || "system") ===
          (this.transientCohorts.get(speakerId) || "system")
      )
        runnerUp = Math.max(runnerUp, speakerEmbeddings.cosineSimilarity(centroid, other));
    if (best.similarity - runnerUp < matchMargin()) return rejected("close_match", best, runnerUp);
    const scope = context.scope || this._scope();
    const accepted = rosterPolicy.eligible(scope, best.profile.id);
    const evidence = speakerScope.decision(scope, {
      runId: this.activeRunId,
      path: "live_reconsideration",
      profile: best.profile,
      profiles,
      scores: { best: best.similarity, runnerUp },
      effectiveThresholds: { similarityFloor: matchFloor(), runnerUpMargin: matchMargin() },
      rejectionReason: accepted ? null : "outside_roster",
    });
    return accepted
      ? { profile: best.profile, speakerDecision: evidence }
      : { reason: "outside_roster", speakerDecision: evidence };
  }

  hasActiveAnchor(noteId, runId) {
    this.revalidateAnchors();
    return [...this.anchors.values()].some(
      (anchor) => anchor.noteId === noteId && anchor.runId === runId
    );
  }

  invalidateAnchor(speakerId) {
    if (speakerId) {
      this.acousticAnchors.delete(speakerId);
      this._retireNamingAnchor(speakerId);
    } else {
      this.acousticAnchors.clear();
      this.anchors.clear();
      for (const [id, state] of this.clusterEligibility)
        if (state === "anchored") this.clusterEligibility.delete(id);
    }
  }

  _retireNamingAnchor(speakerId) {
    this.anchors.delete(speakerId);
    if (this.clusterEligibility.get(speakerId) === "anchored")
      this.clusterEligibility.delete(speakerId);
  }

  revalidateAnchors() {
    if (!this.acousticAnchors.size) return [];
    let profiles;
    try {
      profiles = this.getSpeakerProfiles?.() || [];
    } catch {
      profiles = [];
    }
    const removed = [];
    const scope = this._scope();
    for (const [id, anchor] of this.acousticAnchors) {
      const profile = profiles.find(
        (item) => item.id === anchor.profileId && item.voice_usable === 1
      );
      if (!profile?.embedding || !Buffer.from(profile.embedding).equals(anchor.profileBytes)) {
        this.invalidateAnchor(id);
        removed.push(id);
      } else if (
        this.anchors.has(id) &&
        (!rosterPolicy.eligible(scope, anchor.profileId) || anchor.revision !== scope.revision)
      ) {
        this._retireNamingAnchor(id);
        removed.push(id);
      }
    }
    return removed;
  }

  activateAnchor({ speakerId, profileId, rows, runId, noteId }) {
    this.invalidateAnchor(speakerId);
    const refused = (reason) => ({ state: "refused", reason });
    const cohort = this.transientCohorts.get(speakerId);
    if (
      !this.running ||
      !runId ||
      runId !== this.activeRunId ||
      !speakerId ||
      !this.transientEmbeddings.has(speakerId) ||
      !["mic", "system"].includes(cohort)
    )
      return refused("not_current_meeting");
    if (!profileId) return refused("not_graduated");
    if (!rows?.length || rows.some((row) => row.speakerLockSource === "user" && !row.speakerName))
      return refused("explicit_unknown");
    if (
      rows.some(
        (row) =>
          row.source !== cohort ||
          (row.audioSpan &&
            (row.audioSpan.trackId !== cohort ||
              (row.audioSpan.recordingId !== noteId &&
                !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
                  row.audioSpan.recordingId
                ))))
      )
    )
      return refused("not_current_meeting");
    if (rows.some(rosterPolicy.humanProtected)) return refused("locked");
    if (rows.some((row) => row.overlap || row.uncertainty?.reason === "overlapping_speech"))
      return refused("overlapping");
    if (
      rows.some((row) => row.uncertainty?.reason === "possible_mixed_speakers" || row.uncertainty)
    )
      return refused("mixed");
    let profiles;
    try {
      profiles = this.getSpeakerProfiles?.() || [];
    } catch {
      return refused("not_graduated");
    }
    const profile = profiles.find((item) => item.id === profileId && item.voice_usable === 1);
    if (!profile) return refused("not_graduated");
    if (
      (this.transientVoicedSamples.get(speakerId) || 0) < anchorMinSamples() ||
      (this.transientObservations.get(speakerId) || 0) < 2
    )
      return refused("too_short");
    if ((this.transientMinimumSimilarity.get(speakerId) ?? 1) < ANCHOR_MIN_CONSISTENCY)
      return refused("mixed");
    const centroid = this.getSpeakerEmbedding(speakerId);
    const profileVector = getBufferFloat32View(profile.embedding);
    const own = speakerEmbeddings.cosineSimilarity(centroid, profileVector);
    const alternatives = profiles
      .filter((item) => item.id !== profileId)
      .map((item) =>
        speakerEmbeddings.cosineSimilarity(centroid, getBufferFloat32View(item.embedding))
      );
    for (const [id, other] of this.transientEmbeddings)
      if (id !== speakerId && this.transientCohorts.get(id) === cohort)
        alternatives.push(speakerEmbeddings.cosineSimilarity(centroid, other));
    if (own < matchFloor() || own - Math.max(0, ...alternatives) < anchorMargin())
      return refused("ambiguous_match");
    const state = { state: "active", reason: null };
    const anchor = {
      state,
      centroid,
      profileId,
      runId,
      noteId,
      cohort,
      profileBytes: Buffer.from(profile.embedding),
      revision: this._scope().revision,
    };
    this.acousticAnchors.set(speakerId, anchor);
    if (!rosterPolicy.eligible(this._scope(), profileId)) return refused("outside_roster");
    this.anchors.set(speakerId, anchor);
    this.clusterEligibility.set(speakerId, "anchored");
    return state;
  }

  async start(options = {}, extraOptions = {}) {
    const resolvedOptions =
      typeof options === "function" ? { onSpeakerIdentified: options, ...extraOptions } : options;
    const {
      onSpeakerIdentified = null,
      getSpeakerProfiles = null,
      getSpeakerScope = null,
      onEvidenceChanged = null,
      maxSpeakers = MAX_SPEAKER_COUNT,
      enabled = true,
      speakerIndexBase = 0,
      gated = false,
      candidateRule = null,
    } = resolvedOptions;

    this.onSpeakerIdentified =
      typeof onSpeakerIdentified === "function" ? onSpeakerIdentified : null;
    this.getSpeakerProfiles = typeof getSpeakerProfiles === "function" ? getSpeakerProfiles : null;
    this.getSpeakerScope = typeof getSpeakerScope === "function" ? getSpeakerScope : null;
    this.onEvidenceChanged = typeof onEvidenceChanged === "function" ? onEvidenceChanged : null;
    this.maxSpeakers = clampMaxSpeakers(maxSpeakers);
    this.gated = gated === true;
    this.candidateRule = { ...DEFAULT_CANDIDATE_RULE, ...candidateRule };
    this.enabled = enabled !== false;
    this._resetMeetingState();
    // A resumed note already holds earlier sessions' ids; see speakerIndexBase.js.
    this.nextLiveIndex = normalizeSpeakerIndexBase(speakerIndexBase);

    if (!this.isAvailable()) {
      debugLogger.warn("Live speaker identifier unavailable", {
        vadModelPath: this._diarizationManager?.getVadModelPath(),
        embeddingModelAvailable: speakerEmbeddings.isAvailable(),
      });
      return false;
    }

    await this._ensureLoaded();
    this.running = !!this.session;
    return this.running;
  }

  async stop() {
    this.running = false;
    this.stopping = true;
    try {
      await this.queue;
      this._saveStreamState();
      for (const cohort of this.streamStates.keys()) {
        this._selectStream(cohort);
        if (this.speechActive && this.audioRemainder.length > 0) {
          this.speechChunks.push(this.audioRemainder);
          this.audioRemainder = new Float32Array(0);
        }
        if (this.speechActive) await this._finalizeSpeechSegment();
      }

      const transientState = this.getTransientState();
      this._resetMeetingState();
      this.onSpeakerIdentified = null;
      this.getSpeakerProfiles = null;
      this.getSpeakerScope = null;
      this.transientDecisions = new Map();
      this.humanClusters = new Set();
      this.onEvidenceChanged = null;
      return transientState;
    } finally {
      this.stopping = false;
    }
  }

  recluster() {
    return new Promise((resolve) => {
      this.queue = this.queue
        .then(() => resolve(this._performRecluster()))
        .catch(() => resolve([]));
    });
  }

  _performRecluster() {
    const speakers = this._eligibleSpeakers();
    if (speakers.length < 2) return [];

    this._revalidateNames();
    const merges = [];
    const removed = new Set();

    for (let i = 0; i < speakers.length; i += 1) {
      if (removed.has(speakers[i][0])) continue;
      for (let j = i + 1; j < speakers.length; j += 1) {
        if (removed.has(speakers[j][0])) continue;
        if (this.transientCohorts.get(speakers[i][0]) !== this.transientCohorts.get(speakers[j][0]))
          continue;

        const similarity = speakerEmbeddings.cosineSimilarity(speakers[i][1], speakers[j][1]);
        if (similarity < RECLUSTER_SIMILARITY) continue;
        const bestAlternative = (index, otherIndex) =>
          speakers.reduce(
            (best, [id, embedding], k) =>
              k === index ||
              k === otherIndex ||
              removed.has(id) ||
              this.transientCohorts.get(id) !== this.transientCohorts.get(speakers[index][0])
                ? best
                : Math.max(best, speakerEmbeddings.cosineSimilarity(speakers[index][1], embedding)),
            0
          );
        if (
          similarity - bestAlternative(i, j) < RECLUSTER_MARGIN ||
          similarity - bestAlternative(j, i) < RECLUSTER_MARGIN
        )
          continue;

        // Confirmed-distinct identities (different profiles, or different
        // user-set names) must never merge on embedding similarity alone.
        const identityI = this.transientAcousticIdentities.get(speakers[i][0]);
        const identityJ = this.transientAcousticIdentities.get(speakers[j][0]);
        const profileI = identityI?.profileId ?? this.transientProfileIds.get(speakers[i][0]);
        const profileJ = identityJ?.profileId ?? this.transientProfileIds.get(speakers[j][0]);
        if (profileI != null && profileJ != null && profileI !== profileJ) continue;
        const nameI = identityI?.displayName || this.transientDisplayNames.get(speakers[i][0]);
        const nameJ = identityJ?.displayName || this.transientDisplayNames.get(speakers[j][0]);
        if (nameI && nameJ && nameI !== nameJ) continue;

        const countI = this.transientCounts.get(speakers[i][0]) || 1;
        const countJ = this.transientCounts.get(speakers[j][0]) || 1;
        const hasNameI = !!nameI;
        const hasNameJ = !!nameJ;
        const keepFirst =
          hasNameI && !hasNameJ ? true : hasNameJ && !hasNameI ? false : countI >= countJ;
        const [keepId, removeId] = keepFirst
          ? [speakers[i][0], speakers[j][0]]
          : [speakers[j][0], speakers[i][0]];
        const hadHumanAssignment =
          this.humanClusters.has(keepId) || this.humanClusters.has(removeId);
        const keepCount = this.transientCounts.get(keepId) || 1;
        const removeCount = this.transientCounts.get(removeId) || 1;
        const keepEmb = this.transientEmbeddings.get(keepId);
        const removeEmb = this.transientEmbeddings.get(removeId);
        const totalCount = keepCount + removeCount;

        const merged = new Float32Array(keepEmb.length);
        for (let k = 0; k < keepEmb.length; k += 1) {
          merged[k] = (keepEmb[k] * keepCount + removeEmb[k] * removeCount) / totalCount;
        }

        this.transientEmbeddings.set(keepId, merged);
        this.transientCounts.set(keepId, totalCount);
        this.onEvidenceChanged?.(keepId);
        this.transientEmbeddings.delete(removeId);
        this.transientCounts.delete(removeId);
        if (
          !this.transientAcousticIdentities.has(keepId) &&
          this.transientAcousticIdentities.has(removeId)
        )
          this.transientAcousticIdentities.set(
            keepId,
            this.transientAcousticIdentities.get(removeId)
          );
        this.transientAcousticIdentities.delete(removeId);
        this.transientCohorts.delete(removeId);
        this.transientVoicedSamples.delete(removeId);
        this.transientObservations.delete(removeId);
        this.transientMinimumSimilarity.delete(removeId);
        this.clusterEligibility.delete(removeId);
        if (this.dismissedReconsiderations.has(removeId))
          this.dismissedReconsiderations.add(keepId);
        this.dismissedReconsiderations.delete(removeId);
        this.invalidateAnchor(keepId);
        this.invalidateAnchor(removeId);

        if (!this.transientDisplayNames.get(keepId) && this.transientDisplayNames.get(removeId)) {
          this.transientDisplayNames.set(keepId, this.transientDisplayNames.get(removeId));
          if (this.transientDecisions.has(removeId))
            this.transientDecisions.set(keepId, this.transientDecisions.get(removeId));
        }
        this.transientDisplayNames.delete(removeId);

        if (!this.transientProfileIds.get(keepId) && this.transientProfileIds.get(removeId)) {
          this.transientProfileIds.set(keepId, this.transientProfileIds.get(removeId));
        }
        this.transientProfileIds.delete(removeId);

        if (!this.transientNoteIds.get(keepId) && this.transientNoteIds.get(removeId)) {
          this.transientNoteIds.set(keepId, this.transientNoteIds.get(removeId));
        }
        this.transientNoteIds.delete(removeId);
        this.transientMergeOrigins.delete(removeId);

        // The centroid still merges on the same acoustic evidence. A human
        // correction belongs to its existing rows; the enlarged cluster must
        // obtain an independent automatic decision before naming other audio.
        if (hadHumanAssignment) {
          this.humanClusters.delete(keepId);
          this.transientDisplayNames.delete(keepId);
          this.transientProfileIds.delete(keepId);
          this.transientNoteIds.delete(keepId);
          this.transientDecisions.delete(keepId);
          if (this.currentSegmentSpeakerId === keepId || this.currentSegmentSpeakerId === removeId)
            this.currentSegmentSpeakerName = null;
        }
        this.humanClusters.delete(removeId);
        this.transientDecisions.delete(removeId);

        if (this.currentSegmentSpeakerId === removeId) {
          this.currentSegmentSpeakerId = keepId;
        }

        removed.add(removeId);
        const scope = this._scope();
        const profileId = this.transientProfileIds.get(keepId);
        const evidence = this.transientDecisions.get(keepId);
        let displayName = this.transientDisplayNames.get(keepId) || null;
        if (
          displayName &&
          (!evidence ||
            evidence.acceptedProfileId !== profileId ||
            evidence.revision !== scope.revision ||
            !rosterPolicy.recordedNameAllowed({ speakerDecision: evidence }))
        )
          displayName = null;
        merges.push({
          keep: keepId,
          remove: removeId,
          displayName,
          speakerDecision: evidence,
          similarity,
        });

        debugLogger.info("Speaker recluster merge", {
          keep: keepId,
          remove: removeId,
          similarity: similarity.toFixed(3),
          keepCount,
          removeCount,
        });
      }
    }

    return merges;
  }

  feedAudio(pcmBuffer, cohort = "system") {
    if (!this.running || !pcmBuffer?.length) {
      return Promise.resolve();
    }

    this.queue = this.queue
      .then(async () => {
        this._selectStream(cohort);
        await this._processAudio(pcmBuffer);
        this._saveStreamState();
      })
      .catch((error) => {
        debugLogger.warn("Live speaker identification failed", { error: error.message });
      });

    return this.queue;
  }

  setMaxSpeakers(n) {
    this.maxSpeakers = clampMaxSpeakers(n);
    if (
      this.currentSegmentSpeakerId &&
      !this._eligibleSpeakers().some(([id]) => id === this.currentSegmentSpeakerId)
    ) {
      this.currentSegmentSpeakerId = null;
      this.currentSegmentForced = false;
    }
  }

  // Retain older rows' identities for naming, post-call reconciliation and a
  // later increase. Only the first N surviving voices may own new speech.
  _eligibleSpeakers() {
    return Array.from(this.transientEmbeddings.entries());
  }

  setSpeakerLimit({ maxSpeakers, gated }) {
    if (this.stopping) return;
    this.setMaxSpeakers(maxSpeakers);
    this.gated = gated === true;
    if (!this.gated) this._candidates = [];
  }

  getConfirmedSpeakerCount() {
    return this.transientEmbeddings.size;
  }

  setEnabled(enabled) {
    // A debounced UI toggle can arrive after stop has begun draining the queue.
    if (this.stopping) return;
    const apply = () => {
      const next = enabled !== false;
      if (next === this.enabled) return;
      this.enabled = next;
      this.sampleCursor += this.audioRemainder.length;
      this.audioRemainder = new Float32Array(0);
      this.enabledFromSample = this.sampleCursor;
      this.segmentStartSample = this.sampleCursor;
      this.segmentEndSample = this.sampleCursor;
      this.speechActive = false;
      this.speechChunks = [];
      this.currentSegmentSpeakerId = null;
      this.currentSegmentForced = false;
      this._resetVadRuntimeState();
      if (!next) {
        // Padding on the last enabled turn must not take the first disabled line.
        for (const candidate of this._candidates) {
          for (const window of candidate.windows) {
            window.endTime = Math.min(window.endTime, this.sampleCursor / SAMPLE_RATE);
          }
        }
      }
    };
    // Capture and toggles share a queue. An embedding that finishes late still
    // belongs to the setting in effect when its audio arrived.
    if (this.running) this.queue = this.queue.then(apply);
    else apply();
  }

  mapSpeaker(liveId, profileId, displayName, noteId, automaticDecision = null) {
    if (!liveId || !this.transientEmbeddings.has(liveId)) {
      // Labeling a speaker in a past note routes here with no live session, so
      // only an active session losing a mapping is worth flagging.
      if (this.running) {
        debugLogger.warn("Live speaker mapping dropped: unknown speaker id", {
          liveId,
          hasDisplayName: !!displayName,
          knownSpeakers: [...this.transientEmbeddings.keys()],
        });
      }
      return false;
    }

    this.transientAcousticIdentities.set(liveId, { profileId, displayName });
    if (automaticDecision) {
      this.humanClusters.delete(liveId);
      this.transientDecisions.set(liveId, automaticDecision);
    } else this.humanClusters.add(liveId);

    if (profileId != null) {
      this.transientProfileIds.set(liveId, profileId);
    } else {
      this.transientProfileIds.delete(liveId);
    }

    if (displayName) {
      this.transientDisplayNames.set(liveId, displayName);
    }

    if (noteId != null) {
      this.transientNoteIds.set(liveId, noteId);
    }

    return true;
  }

  unmapSpeaker(liveId, noteId) {
    if (noteId != null && this.transientNoteIds.get(liveId) !== noteId) return false;
    this.humanClusters.delete(liveId);
    this.transientDecisions.delete(liveId);
    this.transientDisplayNames.delete(liveId);
    this.transientProfileIds.delete(liveId);
    this.transientAcousticIdentities.delete(liveId);
    this.transientNoteIds.delete(liveId);
    this.invalidateAnchor(liveId);
    if (this.currentSegmentSpeakerId === liveId) this.currentSegmentSpeakerName = null;
    return true;
  }

  reconcilePeopleMutation({ type, profileId, survivorId, displayName }) {
    if (["clear_voice", "reset", "delete", "merge", "undo_merge"].includes(type))
      this.invalidateAnchor();
    if (type === "clear_voice") {
      this.transientEmbeddings.clear();
      this.transientCounts.clear();
      this.transientCohorts.clear();
      this.transientVoicedSamples.clear();
      this.transientObservations.clear();
      this.transientMinimumSimilarity.clear();
      this.transientDisplayNames.clear();
      this.transientProfileIds.clear();
      this.transientAcousticIdentities.clear();
      this.transientDecisions.clear();
      this.humanClusters.clear();
      this.transientNoteIds.clear();
      this.transientMergeOrigins.clear();
      this.clusterEligibility.clear();
      this.dismissedReconsiderations.clear();
      this.currentSegmentSpeakerId = null;
      this.currentSegmentSpeakerName = null;
      return;
    }
    const clusterProfileIds = new Map([
      ...[...this.transientAcousticIdentities].map(([id, identity]) => [id, identity.profileId]),
      ...this.transientProfileIds,
    ]);
    if (type === "undo_merge") {
      for (const [speakerId, id] of clusterProfileIds) {
        const origins = this.transientMergeOrigins.get(speakerId);
        if (id !== survivorId || origins?.at(-1)?.profileId !== profileId) continue;
        const previous = origins.pop();
        if (!origins.length) this.transientMergeOrigins.delete(speakerId);
        this.transientProfileIds.set(speakerId, profileId);
        this.transientAcousticIdentities.set(speakerId, {
          profileId,
          displayName: previous.displayName || displayName,
        });
        this.transientDisplayNames.set(speakerId, previous.displayName || displayName);
        if (this.currentSegmentSpeakerId === speakerId)
          this.currentSegmentSpeakerName = previous.displayName || displayName;
      }
      return;
    }
    for (const [speakerId, id] of clusterProfileIds) {
      if (id !== profileId) continue;
      if (type === "delete" || type === "reset") {
        this.transientEmbeddings.delete(speakerId);
        this.transientCounts.delete(speakerId);
        this.transientCohorts.delete(speakerId);
        this.transientVoicedSamples.delete(speakerId);
        this.transientObservations.delete(speakerId);
        this.transientMinimumSimilarity.delete(speakerId);
        this.transientDisplayNames.delete(speakerId);
        this.transientProfileIds.delete(speakerId);
        this.transientAcousticIdentities.delete(speakerId);
        this.transientDecisions.delete(speakerId);
        this.humanClusters.delete(speakerId);
        this.transientNoteIds.delete(speakerId);
        this.transientMergeOrigins.delete(speakerId);
        this.clusterEligibility.delete(speakerId);
        this.dismissedReconsiderations.delete(speakerId);
        if (this.currentSegmentSpeakerId === speakerId) {
          this.currentSegmentSpeakerId = null;
          this.currentSegmentSpeakerName = null;
        }
      } else {
        if (type === "merge") {
          const origins = this.transientMergeOrigins.get(speakerId) || [];
          origins.push({ profileId, displayName: this.transientDisplayNames.get(speakerId) });
          this.transientMergeOrigins.set(speakerId, origins);
          this.transientProfileIds.set(speakerId, survivorId);
        }
        this.transientDisplayNames.set(speakerId, displayName);
        this.transientAcousticIdentities.set(speakerId, {
          profileId: type === "merge" ? survivorId : profileId,
          displayName,
        });
        if (this.currentSegmentSpeakerId === speakerId)
          this.currentSegmentSpeakerName = displayName;
      }
    }
  }

  async _ensureLoaded() {
    if (this.session) return;

    const vadModelPath = this._diarizationManager?.getVadModelPath();
    if (!fs.existsSync(vadModelPath)) {
      return;
    }

    const ort = loadOnnxRuntime();
    if (!ort) return;

    this.session = await ort.InferenceSession.create(vadModelPath, VAD_SESSION_OPTIONS);
    this.vadStateInputs = (this.session.inputNames || []).filter((name) => /state|h|c/i.test(name));
    this.vadStateOutputs = (this.session.outputNames || []).filter((name) =>
      /state|h|c/i.test(name)
    );
    this._resetVadRuntimeState();
  }

  _resetMeetingState() {
    this.enabledFromSample = 0;
    this.queue = Promise.resolve();
    this.pcmRemainder = Buffer.alloc(0);
    this.audioRemainder = new Float32Array(0);
    this.speechChunks = [];
    this.speechVoicedSamples = 0;
    this.speechActive = false;
    this.silenceWindows = 0;
    this.sampleCursor = 0;
    this.segmentStartSample = 0;
    this.segmentEndSample = 0;
    this.transientDecisions = new Map();
    this.humanClusters = new Set();
    this.transientEmbeddings = new Map();
    this.transientCounts = new Map();
    this.transientDisplayNames = new Map();
    this.transientProfileIds = new Map();
    this.transientAcousticIdentities = new Map();
    this.transientNoteIds = new Map();
    this.transientMergeOrigins = new Map();
    this.transientCohorts = new Map();
    this.transientVoicedSamples = new Map();
    this.transientObservations = new Map();
    this.transientMinimumSimilarity = new Map();
    this.anchors = new Map();
    this.acousticAnchors = new Map();
    this.clusterEligibility = new Map();
    this.dismissedReconsiderations = new Set();
    this._candidates = [];
    this.nextLiveIndex = 0;
    this.currentSegmentSpeakerId = null;
    this.currentSegmentSpeakerName = null;
    this.lastLiveIdentificationSample = 0;
    this.lastLiveIdentificationVoicedSamples = 0;
    this.segmentHasVoiceBoundary = false;
    this._resetVadRuntimeState();
    this.activeCohort = "system";
    this.streamStates = new Map();
    this._saveStreamState();
  }

  _saveStreamState() {
    if (!this.streamStates) return;
    this.streamStates.set(
      this.activeCohort,
      Object.fromEntries(STREAM_STATE_FIELDS.map((field) => [field, this[field]]))
    );
  }

  _selectStream(cohort) {
    if (cohort === this.activeCohort) return;
    this._saveStreamState();
    let state = this.streamStates.get(cohort);
    if (!state) {
      state = {
        pcmRemainder: Buffer.alloc(0),
        audioRemainder: new Float32Array(0),
        vadStates: new Map(),
        speechChunks: [],
        speechVoicedSamples: 0,
        speechActive: false,
        silenceWindows: 0,
        sampleCursor: 0,
        segmentStartSample: 0,
        segmentEndSample: 0,
        currentSegmentSpeakerId: null,
        currentSegmentSpeakerName: null,
        lastLiveIdentificationSample: 0,
        lastLiveIdentificationVoicedSamples: 0,
        segmentHasVoiceBoundary: false,
      };
      for (const [name, value] of this.vadStates)
        state.vadStates.set(name, new Float32Array(value.length));
    }
    for (const field of STREAM_STATE_FIELDS) this[field] = state[field];
    this.activeCohort = cohort;
  }

  _resetVadRuntimeState() {
    this.vadStates = new Map();

    if (!this.session) {
      return;
    }

    for (const name of this.vadStateInputs) {
      const metadata = this.session.inputMetadata?.[name];
      const shape = normalizeVadShape(metadata?.dimensions || metadata?.shape);
      const size = shape.reduce((total, dim) => total * dim, 1);
      this.vadStates.set(name, new Float32Array(size));
    }
  }

  async _processAudio(pcmBuffer) {
    await this._ensureLoaded();
    if (!this.session) return;

    // Carry the bytes past the last whole resample group into the next buffer.
    // The concat copies into a new buffer, so the Int16 view never inherits the
    // caller's byteOffset.
    const incoming = Buffer.isBuffer(pcmBuffer) ? pcmBuffer : Buffer.from(pcmBuffer);
    const pending = Buffer.concat([this.pcmRemainder, incoming]);
    const usableBytes = pending.length - (pending.length % RESAMPLE_GROUP_BYTES);
    this.pcmRemainder = Buffer.from(pending.subarray(usableBytes));
    if (!usableBytes) return;

    const downsampled = downsample24kTo16k(pending.subarray(0, usableBytes));
    if (!downsampled.length) return;

    this.audioRemainder = appendFloat32(this.audioRemainder, pcm16ToFloat32(downsampled));

    while (this.audioRemainder.length >= VAD_WINDOW_SIZE) {
      const window = this.audioRemainder.subarray(0, VAD_WINDOW_SIZE);
      this.audioRemainder = this.audioRemainder.slice(VAD_WINDOW_SIZE);

      const windowStartSample = this.sampleCursor;
      this.sampleCursor += window.length;

      await this._processWindow(window, windowStartSample, this.sampleCursor);
    }
  }

  async _processWindow(window, windowStartSample, windowEndSample) {
    if (!this.enabled) return;
    const probability = await this._getVadProbability(window);

    if (this.speechActive) {
      this.speechChunks.push(cloneFloat32Array(window));
      trimChunksToMaxSamples(this.speechChunks, SPEECH_CHUNKS_MAX_SAMPLES);
      this.segmentEndSample = windowEndSample;

      if (probability >= SILENCE_THRESHOLD) {
        this.speechVoicedSamples += window.length;
        this.silenceWindows = 0;
        await this._identifyActiveSpeechSegment();
        return;
      }

      this.silenceWindows += 1;
      if (this.silenceWindows >= SILENCE_WINDOWS_TO_END) {
        await this._finalizeSpeechSegment();
      }
      return;
    }

    if (probability < SPEECH_THRESHOLD) {
      return;
    }

    this.speechActive = true;
    this.segmentStartSample = windowStartSample;
    this.segmentEndSample = windowEndSample;
    this.speechChunks = [cloneFloat32Array(window)];
    this.speechVoicedSamples = window.length;
    this.silenceWindows = 0;
    this.currentSegmentSpeakerId = null;
    this.currentSegmentSpeakerName = null;
    this.lastLiveIdentificationSample = 0;
    this.lastLiveIdentificationVoicedSamples = 0;
    this.segmentHasVoiceBoundary = false;
  }

  async _getVadProbability(window) {
    if (!this.session) return 0;

    const ort = loadOnnxRuntime();
    if (!ort) return 0;
    return require("./voiceVadRuntime").probability(
      this.session,
      ort,
      this.vadStates,
      window,
      false
    );
  }

  _splitChangedVoice(resolved) {
    if (
      !this.currentSegmentSpeakerId ||
      this.currentSegmentSpeakerId === resolved.speakerId ||
      this.lastLiveIdentificationSample <= this.segmentStartSample
    )
      return;
    // We know the previous voice through its last observation. The next
    // observation starts a new segment; never let its label cover that prefix.
    const samples = concatFloat32Arrays(this.speechChunks);
    const retainedStart = this.segmentEndSample - samples.length;
    const offset = Math.max(0, this.lastLiveIdentificationSample - retainedStart);
    this.speechChunks = [samples.slice(offset)];
    this.speechVoicedSamples = Math.max(
      0,
      this.speechVoicedSamples - (this.lastLiveIdentificationVoicedSamples || 0)
    );
    this.segmentStartSample = this.lastLiveIdentificationSample;
    this.segmentHasVoiceBoundary = true;
  }

  async _identifyActiveSpeechSegment(force = false) {
    // Runs on every speech window (~31x/sec), so the cheap gates must come
    // first — concatenating up to 32s of float32 per window is ~64 MB/s of
    // wasted main-thread memcpy during continuous speech.
    if (
      this.speechVoicedSamples <
      SAMPLE_RATE * speakerThresholds.effectivePolicy().minimumVoicedSeconds
    ) {
      return;
    }

    if (
      !force &&
      this.lastLiveIdentificationSample > 0 &&
      this.segmentEndSample - this.lastLiveIdentificationSample <
        LIVE_IDENTIFICATION_INTERVAL_SAMPLES
    ) {
      return;
    }

    const allSamples = concatFloat32Arrays(this.speechChunks);
    const currentSamples =
      allSamples.length > MAX_EMBEDDING_SAMPLES
        ? allSamples.subarray(allSamples.length - MAX_EMBEDDING_SAMPLES)
        : allSamples;

    const embedding = await speakerEmbeddings.extractEmbeddingFromSamples(currentSamples);
    if (!embedding || !this.enabled) {
      return;
    }

    let resolved = this._resolveSpeakerForEmbedding(embedding, {
      updateCentroid: false,
      cohort: this.activeCohort,
    });
    if (!resolved?.speakerId) {
      this.lastLiveIdentificationSample = this.segmentEndSample;
      return;
    }

    const previousStart = this.segmentStartSample;
    this._splitChangedVoice(resolved);
    if (this.segmentStartSample !== previousStart) {
      if (
        this.speechVoicedSamples <
        SAMPLE_RATE * speakerThresholds.effectivePolicy().minimumVoicedSeconds
      )
        return;
      const retainedSamples = concatFloat32Arrays(this.speechChunks);
      const retainedEmbedding = await speakerEmbeddings.extractEmbeddingFromSamples(
        retainedSamples.length > MAX_EMBEDDING_SAMPLES
          ? retainedSamples.subarray(retainedSamples.length - MAX_EMBEDDING_SAMPLES)
          : retainedSamples
      );
      resolved =
        retainedEmbedding &&
        this._resolveSpeakerForEmbedding(retainedEmbedding, {
          updateCentroid: false,
          cohort: this.activeCohort,
        });
      if (!resolved?.speakerId) return;
    }
    this.currentSegmentSpeakerId = resolved.speakerId;
    this.currentSegmentSpeakerName = resolved.displayName || null;
    this.lastLiveIdentificationSample = this.segmentEndSample;
    this.lastLiveIdentificationVoicedSamples = this.speechVoicedSamples;

    if (!this.enabled) return;

    this.onSpeakerIdentified?.({
      cohort: this.activeCohort,
      speakerId: resolved.speakerId,
      ...(this.gated && !resolved.forced && { tentative: true }),
      displayName: resolved.displayName || null,
      uncertainty: resolved.uncertainty,
      speakerDecision: resolved.speakerDecision,
      startTime: Math.max(
        this.enabledFromSample / SAMPLE_RATE,
        this.segmentStartSample / SAMPLE_RATE -
          (this.segmentHasVoiceBoundary ? 0 : LIVE_WINDOW_PADDING_SECONDS)
      ),
      endTime: this.segmentEndSample / SAMPLE_RATE + LIVE_WINDOW_PADDING_SECONDS,
      ...this._segmentSpeechRange(),
    });
  }

  // The window an identification covers is padded on both sides, so it reaches
  // into the neighbouring speakers' audio. The speech range is the part that is
  // this segment's own.
  _segmentSpeechRange() {
    return {
      speechStartTime: this.segmentStartSample / SAMPLE_RATE,
      speechEndTime: this.segmentEndSample / SAMPLE_RATE,
    };
  }

  async _finalizeSpeechSegment() {
    const samples = concatFloat32Arrays(this.speechChunks);
    const voicedSamples = this.speechVoicedSamples;
    this.speechActive = false;
    this.silenceWindows = 0;

    if (voicedSamples < SAMPLE_RATE * speakerThresholds.effectivePolicy().minimumVoicedSeconds) {
      this.speechChunks = [];
      this.speechVoicedSamples = 0;
      return;
    }

    const embedding = await speakerEmbeddings.extractEmbeddingFromSamples(
      selectBestEmbeddingWindow(samples)
    );
    if (!embedding) {
      this.speechChunks = [];
      this.speechVoicedSamples = 0;
      return;
    }

    if (this.gated) {
      const window = {
        startTime: Math.max(
          this.enabledFromSample / SAMPLE_RATE,
          this.segmentStartSample / SAMPLE_RATE - LIVE_WINDOW_PADDING_SECONDS
        ),
        endTime: this.segmentEndSample / SAMPLE_RATE + LIVE_WINDOW_PADDING_SECONDS,
        ...this._segmentSpeechRange(),
      };
      const resolved = this._resolveSpeakerForEmbedding(embedding, {
        updateCentroid: true,
        voicedSamples: this.speechVoicedSamples,
        cohort: this.activeCohort,
        segment: {
          seconds: (this.segmentEndSample - this.segmentStartSample) / SAMPLE_RATE,
          ...window,
        },
      });
      this.speechChunks = [];
      this.speechVoicedSamples = 0;
      this.currentSegmentSpeakerId = null;
      this.currentSegmentSpeakerName = null;
      if (resolved?.speakerId && this.enabled) {
        const identity = {
          cohort: this.activeCohort,
          speakerId: resolved.speakerId,
          displayName: resolved.displayName || null,
          speakerDecision: resolved.speakerDecision,
        };
        for (const previous of resolved.backfill || [])
          this.onSpeakerIdentified?.({ ...identity, ...previous, retroactive: true });
        this.onSpeakerIdentified?.({
          ...identity,
          ...window,
          ...(resolved.rejudged && { rejudged: true }),
        });
      }
      return;
    }

    const candidate = this._resolveSpeakerForEmbedding(embedding, {
      updateCentroid: false,
      cohort: this.activeCohort,
    });
    if (!candidate?.speakerId) {
      this.speechChunks = [];
      this.speechVoicedSamples = 0;
      return;
    }
    const previousStart = this.segmentStartSample;
    this._splitChangedVoice(candidate);
    if (
      this.speechVoicedSamples <
      SAMPLE_RATE * speakerThresholds.effectivePolicy().minimumVoicedSeconds
    ) {
      this.speechChunks = [];
      this.speechVoicedSamples = 0;
      return;
    }
    const finalEmbedding =
      this.segmentStartSample !== previousStart
        ? await speakerEmbeddings.extractEmbeddingFromSamples(
            selectBestEmbeddingWindow(concatFloat32Arrays(this.speechChunks))
          )
        : embedding;
    const resolved =
      finalEmbedding &&
      this._resolveSpeakerForEmbedding(finalEmbedding, {
        updateCentroid: true,
        voicedSamples: this.speechVoicedSamples,
        cohort: this.activeCohort,
      });
    this.speechChunks = [];
    this.speechVoicedSamples = 0;
    if (!resolved?.speakerId) {
      return;
    }

    const speakerId = resolved.speakerId;
    const displayName = resolved.uncertainty ? null : resolved.displayName || null;

    if (this.enabled) {
      this.onSpeakerIdentified?.({
        cohort: this.activeCohort,
        speakerId,
        displayName,
        uncertainty: resolved.uncertainty,
        speakerDecision: resolved.speakerDecision,
        startTime: Math.max(
          this.enabledFromSample / SAMPLE_RATE,
          this.segmentStartSample / SAMPLE_RATE -
            (this.segmentHasVoiceBoundary ? 0 : LIVE_WINDOW_PADDING_SECONDS)
        ),
        endTime: this.segmentEndSample / SAMPLE_RATE + LIVE_WINDOW_PADDING_SECONDS,
      });
    }

    this.currentSegmentSpeakerId = null;
    this.currentSegmentSpeakerName = null;
    this.lastLiveIdentificationSample = 0;
    this.lastLiveIdentificationVoicedSamples = 0;
    this.segmentHasVoiceBoundary = false;
  }

  _findTransientMatch(embedding, cohort = "system") {
    let bestSpeakerId = null;
    let bestSimilarity = 0;
    let secondBestSimilarity = 0;

    for (const [speakerId, centroid] of this.transientEmbeddings.entries()) {
      if ((this.transientCohorts.get(speakerId) || "system") !== cohort) continue;
      const similarity = speakerEmbeddings.cosineSimilarity(embedding, centroid);
      if (similarity > bestSimilarity) {
        secondBestSimilarity = bestSimilarity;
        bestSimilarity = similarity;
        bestSpeakerId = speakerId;
      } else if (similarity > secondBestSimilarity) {
        secondBestSimilarity = similarity;
      }
    }

    const named = bestSpeakerId && this.transientAcousticIdentities.has(bestSpeakerId);
    return bestSimilarity >=
      (this.gated && !named ? this._inMeetingMatchThreshold() : matchFloor()) &&
      bestSimilarity - secondBestSimilarity >= matchMargin()
      ? bestSpeakerId
      : null;
  }

  _inMeetingMatchThreshold() {
    return this.gated ? this.candidateRule.matchThreshold : matchFloor();
  }

  _findStoredProfileMatch(embedding) {
    let profiles = [];

    try {
      profiles = this.getSpeakerProfiles?.() || [];
    } catch (error) {
      debugLogger.debug("Live speaker profile lookup failed", { error: error.message });
      return null;
    }

    let bestProfile = null;
    let bestSimilarity = 0;
    let secondBestSimilarity = 0;

    for (const profile of profiles) {
      if (!profile?.embedding) continue;

      const profileEmbedding =
        profile.embedding instanceof Float32Array
          ? profile.embedding
          : Array.isArray(profile.embedding)
            ? new Float32Array(profile.embedding)
            : getBufferFloat32View(profile.embedding);

      if (!profileEmbedding.length) continue;

      const similarity = speakerEmbeddings.cosineSimilarity(embedding, profileEmbedding);
      if (similarity > bestSimilarity) {
        secondBestSimilarity = bestSimilarity;
        bestSimilarity = similarity;
        bestProfile = profile;
      } else if (similarity > secondBestSimilarity) {
        secondBestSimilarity = similarity;
      }
    }

    const acousticAccepted =
      bestSimilarity >= matchFloor() && bestSimilarity - secondBestSimilarity >= matchMargin();
    const scope = this._scope();
    const accepted =
      acousticAccepted &&
      rosterPolicy.eligible(scope, bestProfile?.id) &&
      bestProfile?.voice_usable === 1;
    this.lastProfileDecision = speakerScope.decision(scope, {
      runId: this.activeRunId,
      path: "live",
      profile: bestProfile,
      profiles,
      scores: { best: bestSimilarity, runnerUp: secondBestSimilarity },
      effectiveThresholds: { similarityFloor: matchFloor(), runnerUpMargin: matchMargin() },
      rejectionReason: accepted
        ? null
        : !acousticAccepted
          ? "acoustic_rejected"
          : !rosterPolicy.eligible(scope, bestProfile?.id)
            ? "outside_roster"
            : "voice_not_approved",
    });
    // Scope vetoes the name after clustering; it cannot change which acoustic
    // profile reuses an existing cluster or protects two distinct identities.
    return acousticAccepted ? bestProfile : null;
  }

  _scope() {
    try {
      return this.getSpeakerScope?.() || rosterPolicy.resolveSpeakerRoster(null, null);
    } catch {
      return rosterPolicy.resolveSpeakerRoster(null, null);
    }
  }

  _revalidateNames() {
    const scope = this._scope();
    for (const [id] of this.transientDisplayNames) {
      if (this.humanClusters.has(id)) continue;
      const evidence = this.transientDecisions.get(id);
      if (
        !rosterPolicy.eligible(scope, this.transientProfileIds.get(id)) ||
        (evidence && evidence.revision !== scope.revision)
      ) {
        this.transientDisplayNames.delete(id);
        this.transientProfileIds.delete(id);
        this._retireNamingAnchor(id);
        if (this.currentSegmentSpeakerId === id) this.currentSegmentSpeakerName = null;
        this.transientDecisions.set(
          id,
          speakerScope.decision(scope, {
            runId: this.activeRunId,
            path: "live_carry_forward",
            rejectionReason: "roster_changed",
          })
        );
      }
    }
  }

  _resolveSpeakerForEmbedding(embedding, options = {}) {
    this._revalidateNames();
    this.lastProfileDecision = null;
    const result = this._resolveSpeakerForEmbeddingUnchecked(embedding, options);
    if (!result?.speakerId) return result;
    result.forced = false;
    if (options.segment) {
      result.backfill = [...(result.backfill || []), ...this._takeCandidateWindows(embedding)];
      result.rejudged = Boolean(
        this.currentSegmentSpeakerId && result.speakerId !== this.currentSegmentSpeakerId
      );
    }
    if (this.humanClusters.has(result.speakerId)) return result;
    const scope = this._scope();
    let evidence = this.lastProfileDecision || this.transientDecisions.get(result.speakerId);
    if (!evidence)
      evidence = speakerScope.decision(scope, {
        runId: this.activeRunId,
        path: "live_carry_forward",
        rejectionReason: "no_match",
      });
    this.transientDecisions.set(result.speakerId, evidence);
    if (scope.noteId != null) this.transientNoteIds.set(result.speakerId, scope.noteId);
    if (
      !rosterPolicy.eligible(scope, this.transientProfileIds.get(result.speakerId)) ||
      evidence.acceptedProfileId !== this.transientProfileIds.get(result.speakerId) ||
      evidence.revision !== scope.revision ||
      evidence.rejectionReason
    ) {
      result.displayName = null;
      this.transientDisplayNames.delete(result.speakerId);
      this.transientProfileIds.delete(result.speakerId);
    }
    result.speakerDecision = evidence;
    return result;
  }

  _resolveSpeakerForEmbeddingUnchecked(embedding, options = {}) {
    const { updateCentroid = false, voicedSamples = 0, cohort = "system" } = options;
    this.revalidateAnchors();
    const comparable = [...this.acousticAnchors].filter(
      ([, anchor]) => anchor.runId === this.activeRunId && anchor.cohort === cohort
    );
    if (comparable.length) {
      const ranked = comparable
        .map(([id, anchor]) => ({
          id,
          anchor,
          similarity: speakerEmbeddings.cosineSimilarity(embedding, anchor.centroid),
        }))
        .sort((a, b) => b.similarity - a.similarity);
      const best = ranked[0];
      let runnerUp = Math.max(0, ranked[1]?.similarity || 0);
      for (const [id, other] of this.transientEmbeddings)
        if (
          id !== best.id &&
          !this.acousticAnchors.has(id) &&
          (this.transientCohorts.get(id) || "system") === cohort
        )
          runnerUp = Math.max(runnerUp, speakerEmbeddings.cosineSimilarity(embedding, other));
      let profiles = [];
      try {
        profiles = this.getSpeakerProfiles?.() || [];
      } catch {
        /* transient comparison still works */
      }
      for (const profile of profiles)
        if (profile.id !== best.anchor.profileId && profile.embedding)
          runnerUp = Math.max(
            runnerUp,
            speakerEmbeddings.cosineSimilarity(embedding, getBufferFloat32View(profile.embedding))
          );
      if (best.similarity >= anchorFloor() && best.similarity - runnerUp >= anchorMargin()) {
        const scope = this._scope();
        const profile = profiles.find((item) => item.id === best.anchor.profileId);
        const accepted =
          this.anchors.has(best.id) &&
          best.anchor.revision === scope.revision &&
          rosterPolicy.eligible(scope, profile?.id) &&
          profile?.voice_usable === 1;
        const evidence = speakerScope.decision(scope, {
          runId: this.activeRunId,
          path: "live_anchor",
          profile,
          profiles,
          scores: { best: best.similarity, runnerUp },
          effectiveThresholds: { similarityFloor: anchorFloor(), runnerUpMargin: anchorMargin() },
          rejectionReason: accepted ? null : "anchor_naming_retired",
        });
        this.lastProfileDecision = evidence;
        if (accepted) {
          this.transientProfileIds.set(best.id, profile.id);
          this.transientDisplayNames.set(best.id, profile.display_name);
        }
        return {
          speakerId: best.id,
          displayName: accepted ? profile.display_name : null,
          speakerDecision: evidence,
        };
      }
      // A confirmed label does not make disagreeing audio belong to it.
      const transient = this.currentSegmentSpeakerId || this._findTransientMatch(embedding, cohort);
      const profile = this._findStoredProfileMatch(embedding);
      if (
        best.similarity >= 0.5 ||
        (transient && this.acousticAnchors.has(transient)) ||
        (profile && ranked.some((item) => item.anchor.profileId === profile.id))
      ) {
        const speakerId = this._assignCluster(embedding, voicedSamples, cohort);
        return { speakerId, displayName: null, uncertainty: { reason: "close_match" } };
      }
    }

    // Every embedding must compete with the current profiles, including
    // uninterrupted speech and a previously named transient cluster.
    const matchedProfile = this._findStoredProfileMatch(embedding);
    let speakerId = this._findTransientMatch(embedding, cohort);
    if (
      speakerId &&
      !this.humanClusters.has(speakerId) &&
      this.transientProfileIds.has(speakerId) &&
      this.transientProfileIds.get(speakerId) !== matchedProfile?.id
    )
      speakerId = null;

    if (
      matchedProfile &&
      speakerId &&
      !this.humanClusters.has(speakerId) &&
      this.transientAcousticIdentities.get(speakerId)?.profileId !== matchedProfile.id
    )
      speakerId = null;

    if (speakerId) {
      if (
        updateCentroid &&
        speakerEmbeddings.cosineSimilarity(embedding, this.transientEmbeddings.get(speakerId)) >=
          matchFloor()
      )
        this._updateCentroid(speakerId, embedding, voicedSamples);
      return { speakerId, displayName: this.transientDisplayNames.get(speakerId) || null };
    }

    if (matchedProfile) {
      speakerId = this._findTransientSpeakerForProfile(matchedProfile.id, cohort);
      if (!speakerId) {
        speakerId = this._assignCluster(embedding, voicedSamples, cohort);
      } else if (updateCentroid) {
        this._updateCentroid(speakerId, embedding, voicedSamples);
      }

      this.transientProfileIds.set(speakerId, matchedProfile.id);
      this.transientAcousticIdentities.set(speakerId, {
        profileId: matchedProfile.id,
        displayName: matchedProfile.display_name,
      });
      this.transientDisplayNames.set(speakerId, matchedProfile.display_name);
      return {
        speakerId,
        displayName: matchedProfile.display_name,
      };
    }

    if (this.gated && this.transientEmbeddings.size > 0) {
      return options.segment
        ? this._holdAsCandidate(embedding, options.segment)
        : { speakerId: null, displayName: null, forced: false, backfill: [] };
    }
    speakerId = this._assignCluster(embedding, voicedSamples, cohort);

    return {
      speakerId,
      displayName: this.transientDisplayNames.get(speakerId) || null,
    };
  }

  _assignCluster(embedding, voicedSamples = 0, cohort = "system") {
    // A count is a request, not evidence that a new voice is an old one.
    return this._assignSpeakerId(embedding, voicedSamples, cohort);
  }

  _findTransientSpeakerForProfile(profileId, cohort = "system") {
    for (const [speakerId, identity] of this.transientAcousticIdentities) {
      if (
        identity.profileId === profileId &&
        (this.transientCohorts.get(speakerId) || "system") === cohort
      ) {
        return speakerId;
      }
    }

    return null;
  }

  // Cluster ids double as the transcript's speaker labels. Ids freed by a
  // recluster merge are never reused: durable state (note speaker mappings,
  // the renderer's name map) may still reference them, and a recycled id would
  // let a new voice inherit the previous person's identity.
  _assignSpeakerId(embedding, voicedSamples = 0, cohort = "system") {
    const speakerId = `speaker_${this.nextLiveIndex}`;
    this.nextLiveIndex += 1;
    this.transientEmbeddings.set(speakerId, cloneFloat32Array(embedding));
    this.transientCohorts.set(speakerId, cohort);
    this.transientCounts.set(speakerId, 1);
    this.transientVoicedSamples.set(speakerId, voicedSamples);
    this.transientObservations.set(speakerId, voicedSamples ? 1 : 0);
    this.transientMinimumSimilarity.set(speakerId, 1);
    this.clusterEligibility.set(speakerId, "insufficient-evidence");
    this.onEvidenceChanged?.(speakerId);
    return speakerId;
  }

  _updateCentroid(speakerId, embedding, voicedSamples = 0) {
    const centroid = this.transientEmbeddings.get(speakerId);
    if (!centroid) {
      return;
    }

    const count = this.transientCounts.get(speakerId) || 1;
    if (voicedSamples) {
      this.transientVoicedSamples.set(
        speakerId,
        (this.transientVoicedSamples.get(speakerId) || 0) + voicedSamples
      );
      this.transientObservations.set(
        speakerId,
        (this.transientObservations.get(speakerId) || 0) + 1
      );
      this.transientMinimumSimilarity.set(
        speakerId,
        Math.min(
          this.transientMinimumSimilarity.get(speakerId) ?? 1,
          speakerEmbeddings.cosineSimilarity(embedding, centroid)
        )
      );
    }
    const nextCentroid = new Float32Array(embedding.length);

    for (let i = 0; i < embedding.length; i += 1) {
      nextCentroid[i] = (centroid[i] * count + embedding[i]) / (count + 1);
    }

    this.transientEmbeddings.set(speakerId, nextCentroid);
    this.transientCounts.set(speakerId, count + 1);
    this.onEvidenceChanged?.(speakerId);
  }
  _takeCandidateWindows(embedding) {
    const candidate = this._findCandidateMatch(embedding);
    if (!candidate) return [];
    this._removeCandidate(candidate);
    this._logGate("folded at the cap", { lines: candidate.windows.length });
    return candidate.windows;
  }

  _takeWindowsOfCandidatesMatching(speakerId) {
    const windows = [];
    for (const candidate of this._candidates) {
      if (this._findTransientMatch(candidate.centroid) !== speakerId) continue;
      this._removeCandidate(candidate);
      this._logGate("absorbed", { speakerId, lines: candidate.windows.length });
      windows.push(...candidate.windows);
    }
    return windows;
  }

  _holdAsCandidate(embedding, segment) {
    let candidate = this._findCandidateMatch(embedding);
    if (candidate) {
      candidate.centroid = addToRunningMean(candidate.centroid, candidate.count, embedding);
      candidate.count += 1;
    } else {
      if (this._candidates.length >= MAX_CANDIDATES) this._dropWeakestCandidate();
      candidate = { centroid: cloneFloat32Array(embedding), count: 1, seconds: 0, windows: [] };
      this._candidates.push(candidate);
    }
    candidate.seconds += segment.seconds;

    const absorbedInto = this._findTransientMatch(candidate.centroid);
    if (absorbedInto) {
      this._updateCentroid(absorbedInto, candidate.centroid);
      this._removeCandidate(candidate);
      this._logGate("absorbed", { speakerId: absorbedInto, lines: candidate.windows.length });
      return {
        speakerId: absorbedInto,
        displayName: this.transientDisplayNames.get(absorbedInto) || null,
        forced: false,
        backfill: candidate.windows,
      };
    }

    if (this._candidateHasEnoughEvidence(candidate, segment.seconds)) {
      // The centroid is the mean of every segment heard, and is weighted as such.
      const speakerId = this._assignSpeakerId(
        candidate.centroid,
        Math.round(candidate.seconds * SAMPLE_RATE),
        this.activeCohort
      );
      this.transientCounts.set(speakerId, candidate.count);
      this.transientObservations.set(speakerId, candidate.count);
      this._removeCandidate(candidate);
      this._logGate("promoted", {
        speakerId,
        segments: candidate.count,
        seconds: candidate.seconds.toFixed(1),
        lines: candidate.windows.length,
      });
      return { speakerId, displayName: null, forced: false, backfill: candidate.windows };
    }

    const { seconds: _seconds, ...window } = segment;
    candidate.windows.push(this.currentSegmentSpeakerId ? { ...window, rejudged: true } : window);
    this._logGate("held", {
      segments: candidate.count,
      seconds: candidate.seconds.toFixed(1),
      nearest: this._nearestTransientSimilarity(embedding),
    });
    return { speakerId: null, displayName: null, forced: false, backfill: [] };
  }

  _findCandidateMatch(embedding) {
    let bestCandidate = null;
    let bestSimilarity = -Infinity;
    for (const candidate of this._candidates) {
      const similarity = speakerEmbeddings.cosineSimilarity(embedding, candidate.centroid);
      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestCandidate = candidate;
      }
    }
    return bestSimilarity >= this.candidateRule.matchThreshold ? bestCandidate : null;
  }

  _candidateHasEnoughEvidence(candidate, segmentSeconds) {
    const { minSegments, minSeconds, soloSeconds } = this.candidateRule;
    return (
      (candidate.count >= minSegments && candidate.seconds >= minSeconds) ||
      segmentSeconds >= soloSeconds
    );
  }

  _dropWeakestCandidate() {
    let weakest = this._candidates[0];
    for (const candidate of this._candidates) {
      if (candidate.seconds < weakest.seconds) weakest = candidate;
    }
    this._removeCandidate(weakest);
    this._logGate("dropped", { segments: weakest.count, lines: weakest.windows.length });
  }

  _logGate(decision, details) {
    debugLogger.debug("Live speaker gate", {
      decision,
      ...details,
      candidates: this._candidates.length,
      speakers: this.transientEmbeddings.size,
    });
  }

  _nearestTransientSimilarity(embedding) {
    const nearest = this._findNearestTransient(embedding);
    if (!nearest) return null;
    const centroid = this.transientEmbeddings.get(nearest);
    return `${nearest} ${speakerEmbeddings.cosineSimilarity(embedding, centroid).toFixed(3)}`;
  }

  _removeCandidate(candidate) {
    this._candidates = this._candidates.filter((other) => other !== candidate);
  }

  _findNearestTransient(embedding) {
    let bestSpeakerId = null;
    let bestSimilarity = -Infinity;
    for (const [speakerId, centroid] of this._eligibleSpeakers()) {
      const similarity = speakerEmbeddings.cosineSimilarity(embedding, centroid);
      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        bestSpeakerId = speakerId;
      }
    }
    return bestSpeakerId;
  }
}

const instance = new LiveSpeakerIdentifier();
module.exports = instance;
module.exports.LiveSpeakerIdentifier = LiveSpeakerIdentifier;
module.exports.CANDIDATE_MIN_SEGMENTS = CANDIDATE_MIN_SEGMENTS;
module.exports.CANDIDATE_MIN_SECONDS = CANDIDATE_MIN_SECONDS;
module.exports.CANDIDATE_SOLO_SECONDS = CANDIDATE_SOLO_SECONDS;
module.exports.MAX_CANDIDATES = MAX_CANDIDATES;
module.exports.AUTO_MATCH_THRESHOLD = AUTO_MATCH_THRESHOLD;
