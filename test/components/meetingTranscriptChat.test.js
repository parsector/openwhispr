const test = require("node:test");

const assert = require("node:assert/strict");

const fs = require("node:fs");

const path = require("node:path");

const i18next = require("i18next");

const { initReactI18next } = require("react-i18next");

const { renderStatic } = require("../helpers/harness/reactSsr");

const React = require("react");

const { createRoot } = require("react-dom/client");

const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const SEGMENTS = [
  { id: "s1", text: "hello from mic", source: "mic", timestamp: 1 },
  { id: "s2", text: "hi from remote", source: "system", timestamp: 2, speaker: "speaker_0" },
  { id: "s3", text: "second remote line", source: "system", timestamp: 3, speaker: "speaker_0" },
];

test("renderer resolves a legacy playback range through the shared helper", async (t) => {
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-span-resolver-" });
  const { playbackRange } = await vite.ssrLoadModule("/utils/meetingAudioPlayback.ts");
  const row = {
    id: "legacy",
    source: "mic",
    timestamp: 5,
    speechStart: 1,
    speechEnd: 5,
    timebase: "recording",
    recordingId: "meeting",
  };
  assert.deepEqual(playbackRange(row, [row], "meeting"), {
    from: 0.96,
    to: 5.04,
    track: "mic",
    approximate: true,
  });
});

async function renderChat(props) {
  if (!i18next.isInitialized) {
    const en = JSON.parse(
      fs.readFileSync(path.join(__dirname, "../../src/locales/en/translation.json"), "utf8")
    );
    await i18next.use(initReactI18next).init({
      lng: "en",
      resources: { en: { translation: en } },
      interpolation: { escapeValue: false },
    });
  }
  const mod = await import("../../src/components/notes/MeetingTranscriptChat.tsx");
  return renderStatic(mod.MeetingTranscriptChat, { segments: SEGMENTS, ...props });
}

