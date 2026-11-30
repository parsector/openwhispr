const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { refusal } = require("./calibrationNativeReader");

function fileIdentity(file) {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");
  } catch (cause) {
    throw refusal("calibration_model_changed", cause);
  }
}

async function identify(file, onChunk = () => {}) {
  const identity = fileIdentity(file);
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) {
    hash.update(chunk);
    onChunk(chunk.length);
  }
  if (fileIdentity(file) !== identity) throw refusal("calibration_model_changed");
  return { modelPath: file, identity, fingerprint: hash.digest("hex") };
}

function assertFile(binding) {
  if (fileIdentity(binding.modelPath) !== binding.identity)
    throw refusal("calibration_model_changed");
}
module.exports = { identify, assertFile };
