const fs = require("node:fs");
const path = require("node:path");
const { workerData } = require("node:worker_threads");
const api = require("../../src/helpers/speakerInAppCalibration");
const validate = api.reportStillCurrentLocal;
api.reportStillCurrentLocal = async (...args) => {
  const current = await validate(...args);
  if (!current) throw Error("Expected valid evidence before terminal mutation");
  for (const name of fs.readdirSync(workerData.root).filter((name) => /^\d+$/.test(name))) {
    const file = path.join(workerData.root, name, "manifest.json");
    const manifest = JSON.parse(fs.readFileSync(file));
    manifest.recordingId = "replaced-after-validation";
    fs.writeFileSync(file, JSON.stringify(manifest));
  }
  return current;
};
require("../../src/workers/calibrationWorker");
