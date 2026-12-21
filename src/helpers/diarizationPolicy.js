// Clustering policy for the upload/batch diarization path. Kept free of
// electron imports so the rules stay unit-testable (pattern: cloudChunkPolicy).

// sherpa-onnx's cluster threshold is a cosine distance: higher merges more.
// 0.55 suits short clean audio, but over a long single-mic recording one
// speaker's embeddings drift wider than that and agglomerative clustering
// stops merging early — a 73-minute voice memo produced 46 "speakers". Ramp
// the threshold with duration instead of pretending one constant fits both.
// The top stays below 0.72: from there up, a two-person Spanish call merged
// both speakers into one cluster.
const DEFAULT_CLUSTER_THRESHOLD = 0.55;
const LONG_AUDIO_CLUSTER_THRESHOLD = 0.7;
const THRESHOLD_RAMP_START_SECONDS = 15 * 60;
const THRESHOLD_RAMP_END_SECONDS = 60 * 60;

// A cluster with under a second of total speech is embedding noise, not a
// person — and the character-proportional merge hands every surviving cluster
// at least one sentence, so each blip becomes a phantom [Speaker N].
const MIN_CLUSTER_TOTAL_SECONDS = 1;

// Longer recordings grow phantoms well past that floor: backchannels and turn
// starts whose 1–3 s embeddings land near neither speaker's centroid (a
// 20-minute two-person call produced four, holding 8 % of the speech). A
// phantom is both a sliver of the speech and made of short segments; a real
// minor speaker holds longer turns. Known cost: a real third participant with
// under 10 % of the speech in turns averaging under 3 s looks the same and is
// dropped too. Only their voice tells them apart, which this rule doesn't use.
const PHANTOM_MAX_SHARE = 0.1;
const PHANTOM_MAX_MEAN_SEGMENT_SECONDS = 3;
// Merging two real speakers is the worse failure, so the two largest clusters
// are never treated as phantoms.
const PROTECTED_CLUSTER_COUNT = 2;

// When clustering merges two real speakers, one cluster ends up with nearly
// all the speech beside phantoms of backchannels and turn starts: on every
// collapsed run of #2021's call the top held 94–96 % and each phantom
// averaged 1.7–2 s segments. Someone who asks questions, however short,
// averages longer segments, so an interview or a lecture with audience
// questions keeps its labels. Known cost: a listener who only backchannels
// beside a speaker holding over 93 % looks the same, and that run loses its
// labels. Clusters under the 1 s floor are noise and don't count, so a
// monologue with a stray blip isn't a collapse.
const COLLAPSED_TOP_SHARE = 0.93;
const COLLAPSED_MAX_MEAN_SEGMENT_SECONDS = 2.2;

function clusterThresholdForDuration(durationSeconds) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= THRESHOLD_RAMP_START_SECONDS) {
    return DEFAULT_CLUSTER_THRESHOLD;
  }
  if (durationSeconds >= THRESHOLD_RAMP_END_SECONDS) return LONG_AUDIO_CLUSTER_THRESHOLD;
  const progress =
    (durationSeconds - THRESHOLD_RAMP_START_SECONDS) /
    (THRESHOLD_RAMP_END_SECONDS - THRESHOLD_RAMP_START_SECONDS);
  return (
    DEFAULT_CLUSTER_THRESHOLD +
    (LONG_AUDIO_CLUSTER_THRESHOLD - DEFAULT_CLUSTER_THRESHOLD) * progress
  );
}

function resolveClusterThreshold(durationSeconds, requestedThreshold) {
  const automaticThreshold = clusterThresholdForDuration(durationSeconds);
  if (requestedThreshold == null || requestedThreshold === "") return automaticThreshold;
  const parsedThreshold = Number(requestedThreshold);
  if (!Number.isFinite(parsedThreshold)) return automaticThreshold;
  return Math.min(1, Math.max(0, parsedThreshold));
}

function summarizeClusters(segments) {
  const clusters = new Map();
  let totalSpeech = 0;
  for (const s of segments) {
    const cluster = clusters.get(s.speaker) || { total: 0, count: 0 };
    cluster.total += s.end - s.start;
    cluster.count += 1;
    clusters.set(s.speaker, cluster);
    totalSpeech += s.end - s.start;
  }
  return { clusters, totalSpeech };
}

