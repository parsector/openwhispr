const { Arch } = require("app-builder-lib");
const { build } = require("./build-calibration-sqlite");

exports.default = async function (context) {
  if (context.electronPlatformName !== process.platform)
    throw new Error("Build guarded SQLite on the target operating system");
  build({ runtime: "electron", arch: Arch[context.arch] });
};
