const crypto = require("node:crypto");
const { parentPort } = require("node:worker_threads");
const scratch = [];
const create = crypto.createDecipheriv;
crypto.createDecipheriv = function (...args) {
  const decipher = create.apply(this, args);
  const update = decipher.update;
  decipher.update = function (...values) {
    const buffer = update.apply(this, values);
    scratch.push({ buffer, containedData: buffer.some((value) => value !== 0) });
    return buffer;
  };
  return decipher;
};
const preparation = require("../../src/helpers/calibrationPreparation");
const prepare = preparation.prepareCalibrationInputs;
preparation.prepareCalibrationInputs = (request, control) =>
  prepare(request, {
    ...control,
    onClosed(metrics) {
      control.onClosed?.(metrics);
      parentPort.postMessage({
        type: "cryptoScratch",
        count: scratch.length,
        containedData: scratch.some((value) => value.containedData),
        wiped: scratch.every((value) => value.buffer.every((byte) => byte === 0)),
      });
    },
  });
require("../../src/workers/calibrationWorker");
