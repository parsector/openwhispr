// Undo stays authoritative in main. Renderer projections need history metadata,
// never the biometric bytes nested in that history.
function withoutVectors(value) {
  if (Array.isArray(value)) return value.map(withoutVectors);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !["embedding", "embeddingBefore", "speakerEmbeddings"].includes(key))
      .map(([key, item]) => [key, withoutVectors(item)])
  );
}
function historyProjection(raw) {
  if (!raw) return raw;
  try {
    return JSON.stringify(withoutVectors(JSON.parse(raw)));
  } catch {
    return null;
  }
}
function speakerRendererPayload(value) {
  if (Array.isArray(value)) return value.map(speakerRendererPayload);
  if (!value || typeof value !== "object" || Buffer.isBuffer(value)) return value;
  const result = { ...value };
  for (const key of ["speaker_action_log", "speaker_label_undo"])
    if (key in result) result[key] = historyProjection(result[key]);
  if (result.note) result.note = speakerRendererPayload(result.note);
  if (result.notes) result.notes = speakerRendererPayload(result.notes);
  return result;
}
module.exports = { speakerRendererPayload };
