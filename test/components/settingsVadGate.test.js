const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const source = fs.readFileSync(
  path.join(__dirname, "../../src/components/settings/WhisperVadSettings.tsx"), "utf8"
);
const file = ts.createSourceFile("WhisperVadSettings.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function vadGate(tab) {
  let selector;
  function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(file) === "useSettingsStore" &&
        ts.isArrowFunction(node.arguments[0])) selector ??= node.arguments[0].getText(file);
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.ok(selector, `${tab} renders the VAD panel`);
  assert.match(source, /return visible \? <WhisperVadControls \/> : null/);
  const context = tab === "renderDictation" ? "dictation" : "meeting";
  const selectVisible = vm.runInNewContext(`(${selector})`, { context });
  return settings => selectVisible(settings);
}

test("each Speech-to-Text tab shows VAD only for its own local Whisper engine", () => {
  const dictation = vadGate("renderDictation");
  const noteRecording = vadGate("renderNoteRecording");

  const noteOnly = {
    transcriptionMode: "cloud",
    localTranscriptionProvider: "whisper",
    meetingTranscriptionMode: "local",
    meetingLocalTranscriptionProvider: "whisper",
  };
  assert.equal(dictation(noteOnly), false);
  assert.equal(noteRecording(noteOnly), true);

  const dictationOnly = {
    transcriptionMode: "local",
    localTranscriptionProvider: "whisper",
    meetingTranscriptionMode: "cloud",
    meetingLocalTranscriptionProvider: "whisper",
  };
  assert.equal(dictation(dictationOnly), true);
  assert.equal(noteRecording(dictationOnly), false);

  assert.equal(noteRecording({ ...noteOnly, meetingLocalTranscriptionProvider: "nvidia" }), false);
  assert.equal(dictation({ ...dictationOnly, localTranscriptionProvider: "nvidia" }), false);
});