test("read-only transcript offers no audio policy controls and explains why", async (t) => {
  await renderChat({});
  installBrowserGlobals(t, {
    window: {
      setInterval,
      clearInterval,
      electronAPI: {
        meetingAudioStatus: async () => ({ state: "complete", bytes: 100 }),
        meetingAudioUsage: async () => ({
          usedBytes: 100,
          budgetBytes: 500_000_000,
          days: 7,
          evictions: [],
        }),
        meetingAudioSetPolicy: async () => {
          throw Error("read-only policy was changed");
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-readonly-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
      export function useTranslation() { return { t: (key) => key === "meetingAudio.readOnlyPolicy"
        ? "Audio settings cannot be changed in a read-only note." : key }; }
    `,
    },
  });
  const { MeetingTranscriptChat } = await vite.ssrLoadModule(
    "/components/notes/MeetingTranscriptChat.tsx"
  );
  let tree;
  function Harness() {
    tree = MeetingTranscriptChat({ segments: SEGMENTS, noteId: 1, readOnly: true });
    return null;
  }
  const root = createRoot(container);
  const walk = (node, visit) => {
    if (Array.isArray(node)) return node.forEach((child) => walk(child, visit));
    if (!node?.props) return;
    visit(node);
    walk(node.props.children, visit);
  };
  try {
    await React.act(async () => {
      root.render(React.createElement(Harness));
    });
    const controls = [];
    const visible = [];
    walk(tree, (node) => {
      if (node.props["aria-label"] === "Retention" || node.props["aria-label"] === "Disk budget")
        controls.push(node);
      if (typeof node.props.children === "string") visible.push(node.props.children);
    });
    assert.equal(controls.length, 0);
    assert.ok(
      visible.some((text) => /read.only/i.test(text)),
      "viewer sees why audio settings are unavailable"
    );
  } finally {
    await React.act(async () => root.unmount());
  }
});

test("rows resolve speaker labels through the live mappings", async () => {
  const unmapped = await renderChat({ speakerMappings: {} });
  assert.ok(unmapped.includes("Your microphone"), "unmapped mic shows its channel label");

  const renamed = await renderChat({ speakerMappings: { speaker_0: "Alice" } });
  assert.ok(renamed.includes("Alice"), "renaming the cluster renames the rows");
  assert.equal(renamed.split(">Alice<").length - 1, 2, "both remote rows use the mapped name");
});

test("an unassessed provisional row still shows Not assessed", async () => {
  const html = await renderChat({
    segments: [
      {
        id: "unassessed",
        text: "hello",
        source: "system",
        speaker: "speaker_0",
        speakerIsPlaceholder: true,
        speakerStatus: "provisional",
      },
    ],
  });
  assert.ok(html.includes("Not assessed"));
});

test("a row explains its speaker change from the action log", async () => {
  const segment = {
    id: "s2",
    text: "hello",
    source: "system",
    speaker: "speaker_0",
    speakerName: "Sam",
    speakerLocked: true,
  };
  const event = {
    kind: "correction",
    id: "change",
    sequence: 1,
    event: {
      actor: "user",
      afterFinalAnalysis: true,
      affectedRowIds: ["s2"],
      snapshots: { s2: { previous: { speakerName: "Alex" }, next: { speakerName: "Sam" } } },
    },
  };
  const html = await renderChat({
    segments: [segment],
    speakerActionLog: JSON.stringify({ actions: [event] }),
    onUndoCorrection: () => {},
  });
  assert.ok(html.includes("Alex → Sam"));
  assert.ok(html.includes("Changed after final analysis"));
  assert.ok(html.includes("Restore"));
  const live = await renderChat({
    segments: [segment],
    speakerActionLog: JSON.stringify({
      actions: [{ ...event, event: { ...event.event, afterFinalAnalysis: false } }],
    }),
  });
  assert.ok(!live.includes("Changed after final analysis"));
});

test("consecutive rows of one speaker each keep a visible speaker control", async () => {
  const html = await renderChat({});
  // s3 follows s2 with the same effective speaker key.
  assert.equal(html.split("data-speaker-chip").length - 1, 3);
  assert.ok(!html.includes("grid-rows-[0fr]"));
});

test("selection ring follows selectedSegmentIds", async () => {
  const html = await renderChat({
    selectedSegmentIds: new Set(["s2"]),
    onToggleSelect: () => {},
  });
  assert.equal(html.split("ring-2 ring-brand-solid/60").length - 1, 1);
});

test("a mapped profile without an email offers the add-contact affordance", async () => {
  const html = await renderChat({
    speakerMappings: { speaker_0: "Alice" },
    speakerProfiles: [{ id: 7, display_name: "Alice", email: null }],
    onAttachSpeakerEmail: () => {},
  });
  assert.ok(html.includes("Add contact"));

  const withEmail = await renderChat({
    speakerMappings: { speaker_0: "Alice" },
    speakerProfiles: [{ id: 7, display_name: "Alice", email: "alice@example.com" }],
    onAttachSpeakerEmail: () => {},
  });
  assert.ok(!withEmail.includes("Add contact"));
});

test("a long transcript renders only a window of rows, each animating at most once", async () => {
  const many = Array.from({ length: 500 }, (_, i) => ({
    id: `m${i}`,
    text: `line ${i}`,
    source: "system",
    timestamp: i,
    speaker: `speaker_${i % 3}`,
  }));
  const html = await renderChat({ segments: many });

  const rendered = html.split("data-index=").length - 1;
  assert.ok(rendered > 0, "the first screenful renders before the scroller is measured");
  assert.ok(rendered < 60, `expected a window, got ${rendered} of 500 rows`);
  // A remounting row must not replay its entrance while the list scrolls.
  assert.ok(html.split("agent-message-in").length - 1 <= 1);
});

test("live partials render alongside the settled rows", async () => {
  const html = await renderChat({ micPartial: "still talking" });
  assert.ok(html.includes("still talking"));
  assert.ok(html.includes("hello from mic"));
});

test("two unnamed mic clusters show the lane separately and follow their own names", async () => {
  const segments = [
    { id: "p1", text: "first mic voice", source: "mic", timestamp: 1, speaker: "speaker_mic" },
    { id: "p2", text: "second mic voice", source: "mic", timestamp: 2, speaker: "speaker_113" },
    { id: "p3", text: "remote voice", source: "system", timestamp: 3, speaker: "speaker_0" },
  ];
  const unnamed = await renderChat({ segments });
  assert.equal(unnamed.split(">Your microphone<").length - 1, 2);
  assert.equal(unnamed.split("bg-brand-solid/90 text-on-solid").length - 1, 2);
  assert.equal(unnamed.split("bg-surface-primary border border-default/70 text-primary").length - 1, 1);

  const namedYou = await renderChat({ segments, speakerMappings: { speaker_mic: "You" } });
  assert.equal(namedYou.split(">Your microphone<").length - 1, 1);
  assert.ok(namedYou.includes(">You<"));
  assert.equal(namedYou.split("bg-brand-solid/90 text-on-solid").length - 1, 2);

  const correctedYou = await renderChat({
    segments: [
      { ...segments[0], diarizationRunId: "run-1", speakerName: "You", speakerLocked: true },
    ],
  });
  assert.ok(correctedYou.includes(">You<"));
  assert.ok(!correctedYou.includes("Your microphone"));
  assert.equal(correctedYou.split("bg-brand-solid/90 text-on-solid").length - 1, 1);

  const namedColleague = await renderChat({ segments, speakerMappings: { speaker_mic: "Alice" } });
  assert.equal(namedColleague.split(">Your microphone<").length - 1, 1);
  assert.ok(namedColleague.includes(">Alice<"));
  assert.equal(namedColleague.split("bg-brand-solid/90 text-on-solid").length - 1, 1);
  assert.equal(
    namedColleague.split("bg-surface-primary border border-default/70 text-primary").length - 1,
    2
  );

  const bothNamed = await renderChat({
    segments,
    speakerMappings: { speaker_mic: "Alice", speaker_113: "Bob" },
  });
  assert.ok(bothNamed.includes(">Alice<") && bothNamed.includes(">Bob<"));
  assert.ok(!bothNamed.includes("Your microphone"));

  const recognized = await renderChat({
    segments: [{ ...segments[0], speakerName: "Alice", speakerStatus: "confirmed" }],
  });
  assert.ok(recognized.includes(">Alice<"));
  assert.ok(!recognized.includes("Your microphone"));
});

test("a stretch of the user's lines reassigned to someone gets its own colour", async () => {
  const html = await renderChat({
    segments: [
      { id: "y1", text: "my own line", source: "mic", timestamp: 1, speaker: "you" },
      { id: "r1", text: "remote line", source: "system", timestamp: 2, speaker: "speaker_0" },
      {
        id: "y2",
        text: "actually bob",
        source: "mic",
        timestamp: 3,
        speaker: "you",
        speakerName: "Bob",
        speakerLocked: true,
        speakerLockSource: "user",
        speakerStatus: "locked",
      },
    ],
  });
  assert.equal(html.split("border-s-brand-solid/50").length - 1, 1, "Speaker 1 keeps the first colour");
  assert.equal(html.split("border-s-green-solid/50").length - 1, 1, "Bob gets the next one");
});

test("filtered review rows expose virtual positions for variable-height measurement", async () => {
  const segments = Array.from({ length: 12 }, (_, i) => ({
    id: `review-${i}`,
    source: "system",
    speaker: "speaker_0",
    timestamp: i,
    text: i % 2 ? "Tall row ".repeat(80) : "Short",
    ...(i === 7 ? { uncertainty: { reason: "ambiguous" } } : {}),
  }));
  const html = await renderChat({ segments, reviewOnly: true });
  const measured = [...html.matchAll(/data-index="(\d+)"/g)].map((match) => Number(match[1]));
  assert.deepEqual(measured, [0, 1, 2]);
  assert.ok(html.includes("Tall row"));
});

test("the recorder's lines carry recorderLabel instead of You on a teammate's note", async () => {
  const segments = [
    { id: "y1", text: "I'll send the deck", source: "mic", timestamp: 1, speaker: "you" },
    {
      id: "y2",
      text: "named on the recorder's device",
      source: "mic",
      timestamp: 2,
      speaker: "speaker_0",
      speakerName: "You",
      speakerLocked: true,
      speakerLockSource: "user",
    },
    { id: "r1", text: "remote line", source: "system", timestamp: 3, speaker: "speaker_1" },
  ];
  const html = await renderChat({ segments, recorderLabel: "Alice Owner" });
  assert.equal(html.split("Alice Owner").length - 1, 2, "both recorder lines name the owner");
  assert.ok(!/>You</.test(html), "no row is labelled You");

  const own = await renderChat({ segments });
  assert.ok(/>You</.test(own), "the user's own note keeps You");
});

test("a You the viewer set in their own mappings still reads You", async () => {
  const html = await renderChat({
    segments: [
      { id: "p1", text: "me in the room", source: "mic", timestamp: 1, speaker: "speaker_0" },
    ],
    speakerMappings: { speaker_0: "You" },
    recorderLabel: "Alice Owner",
  });
  assert.ok(/>You</.test(html));
  assert.ok(!html.includes("Alice Owner"));
});

test("a local self mapping wins over an unlocked stored self name, but not a locked correction", async () => {
  const segment = {
    id: "p1",
    text: "My commitment",
    source: "mic",
    timestamp: 1,
    speaker: "speaker_0",
    speakerName: "You",
    recorderName: "Alice Recorder",
  };
  const props = { speakerMappings: { speaker_0: "You" }, recorderLabel: "Original Recorder" };
  const mapped = await renderChat({ ...props, segments: [segment] });
  assert.match(mapped, />You</);
  assert.ok(!mapped.includes("Alice Recorder"));

  const locked = await renderChat({
    ...props,
    segments: [{ ...segment, speakerLocked: true }],
  });
  assert.ok(locked.includes("Alice Recorder"));
  assert.doesNotMatch(locked, />You</);

  const adjacent = await renderChat({
    ...props,
    segments: [segment, { ...segment, id: "p2", timestamp: 2, speakerLocked: true }],
  });
  assert.match(adjacent, />You</);
  assert.ok(adjacent.includes("Alice Recorder"));
  assert.ok(
    !adjacent.includes("grid-rows-[0fr]"),
    "the recorder's label stays visible after the viewer's line"
  );
});

for (const [recorderName, expectedLabel] of [
  [undefined, "Alice Recorder"],
  ["Carol Recorder", "Carol Recorder"],
  ["ليلى", "ليلى"],
]) {
  test(`stored self suggestions display ${expectedLabel} on a teammate's note`, async () => {
    const html = await renderChat({
      recorderLabel: "Alice Recorder",
      segments: [
        {
          id: "suggested",
          source: "mic",
          speaker: "speaker_0",
          suggestedName: "You",
          suggestedProfileId: 7,
          recorderName,
          text: "Recorder's words",
        },
      ],
    });
    assert.match(html, new RegExp(`<span dir="auto"[^>]*>${expectedLabel}</span>`));
    assert.doesNotMatch(html, />You</);
  });
}

test("a later recorder's mic lines retain their name in the shared transcript", async () => {
  const html = await renderChat({
    recorderLabel: "Alice Owner",
    segments: [
      {
        id: "bob",
        source: "mic",
        text: "My new recording",
        timestamp: 1,
        recorderName: "Bob Viewer",
      },
    ],
  });
  assert.ok(html.includes("Bob Viewer"));
  assert.ok(!html.includes("Alice Owner"));
});

test("a correction of an unnumbered recorder line overrides its session identity", async () => {
  const html = await renderChat({
    recorderLabel: "Alice Owner",
    segments: [
      {
        id: "bob",
        source: "mic",
        text: "Corrected",
        timestamp: 1,
        recorderName: "Bob Viewer",
        speakerName: "Alice Owner",
        speakerLocked: true,
      },
    ],
  });
  assert.ok(html.includes("Alice Owner"));
  assert.ok(!html.includes("Bob Viewer"));
});

test("original unnumbered mic rows show the resolved recorder and preserve named corrections", async () => {
  const segments = [{ id: "original", source: "mic", text: "Original words", timestamp: 1 }];
  const shared = await renderChat({ segments, recorderLabel: "Alice Recorder" });
  assert.ok(shared.includes("Alice Recorder"));
  const own = await renderChat({ segments });
  assert.ok(own.includes("Your microphone"), "an unnumbered mic row shows its channel");
  const corrected = await renderChat({
    segments: [{ ...segments[0], speakerName: "Corrected", speakerLocked: true }],
    recorderLabel: "Alice Recorder",
  });
  assert.ok(corrected.includes("Corrected"));
  assert.ok(!corrected.includes("Alice Recorder"));
});

test("run8: chat normalization keeps projected legacy, human and recorded attribution", async () => {
  const { resolveAutomaticSpeaker } = require("../../src/helpers/automaticSpeakerAttribution");
  const { normalizeTranscriptSegments } = require("../../src/utils/transcriptSpeakerState.ts");
  for (const participants of [
    null,
    "[]",
    "[ ]",
    "   ",
    "{broken",
    "null",
    "{}",
    '[{"email":"a@example.com"}]',
  ]) {
    const rows = [
      { id: "r", text: "Hello", speakerName: "Alice", uncertainty: { reason: "close_match" } },
      { id: "human", text: "Human words", speakerName: "Chosen", speakerLockSource: "user" },
      {
        id: "recorded",
        text: "Recorded words",
        speakerName: "Recorded",
        speakerDecision: {
          decisionId: "accepted",
          noteId: 42,
          rosterRevision: 0,
          source: participants == null ? "none" : "note",
          rawRoster: participants,
          eligibleProfileIds: [1],
          acceptedProfileId: 1,
          rejectionReason: null,
        },
      },
    ];
    const projected = rows.map((row) =>
      resolveAutomaticSpeaker(row, row.speakerDecision, { id: 42, participants }, row)
    );
    const normalized = normalizeTranscriptSegments(projected);
    const unrestricted = participants == null || ["[]", "[ ]"].includes(participants);
    assert.equal(normalized[0].speakerName, unrestricted ? "Alice" : undefined);
    if (!unrestricted) assert.equal(normalized[0].speakerReviewRequired, true);
    assert.equal(normalized[1].speakerName, "Chosen");
    assert.deepEqual(normalized[2].speakerDecision, rows[2].speakerDecision);
    const html = await renderChat({ segments: projected });
    assert.equal(html.includes("Alice"), unrestricted);
    assert.ok(html.includes("Chosen"));
    assert.ok(html.includes("Recorded"));
  }
});

test("an empty live transcript keeps its placeholder and reports a muted microphone", async () => {
  const empty = { segments: [], isRecording: true };
  const muted = await renderChat({ ...empty, micMuted: true });
  assert.match(muted, /Conversation will appear here/);
  assert.match(muted, /role="status"[^>]*>.*?Microphone muted<\/span>/);
  assert.doesNotMatch(await renderChat(empty), /Microphone muted/);
});

// Live speaker detection reads only the system stream, so an in-person recording
// (no system audio) still relies on the stepper and keeps the "adjust" hint.
test("the assumed-count hint says more are detected only while the session hears system audio", async () => {
  const withSystemAudio = await renderChat({ isRecording: true, liveSpeakerDetectionActive: true });
  assert.ok(withSystemAudio.includes("more are detected automatically"));
  assert.ok(!withSystemAudio.includes("adjust if known"));

  const micOnly = await renderChat({ isRecording: true, liveSpeakerDetectionActive: false });
  assert.ok(micOnly.includes("adjust if known"));
  assert.ok(!micOnly.includes("more are detected automatically"));

  const touched = await renderChat({
    isRecording: true,
    liveSpeakerDetectionActive: true,
    userTouchedStepper: true,
  });
  assert.ok(!touched.includes("assuming 2"));
});

test("live speaker bar shows the Shared mic toggle instead of Label speakers and stays hidden when speaker detection is disabled", async () => {
  const active = await renderChat({ isRecording: true, sessionSharedMic: false });
  assert.ok(active.includes("Shared mic"));
  assert.ok(!active.includes("Label speakers"));
  assert.match(active, /role="switch"[^>]*aria-checked="false"/);

  const enabled = await renderChat({ isRecording: true, sessionSharedMic: true });
  assert.match(enabled, /role="switch"[^>]*aria-checked="true"/);

  const emptyRecording = await renderChat({ segments: [], isRecording: true });
  assert.ok(emptyRecording.includes("Shared mic"), "available immediately before speech arrives");
  assert.ok(emptyRecording.includes("Conversation will appear here"));

  const disabled = await renderChat({ isRecording: true, sessionDiarizationEnabled: false });
  assert.ok(!disabled.includes("Shared mic"));
  assert.ok(!disabled.includes("Identifying speakers"));

  const disabledMuted = await renderChat({
    isRecording: true,
    sessionDiarizationEnabled: false,
    micMuted: true,
  });
  assert.match(disabledMuted, /role="status"[^>]*>.*?Microphone muted<\/span>/);

  const finalizingWhileDisabled = await renderChat({
    isRecording: false,
    isDiarizing: true,
    sessionDiarizationEnabled: false,
  });
  assert.ok(finalizingWhileDisabled.includes("Finalizing speakers"));
});
