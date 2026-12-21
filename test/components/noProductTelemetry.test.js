const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "../..");

function sources(directory) {
  return fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.name === "__tests__" || entry.name === "generated") return [];
    return entry.isDirectory() ? sources(file) : /\.[jt]sx?$/.test(file) ? [file] : [];
  });
}

test("desktop has no event or creator queue, IPC, completion call or import from mobile", () => {
  for (const file of [
    "src/helpers/productEvents.js",
    "src/helpers/metaActivation.js",
    "src/helpers/affiliateLinks.js",
    "src/stores/affiliateStore.ts",
    "docs/affiliate-integration.md",
    "src/lib/productEvents.ts",
    "src/lib/affiliateLink.ts",
    "src/lib/appsflyer.ts",
    "src/lib/revenuecat.ts",
    "src/hooks/useRevenueCatIdentity.ts",
  ]) {
    assert.equal(fs.existsSync(path.join(root, file)), false, file);
  }
  for (const file of ["main.js", "preload.js", ...sources("src")]) {
    const source = fs.readFileSync(path.join(root, file), "utf8");
    assert.doesNotMatch(source, /(?:from\s+|import\s*\(|require\s*\()\s*['"][^'"]*openwhispr-mobile\//, file);
    assert.doesNotMatch(
      source,
      /product-events-record-|createProductEventsStore|\bMetaActivation\b|\brecordProductEventAppSession\b|\brecordOnboardingCompleted\b|\brecordDictationCompleted\b|\b_reportDictation\b|affiliate-(?:get-candidate|save-candidate|resolve-link)|from ['"][^'"]*(?:appsflyer|revenuecat|affiliate(?:Link|Store|Offer|Paywall|Attribution))['"]/,
      file
    );
  }
});
