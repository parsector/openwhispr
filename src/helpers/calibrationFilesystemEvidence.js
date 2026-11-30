const fs = require("node:fs");
const { refusal } = require("./calibrationNativeReader");

const identity = (stat) =>
  [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join(":");

function capture(file) {
  try {
    return identity(fs.statSync(file, { bigint: true }));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Only file paths and stat identities cross this handoff: no store, key, audio
// buffers or database connection survives worker cleanup. Use async stats so a
// large retained library cannot monopolize the main event loop.
async function verify(evidence, cancelled = () => false) {
  try {
    if (!Array.isArray(evidence)) throw Error("Missing filesystem evidence");
    for (const [file, captured] of evidence) {
      if (cancelled()) return;
      let current;
      try {
        current = identity(await fs.promises.stat(file, { bigint: true }));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        current = null;
      }
      if (current !== captured) throw Error("Captured filesystem evidence changed");
    }
  } catch (cause) {
    if (cancelled()) return;
    throw Object.assign(refusal("calibration_evidence_changed", cause), { phase: "finishing" });
  }
}

module.exports = { capture, verify };