function dropNegligibleClusters(segments) {
  if (!segments?.length) return segments;
  const { clusters, totalSpeech } = summarizeClusters(segments);
  const keep = new Set(
    [...clusters]
      .sort((a, b) => b[1].total - a[1].total)
      .filter(([, { total, count }], rank) => {
        if (total < MIN_CLUSTER_TOTAL_SECONDS) return false;
        return (
          rank < PROTECTED_CLUSTER_COUNT ||
          total / totalSpeech >= PHANTOM_MAX_SHARE ||
          total / count >= PHANTOM_MAX_MEAN_SEGMENT_SECONDS
        );
      })
      .map(([speaker]) => speaker)
  );
  if (keep.size === 0 || keep.size === clusters.size) return segments;
  return segments.filter((s) => keep.has(s.speaker));
}

function isCollapsedDiarization(segments) {
  const { clusters } = summarizeClusters(segments);
  const heard = [...clusters.values()].filter(({ total }) => total >= MIN_CLUSTER_TOTAL_SECONDS);
  if (heard.length < 2) return false;
  const [largest, ...rest] = heard.sort((a, b) => b.total - a.total);
  const heardSpeech = heard.reduce((sum, { total }) => sum + total, 0);
  return (
    largest.total / heardSpeech > COLLAPSED_TOP_SHARE &&
    rest.every(({ total, count }) => total / count < COLLAPSED_MAX_MEAN_SEGMENT_SECONDS)
  );
}

const CONSOLIDATION_MIN_SIMILARITY = 0.93;
const CONSOLIDATION_MIN_MARGIN = 0.08;

// Only consolidate a pair when the acoustic evidence is decisive in both
// directions. A count is a target for review, never a reason to force a merge.
async function consolidateClusters(
  segments,
  expectedCount,
  wavPath,
  embeddings,
  signal,
  { profiles = [], liveSpeakerState, autoConsolidate = false } = {}
) {
  const producedCount = new Set(segments.map((segment) => segment.speaker)).size;
  if (
    producedCount < 2 ||
    (!autoConsolidate && (!expectedCount || producedCount <= expectedCount)) ||
    !embeddings?.extractClusterCentroids
  ) {
    return { segments, producedCount, finalCount: producedCount };
  }
  let centroids;
  try {
    centroids = await embeddings.extractClusterCentroids(wavPath, segments, { signal });
  } catch {
    return { segments, producedCount, finalCount: producedCount };
  }
  if (!(centroids instanceof Map)) return { segments, producedCount, finalCount: producedCount };
  const ids = [...new Set(segments.map((segment) => segment.speaker))];
  // A requested count cannot overrule two independently observed voices.
  // Vectors from the gateway are never passed as local recognition evidence.
  const identities = [
    profiles
      .filter((p) => p.voice_usable === 1 && p.embedding)
      .map((p) =>
        Buffer.isBuffer(p.embedding)
          ? new Float32Array(
              p.embedding.buffer.slice(
                p.embedding.byteOffset,
                p.embedding.byteOffset + p.embedding.length
              )
            )
          : p.embedding
      ),
    Object.values(liveSpeakerState || {})
      .map((s) => s.embedding)
      .filter(Boolean),
  ];
  const nearest = (id, voices) => {
    const vector = centroids.get(id);
    return voices
      .map((v, index) => ({
        index,
        score: v.length === vector.length ? embeddings.cosineSimilarity(vector, v) : 0,
      }))
      .filter((match) => match.score >= require("./speakerDecisionThresholds").effectiveFloor())
      .sort((a, b) => b.score - a.score)[0]?.index;
  };
  const scores = (id) =>
    ids
      .filter((other) => other !== id && centroids.has(other))
      .map((other) => ({
        other,
        score: embeddings.cosineSimilarity(centroids.get(id), centroids.get(other)),
      }))
      .sort((a, b) => b.score - a.score);
  const proposals = [];
  for (const id of ids) {
    if (!centroids.has(id)) continue;
    const [best, second] = scores(id);
    if (
      !best ||
      best.score < CONSOLIDATION_MIN_SIMILARITY ||
      best.score - (second?.score ?? 0) < CONSOLIDATION_MIN_MARGIN
    )
      continue;
    const reverse = scores(best.other);
    if (
      reverse[0]?.other === id &&
      reverse[0].score - (reverse[1]?.score ?? 0) >= CONSOLIDATION_MIN_MARGIN &&
      id < best.other
    ) {
      proposals.push({ keep: id, remove: best.other, score: best.score });
    }
  }
  proposals.sort((a, b) => b.score - a.score);
  const replacements = new Map();
  for (const proposal of proposals) {
    if (producedCount - replacements.size <= (expectedCount || 1)) break;
    if (replacements.has(proposal.keep) || replacements.has(proposal.remove)) continue;
    if (
      identities.some((voices) => {
        const first = nearest(proposal.keep, voices);
        const second = nearest(proposal.remove, voices);
        return first != null && second != null && first !== second;
      })
    )
      continue;
    const left = centroids.get(proposal.keep);
    const right = centroids.get(proposal.remove);
    if (left.length !== right.length) continue;
    const sum = Array.from(left, (v, i) => v + right[i]);
    const norm = Math.hypot(...sum);
    if (!Number.isFinite(norm) || !norm) continue;
    centroids = new Map(centroids);
    centroids.set(
      proposal.keep,
      Float32Array.from(sum, (x) => x / norm)
    );
    centroids.delete(proposal.remove);
    replacements.set(proposal.remove, proposal.keep);
  }
  const result = segments.map((segment) =>
    replacements.has(segment.speaker)
      ? { ...segment, speaker: replacements.get(segment.speaker) }
      : segment
  );
  return {
    segments: result,
    producedCount,
    finalCount: producedCount - replacements.size,
    centroids,
  };
}

