const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

for (const ranged of [false, true]) {
  for (const clear of [false, true]) {
    test(`fork ${ranged ? "ranged" : "point"} user ${clear ? "clear" : "name"} stays on its row through final acoustic reassignment`, async (t) => {
      installBrowserGlobals(t, { window: { electronAPI: { modelGetAll: async () => [] } } });
      const vite = await createRendererServer(t);
      const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
      const { mergeSessionDiarization } = await vite.ssrLoadModule(
        "/utils/diarizationCompletion.ts"
      );
      const row = {
        id: crypto.randomUUID(),
        text: "Selected words",
        source: "system",
        speaker: "speaker_0",
        timestamp: 1000,
        ...(ranged ? { endTimestamp: 4000 } : {}),
      };
      store.useMeetingRecordingStore.setState({ segments: [row] });
      store.lockSpeaker("speaker_0", "You");
      if (clear) store.assignLiveSpeakerRows(new Set([row.id]), null);
      const selected = store.useMeetingRecordingStore.getState().segments[0];
      assert.equal(selected.speakerLocked, true);
      const result = mergeSessionDiarization({
        existing: [selected],
        seedLength: 0,
        segments: [
          {
            ...row,
            speaker: "speaker_1",
            speakerName: "Different person",
            speakerStatus: "confirmed",
          },
        ],
        splitLiveSpeakers: { speaker_0: { speaker: "speaker_1", name: "You" } },
        reconciledLiveSpeakerIds: { speaker_0: "speaker_1" },
      }).segments[0];
      assert.equal(result.id, row.id);
      assert.equal(result.speaker, "speaker_0");
      assert.equal(result.speakerName, clear ? undefined : "You");
      assert.equal(result.speakerIsPlaceholder, clear);
      assert.equal(result.speakerLocked, true);
    });
  }
}
