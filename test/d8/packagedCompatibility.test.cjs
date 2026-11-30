const test = require("node:test");
const { execFileSync } = require("node:child_process");
const path = require("node:path");

test("D8 packaged Windows and macOS concurrent WAL reader compatibility", () => {
  execFileSync(process.execPath, [path.join(__dirname, "packageNativeProbe.cjs")], {
    stdio: "inherit",
  });
});
