// Shared Silero tensor/state mechanics. Each offline clip owns a fresh Map.
const normalizeShape = (shape) =>
  !Array.isArray(shape) || !shape.length
    ? [2, 1, 64]
    : shape.map((dim) => (typeof dim === "number" && dim > 0 ? dim : 1));
const normalizeName = (name) =>
  String(name || "")
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase();
async function probability(session, ort, states, window, strict = true) {
  const inputs = session.inputNames.filter((name) => /state|h|c/i.test(name));
  const outputs = session.outputNames.filter((name) => /state|h|c/i.test(name));
  const audio = session.inputNames.find(
    (name) => !inputs.includes(name) && !/sr|sample.?rate/i.test(name)
  );
  if (!audio) {
    if (strict) throw Error("VAD audio input missing");
    return 0;
  }
  const feeds = { [audio]: new ort.Tensor("float32", window, [1, window.length]) };
  const rate = session.inputNames.find((name) => /sr|sample.?rate/i.test(name));
  if (rate) feeds[rate] = new ort.Tensor("int64", BigInt64Array.from([16000n]), [1]);
  for (const name of inputs) {
    const metadata = session.inputMetadata?.[name];
    const shape = normalizeShape(metadata?.dimensions || metadata?.shape);
    const state = states.get(name) || new Float32Array(shape.reduce((a, b) => a * b, 1));
    feeds[name] = new ort.Tensor("float32", state, shape);
  }
  const results = await session.run(feeds);
  for (const name of inputs) {
    const output = outputs.find((item) => normalizeName(item).startsWith(normalizeName(name)));
    const value = (output && results[output]) || results[name];
    if (value?.data) states.set(name, new Float32Array(value.data));
  }
  const value = results[session.outputNames.find((name) => !outputs.includes(name))]?.data?.[0];
  if (strict && !Number.isFinite(value)) throw Error("VAD probability unavailable");
  return typeof value === "number" ? value : 0;
}
async function diagnostic(session, ort, samples) {
  const states = new Map();
  let active = false,
    silence = 0,
    voicedSamples = 0;
  try {
    for (let offset = 0; offset < samples.length; offset += 512) {
      const real = Math.min(512, samples.length - offset);
      const frame = new Float32Array(512);
      frame.set(samples.subarray(offset, offset + real));
      let p;
      try {
        p = await probability(session, ort, states, frame);
      } finally {
        frame.fill(0);
      }
      if (active) {
        if (p >= 0.08) {
          voicedSamples += real;
          silence = 0;
        } else if (++silence >= 24) {
          active = false;
          silence = 0;
        }
      } else if (p >= 0.15) {
        active = true;
        voicedSamples += real;
      }
    }
    return {
      state: "measured",
      recipe: "silero-live-1",
      sampleRate: 16000,
      frameSamples: 512,
      voicedSamples,
      voicedMilliseconds: voicedSamples / 16,
    };
  } finally {
    for (const state of states.values()) state.fill(0);
  }
}
module.exports = { probability, diagnostic };
