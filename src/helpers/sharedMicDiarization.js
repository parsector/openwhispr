const { buildSpeakerRenumber } = require("./speakerIndexBase");
const { cutRemoteEcho } = require("./diarizationPolicy");

// The second capture can start long after the first. Cluster and extract on
// file time, compare echo and match transcript rows on the session timeline.
async function diarizeSharedMic({
  manager,
  input,
  embeddings,
  rows,
  sessionStart,
  speakerIndexBase,
  audioStartOffsets,
  recordingId,
  scope,
  remoteTurns,
  remoteClock,
  remoteVoices,
  removeTemporaryAudio,
  pipeRoot,
}) {
  const offset = input.startedAt == null ? 0 : (input.startedAt - sessionStart) / 1000;
  const elapsed = (clock, time, end) => (clock ? clock.elapsedMs(time * 1000, end) / 1000 : time);
  const convert = (segments, clock, delta) =>
    segments.map((segment) => ({
      ...segment,
      start: elapsed(clock, segment.start, false) + delta,
      end: elapsed(clock, segment.end, true) + delta,
    }));
  const wav = await manager.convertRawPcmToWav(input.pcmPath, 24000);
  try {
    const raw = await manager.diarize(wav, { pipeRoot });
    const centroids = embeddings.isAvailable()
      ? await embeddings.extractClusterCentroids(wav, raw)
      : new Map();
    const turns = cutRemoteEcho(convert(raw, input.captureClock, offset), centroids, {
      remoteTurns: convert(remoteTurns, remoteClock, 0),
      remoteVoices,
      similarity: embeddings.cosineSimilarity,
    });
    const candidates = rows.filter((row) => row.source === "mic");
    const referenced = new Set(
      turns
        .filter((t) =>
          candidates.some((row) => {
            const end = row.endTimestamp ?? row.timestamp + 2.5;
            return end > offset && end > t.start && row.timestamp < t.end;
          })
        )
        .map((t) => t.speaker)
    );
    const retained = turns.filter((t) => referenced.has(t.speaker));
    const ids = buildSpeakerRenumber(new Set(retained.map((t) => t.speaker)), speakerIndexBase);
    const vectors = {};
    for (const [key, id] of ids) {
      const voice = centroids.get(key);
      if (voice) vectors[id] = Array.from(voice);
    }
    const mic = manager.mergeWithTranscript(candidates, retained, {
      scope,
      diarizedSource: "mic",
      speakerIndexBase,
      recordingId,
      audioStartOffsets,
      diarizationStartSec: offset,
      preserveUnmatchedMicAsYou: true,
    });
    return { rows: mic, ids: [...ids.values()], vectors };
  } finally {
    await removeTemporaryAudio(wav);
  }
}
module.exports = { diarizeSharedMic };