// Reserve human choices first. Two competing clusters within the calibrated
// margin leave the identity unassigned, independent of transcript order.
function reserveProfiles(rows, vectors, candidates, similarity, margin) {
  const name = (value) => value?.trim().normalize("NFKC").toLowerCase();
  const ids = new Set();
  const names = new Set();
  for (const row of rows) {
    if (!require("./speakerAssignmentPolicy").isSpeakerLocked(row)) continue;
    ids.add(row.speakerAssignment?.profileId ?? row.speakerDecision?.acceptedProfileId);
    if (row.speakerName) names.add(name(row.speakerName));
  }
  const scores = Object.entries(vectors)
    .flatMap(([speaker, vector]) => {
      if (
        !rows.some(
          (row) =>
            row.speaker === speaker && !require("./speakerAssignmentPolicy").isSpeakerLocked(row)
        )
      )
        return [];
      return candidates
        .map(({ profile, voice }) => ({
          speaker,
          profile,
          score: similarity(new Float32Array(vector), voice),
        }))
        .filter((p) => Number.isFinite(p.score))
        .sort((a, b) => b.score - a.score)
        .slice(0, 1);
    })
    .sort((a, b) => b.score - a.score);
  const owners = new Map();
  for (const current of scores) {
    const { profile, speaker } = current;
    const key = name(profile.display_name);
    if (ids.has(profile.id) || names.has(key)) continue;
    ids.add(profile.id);
    names.add(key);
    if (
      scores.some(
        (other) =>
          other !== current &&
          (other.profile.id === profile.id || name(other.profile.display_name) === key) &&
          Math.abs(other.score - current.score) < margin
      )
    )
      continue;
    owners.set(speaker, profile.id);
  }
  return owners;
}

const VOICE_MATCH_SIMILARITY = 0.6;
// A loudspeaker plays the remote side into the room's microphone, where it
// clusters as one more person. Remote speech is cut out of the turns of any mic
// voice that matches a remote one, and what is left stays: clustering can put
// the echo and someone in the room in one turn. With the zh-en CAM++ on
// synthesized two-in-room calls, echo scored 0.69 or more against the remote
// voice and people in the room 0.57 at most.
function cutRemoteEcho(segments, centroids, { remoteTurns, remoteVoices, similarity }) {
  const echoVoices = new Set(
    [...centroids.keys()].filter((speaker) =>
      remoteVoices.some(
        (voice) => similarity(centroids.get(speaker), voice) >= VOICE_MATCH_SIMILARITY
      )
    )
  );
  return segments.flatMap((segment) =>
    echoVoices.has(segment.speaker)
      ? remoteTurns.reduce(
          (parts, turn) =>
            parts
              .flatMap((part) => [
                { ...part, end: Math.min(part.end, turn.start) },
                { ...part, start: Math.max(part.start, turn.end) },
              ])
              .filter((part) => part.end - part.start >= MIN_CLUSTER_TOTAL_SECONDS),
          [segment]
        )
      : [segment]
  );
}

module.exports = {
  cutRemoteEcho,
  reserveProfiles,
  CONSOLIDATION_MIN_SIMILARITY,
  CONSOLIDATION_MIN_MARGIN,
  DEFAULT_CLUSTER_THRESHOLD,
  LONG_AUDIO_CLUSTER_THRESHOLD,
  THRESHOLD_RAMP_START_SECONDS,
  THRESHOLD_RAMP_END_SECONDS,
  MIN_CLUSTER_TOTAL_SECONDS,
  clusterThresholdForDuration,
  resolveClusterThreshold,
  dropNegligibleClusters,
  isCollapsedDiarization,
  consolidateClusters,
};
