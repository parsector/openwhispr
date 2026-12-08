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
  if (Array.isArray(value)) {
    const result = value.map(speakerRendererPayload);
    return result.every((item, i) => item === value[i]) ? value : result;
  }
  if (
    !value ||
    typeof value !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  )
    return value;
  let result = value;
  for (const key of Object.keys(value)) {
    const projected = ["speaker_action_log", "speaker_label_undo"].includes(key)
      ? historyProjection(value[key])
      : speakerRendererPayload(value[key]);
    if (projected !== value[key]) {
      if (result === value) result = { ...value };
      result[key] = projected;
    }
  }
  return result;
}
// Apply once at the IPC response boundary, including nested note results and
// future note channels. Main-process database reads remain authoritative.
function rendererIpcMain(mainIpc) {
  return new Proxy(mainIpc, {
    get(target, key) {
      if (key === "handle")
        return (channel, listener) =>
          target.handle(channel, async (...args) =>
            speakerRendererPayload(await listener(...args))
          );
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
module.exports = { speakerRendererPayload, rendererIpcMain };
