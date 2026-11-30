// Real calibration worker with an empty credential store, independent of the
// host's Keychain. All SQLite, audio decryption and evidence code remains real.
const Module = require("node:module");
const load = Module._load;
Module._load = function (request, ...args) {
  if (request === "@napi-rs/keyring")
    return {
      Entry: class {
        getPassword() {
          return null;
        }
        setPassword() {
          throw new Error("Calibration must never write a recording key");
        }
      },
    };
  return load.call(this, request, ...args);
};
require("../../src/workers/calibrationWorker");
