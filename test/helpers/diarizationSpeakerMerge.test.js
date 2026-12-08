const fs = require("node:fs");

const path = require("node:path");

const vm = require("node:vm");

const DeepgramStreaming = require("../../src/helpers/deepgramStreaming.js");

const MEETING_START_MS = 1800000000000;

const ipcSource = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");

const meetingSection = (startMarker, endMarker) => {
  const start = ipcSource.indexOf(startMarker);
  const end = ipcSource.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} not found in ipcHandlers.js`);
  return ipcSource.slice(start, end);
};

const normalizedMeetingRows = (segments) =>
  segments.map((segment) => ({
    ...segment,
    timestamp: (segment.timestamp - MEETING_START_MS) / 1000,
    ...(segment.endTimestamp === undefined
      ? {}
      : { endTimestamp: (segment.endTimestamp - MEETING_START_MS) / 1000 }),
  }));

const rowContents = (segments) =>
  segments.map(({ text, source, timestamp, endTimestamp }) => ({
    text,
    source,
    timestamp,
    ...(endTimestamp === undefined ? {} : { endTimestamp }),
  }));

const {
  fragmentFilterLanguages,
  isWrongScriptFragment,
} = require("../../src/helpers/meetingFragmentFilter");

const test = require("node:test");

const assert = require("node:assert/strict");

// mergeWithTranscript is pure, but diarization.js pulls in helpers that reach
// for electron at load time. Stub the pieces they touch so the merge rules can
// be exercised outside Electron.
require.cache[require.resolve("electron")] = {
  exports: {
    app: {
      getPath: () => "/tmp",
      getAppPath: () => process.cwd(),
      isPackaged: false,
    },
    net: {},
  },
};

const DiarizationManager = require("../../src/helpers/diarization.js");

const systemSegment = (timestamp, text) => ({ source: "system", timestamp, text });

const micSegment = (timestamp, text) => ({ source: "mic", timestamp, text });

test("an unaligned row gains the utterance's real word timings and exact audio span", () => {
  const manager = new DiarizationManager();
  const [row] = manager.mergeWithTranscript(
    [
      {
        id: "turn-1",
        ...systemSegment(9, "hello there"),
        wordTimings: [
          { word: "hello", start: 10.1, end: 10.4 },
          { word: "there", start: 10.55, end: 10.9 },
        ],
      },
    ],
    [{ start: 9, end: 12, speaker: "speaker_00" }],
    { recordingId: 7, audioStartOffsetSeconds: 2 }
  );
  assert.deepEqual(row.wordTimings, [
    { word: "hello", start: 10.1, end: 10.4 },
    { word: "there", start: 10.55, end: 10.9 },
  ]);
  assert.deepEqual(row.audioSpan, {
    recordingId: 7,
    trackId: "system",
    startSample: 290400,
    endSample: 309600,
  });
});

test("genuine simultaneous voices are refused and marked for review", () => {
  const manager = new DiarizationManager();
  const [row] = manager.mergeWithTranscript(
    [
      {
        id: "cross-talk",
        ...systemSegment(10, "both of you"),
        wordTimings: [
          { word: "both", start: 10, end: 10.2 },
          { word: "of", start: 10.2, end: 10.35 },
          { word: "you", start: 10.35, end: 10.6 },
        ],
      },
    ],
    [
      { start: 9.9, end: 10.7, speaker: "speaker_00" },
      { start: 10.1, end: 10.65, speaker: "speaker_01" },
    ],
    { recordingId: 7 }
  );
  assert.equal(row.speakerName, undefined);
  assert.equal(row.speakerIsPlaceholder, true);
  assert.equal(row.uncertainty?.reason, "overlapping_speech");
  assert.deepEqual(row.audioSpan, {
    recordingId: 7,
    trackId: "system",
    startSample: 240000,
    endSample: 254400,
  });
});

test("unaligned overlapping diarization intervals refuse a name", () => {
  const manager = new DiarizationManager();
  const [row] = manager.mergeWithTranscript(
    [{ id: "approximate", ...systemSegment(10, "both speaking") }],
    [
      { start: 10, end: 12, speaker: "speaker_00" },
      { start: 10.4, end: 11.4, speaker: "speaker_01" },
    ]
  );
  assert.equal(row.speakerName, undefined);
  assert.equal(row.speakerIsPlaceholder, true);
  assert.equal(row.uncertainty?.reason, "overlapping_speech");
});

test("explicit locked Unknown survives final diarization untouched", () => {
  const manager = new DiarizationManager();
  const [row] = manager.mergeWithTranscript(
    [
      {
        id: "locked",
        ...systemSegment(10, "who knows"),
        speaker: "speaker_live",
        speakerLocked: true,
        speakerLockSource: "user",
        speakerStatus: "locked",
        speakerIsPlaceholder: true,
        unknownNumber: 4,
      },
    ],
    [{ start: 10, end: 12, speaker: "speaker_00" }]
  );
  assert.equal(row.speaker, "speaker_live");
  assert.equal(row.speakerIsPlaceholder, true);
  assert.equal(row.unknownNumber, 4);
  assert.equal(row.speakerLocked, true);
});

test("an aligned row crossing a speaker handoff splits at a word boundary", () => {
  const manager = new DiarizationManager();
  const input = [
    {
      id: "turn-1",
      ...systemSegment(1, "hello there thanks"),
      wordTimings: [
        { word: "hello", start: 1, end: 1.4 },
        { word: "there", start: 1.5, end: 1.8 },
        { word: "thanks", start: 2.2, end: 2.6 },
      ],
    },
  ];
  const diarized = [
    { start: 0.8, end: 2, speaker: "speaker_00" },
    { start: 2, end: 3, speaker: "speaker_01" },
  ];
  const first = manager.mergeWithTranscript(input, diarized, { recordingId: 7 });
  const second = manager.mergeWithTranscript(input, diarized, { recordingId: 7 });
  assert.equal(first.length, 2);
  assert.deepEqual(
    first.map((row) => row.text),
    ["hello there", "thanks"]
  );
  assert.equal(first[0].id, "turn-1");
  assert.equal(first[1].id, second[1].id);
  assert.deepEqual(
    first.map((row) => row.speaker),
    ["speaker_0", "speaker_1"]
  );
  assert.deepEqual(
    first.map((row) => [row.audioSpan.startSample, row.audioSpan.endSample]),
    [
      [24000, 43200],
      [52800, 62400],
    ]
  );
});

test("the mic track keeps its own recording offset when system audio is diarized", () => {
  const manager = new DiarizationManager();
  const [mic] = manager.mergeWithTranscript(
    [
      {
        id: "mic-1",
        ...micSegment(10, "hello"),
        wordTimings: [{ word: "hello", start: 1, end: 1.5 }],
      },
    ],
    [{ start: 0, end: 2, speaker: "speaker_00" }],
    {
      diarizedSource: "system",
      recordingId: 7,
      audioStartOffsets: { mic: 5, system: 2 },
    }
  );
  assert.deepEqual(mic.audioSpan, {
    recordingId: 7,
    trackId: "mic",
    startSample: 144000,
    endSample: 156000,
  });
});

test("a segment between clusters takes the nearest cluster, not the first", () => {
  const manager = new DiarizationManager();

  // Midpoint 51.25s: 46.25s past speaker_0, 8.75s before speaker_1.
  const merged = manager.mergeWithTranscript(
    [systemSegment(50, "so where did we land on pricing")],
    [
      { start: 0, end: 5, speaker: "speaker_0" },
      { start: 60, end: 70, speaker: "speaker_1" },
    ]
  );

  assert.equal(merged[0].speaker, "speaker_1");
});

test("a segment past the last cluster belongs to that cluster", () => {
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [systemSegment(100, "one last thing before we wrap")],
    [
      { start: 0, end: 5, speaker: "speaker_0" },
      { start: 60, end: 70, speaker: "speaker_1" },
    ]
  );

  assert.equal(merged[0].speaker, "speaker_1");
});

test("the largest overlapping cluster still wins over the nearest one", () => {
  const manager = new DiarizationManager();

  // The segment spans 50s–52.5s. speaker_0 overlaps 0.5s and starts exactly at
  // the segment, so it is both the first cluster and a zero-distance match;
  // speaker_1 overlaps 2s and must win on overlap.
  const merged = manager.mergeWithTranscript(
    [systemSegment(50, "that matches what I saw")],
    [
      { start: 50, end: 50.5, speaker: "speaker_0" },
      { start: 50.5, end: 53, speaker: "speaker_1" },
    ]
  );

  assert.equal(merged[0].speaker, "speaker_1");
});

test("mic segments stay provisional and survive an empty diarization run", () => {
  const manager = new DiarizationManager();

  const withClusters = manager.mergeWithTranscript(
    [{ source: "mic", timestamp: 1, text: "morning" }],
    [{ start: 0, end: 5, speaker: "speaker_0" }]
  );
  assert.equal(withClusters[0].speaker, "speaker_mic");
  assert.equal(withClusters[0].speakerStatus, "provisional");
  assert.notEqual(withClusters[0].speakerName, "You");

  const withoutClusters = manager.mergeWithTranscript([systemSegment(1, "morning")], []);
  assert.equal(withoutClusters[0].speaker, undefined);
});

test("mic segments are not confirmed as the owner under system diarization", () => {
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [micSegment(1, "morning")],
    [{ start: 0, end: 5, speaker: "speaker_0" }],
    { diarizedSource: "system" }
  );

  assert.equal(merged[0].speaker, "speaker_mic");
  assert.equal(merged[0].speakerStatus, "provisional");
});

test("mic mode assigns mic segments to clusters by overlap and nearest distance", () => {
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [
      micSegment(1, "so what did everyone think of the draft"),
      // Midpoint 51.25s: 46.25s past speaker_00, 8.75s before speaker_01.
      micSegment(50, "honestly the second section needs work"),
    ],
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 60, end: 70, speaker: "speaker_01" },
    ],
    { diarizedSource: "mic" }
  );

  assert.equal(merged[0].speaker, "speaker_0");
  assert.equal(merged[1].speaker, "speaker_1");
});

test("mic mode with a single cluster leaves the mic identity unconfirmed", () => {
  // A room can contain several people even if the diarizer finds one cluster.
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [micSegment(1, "hello can you hear me"), micSegment(30, "okay I will follow up by email")],
    [{ start: 0, end: 40, speaker: "speaker_00" }],
    { diarizedSource: "mic" }
  );

  assert.equal(merged[0].speaker, "speaker_0");
  assert.equal(merged[1].speaker, "speaker_0");
  assert.notEqual(merged[0].speakerName, "You");
});

test("mic mode leaves system segments unlabeled", () => {
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [systemSegment(1, "notification ding"), micSegment(2, "as I was saying")],
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 10, end: 20, speaker: "speaker_01" },
    ],
    { diarizedSource: "mic" }
  );

  assert.equal(merged[0].speaker, undefined);
  assert.equal(merged[1].speaker, "speaker_0");
});

test("mic mode still dedupes bleed-flagged mic echoes of system text first", () => {
  const manager = new DiarizationManager();

  const { kept } = manager.splitMicEchoDuplicates([
    systemSegment(10, "the quarterly revenue forecast slipped again"),
    {
      ...micSegment(10.5, "the quarterly revenue forecast slipped again"),
      likelyRenderBleed: true,
    },
  ]);
  const merged = manager.mergeWithTranscript(
    kept,
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 10, end: 20, speaker: "speaker_01" },
    ],
    { diarizedSource: "mic" }
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].source, "system");
});

test("a resumed session's clusters are numbered from its speaker index base", () => {
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [systemSegment(1, "picking this back up"), systemSegment(11, "sounds good")],
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 10, end: 15, speaker: "speaker_01" },
    ],
    { speakerIndexBase: 3 }
  );

  assert.deepEqual(
    merged.map((segment) => segment.speaker),
    ["speaker_3", "speaker_4"]
  );
});

test("overflow diarizer clusters stay separate instead of folding into the largest", () => {
  const manager = new DiarizationManager();
  const merged = manager.mergeWithTranscript(
    [systemSegment(1, "first"), systemSegment(11, "second"), systemSegment(21, "third")],
    [
      { start: 0, end: 9, speaker: "speaker_00" },
      { start: 10, end: 12, speaker: "speaker_01" },
      { start: 20, end: 22, speaker: "speaker_02" },
    ]
  );
  assert.deepEqual(
    merged.map((segment) => segment.speaker),
    ["speaker_0", "speaker_1", "speaker_2"]
  );
});

test("short audio remains provisional after transcript merge", () => {
  const manager = new DiarizationManager();
  const [row] = manager.mergeWithTranscript(
    [{ id: "row-1", ...systemSegment(1, "yes"), speakerName: "Live" }],
    [{ start: 1, end: 1.5, speaker: "speaker_00" }]
  );
  assert.equal(row.speakerName, undefined);
  assert.equal(row.speakerStatus, "provisional");
  assert.equal(row.speakerIsPlaceholder, true);
  assert.deepEqual(row.uncertainty, { reason: "too_short" });
  assert.equal(row.speakerAssessmentAvailable, true);
});

const { localBufferEntry, describeLocalChunk } = require("../../src/helpers/meetingLocalChunk.js");

const {
  pickSpeakerForRange,
  pickIdentificationForPoint,
} = require("../../src/helpers/speakerRangeMatch");

const { applyConfirmedSpeaker } = require("../../src/helpers/speakerAssignmentPolicy");

const rangedDiarization = [
  { speaker: "speaker_00", start: 0, end: 5 },
  { speaker: "speaker_01", start: 5, end: 10 },
];

test("a ranged row takes the speaker of its own audio", () => {
  const manager = new DiarizationManager();
  const merged = manager.mergeWithTranscript(
    [
      { text: "first", source: "system", timestamp: 0.2, endTimestamp: 4.8 },
      { text: "second", source: "system", timestamp: 5.1, endTimestamp: 9.7 },
    ],
    rangedDiarization
  );

  assert.deepEqual(
    merged.map((row) => row.speaker),
    ["speaker_0", "speaker_1"]
  );
});

test("a ranged row spanning two speakers takes the one covering more of it", () => {
  const manager = new DiarizationManager();
  const merged = manager.mergeWithTranscript(
    [{ text: "long", source: "system", timestamp: 3, endTimestamp: 9 }],
    rangedDiarization
  );

  assert.equal(merged[0].speaker, "speaker_1");
});

function meetingRowsHarness({ holdMic = false } = {}) {
  const segments = [];
  const sent = [];
  const pending = [];
  let now = MEETING_START_MS;
  let decodedText = "";
  const win = {
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
  };
  const context = {
    Buffer,
    require,
    textLength: require("../../src/helpers/logRedaction").textLength,
    meetingNoteId: null,
    meetingLocalCapture: { mic: {}, system: {} },
    liveSpeakerIdentifier: { activeRunId: "test" },
    speakerScope: require("../../src/helpers/noteSpeakerScope"),
    applyProvisionalSpeaker: require("../../src/helpers/speakerAssignmentPolicy")
      .applyProvisionalSpeaker,
    applySuggestedSpeaker: require("../../src/helpers/speakerAssignmentPolicy")
      .applySuggestedSpeaker,
    canAutoRelabelSpeaker: require("../../src/helpers/speakerAssignmentPolicy")
      .canAutoRelabelSpeaker,
    DeepgramStreaming,
    Date: { now: () => now },
    meetingDiarizationSegments: segments,
    meetingLiveIdentifications: [],
    pickSpeakerForRange,
    pickIdentificationForPoint,
    applyConfirmedSpeaker,
    meetingLocalTranscript: "",
    meetingLocalMode: false,
    meetingLocalBuffers: { mic: [], system: [] },
    meetingLocalWin: win,
    meetingLocalProvider: "nvidia",
    meetingLocalModel: "parakeet",
    meetingLocalLanguage: "en",
    meetingConnectionOptions: { language: "en" },
    fragmentFilterLanguages,
    isWrongScriptFragment,
    LOCAL_MEETING_CHUNK_INTERVAL_MS: 5000,
    LOCAL_RISKY_MIC_SEGMENT_HOLDBACK_MS: 6000,
    STREAMING_RISKY_MIC_SEGMENT_HOLDBACK_MS: 3000,
    _audioFeaturePolicy: { activeFailure: () => null },
    parakeetManager: {
      transcribeLocalParakeet: async () => ({ success: true, text: decodedText }),
    },
    describeLocalChunk,
    downsample24kTo16k: (buffer) => buffer,
    pcm16ToWav: (buffer) => buffer,
    computeChunkStats: () => ({ rms: 0.2, peak: 0.5, sampleCount: 80000 }),
    resolveMicChunkAction: () => ({ action: "send" }),
    isSherpaLocalProvider: () => true,
    isLocalModelPolicyRefusal: () => false,
    assertMeetingAllowed() {},
    debugLogger: { debug() {}, error() {} },
    shouldSuppressMicTranscriptSegment: () => ({ suppress: false }),
    shouldSkipDuplicateMicSegment: () => false,
    hasRiskyMicDuplicateProfile: () => holdMic,
    queuePendingMicFinal: (entry) => pending.push(entry),
    removePendingMicFinalsFor: () => [],
    removeRacingMicEntriesFor: () => [],
  };
  vm.createContext(context);
  vm.runInContext(
    `
    ${meetingSection("const appendMeetingLocalTranscript =", "function flushPendingMicFinals(")}
    ${meetingSection("const transcribeLocalMeetingChunk =", "const transcribeAllLocalBuffers =")}
    ${meetingSection("const attachMeetingStreamingHandlers =", "const resetMeetingReconnectAudio =")}
    globalThis.transcribeLocal = transcribeLocalMeetingChunk;
    globalThis.attachStreaming = attachMeetingStreamingHandlers;
    `,
    context
  );
  return {
    segments,
    sent,
    transcribe: async (source, text, seconds) => {
      context.meetingLocalMode = true;
      now = MEETING_START_MS + seconds * 1000;
      decodedText = text;
      // Batches are consecutive 5 s spans and a decode finishes a little after its
      // batch ends, so the batch that `seconds` completes is the one before it.
      const batchStartSeconds = (Math.floor(seconds / 5) - 1) * 5;
      context.meetingLocalBuffers[source] = [
        localBufferEntry(Buffer.alloc(24000 * 2 * 5), {
          capturedAt: MEETING_START_MS + batchStartSeconds * 1000,
        }),
      ];
      await context.transcribeLocal(source);
    },
    attach: (streaming, source) => context.attachStreaming(streaming, win, source),
    release: () => {
      now = MEETING_START_MS + 20000;
      for (const entry of pending.splice(0)) entry.emit();
    },
  };
}

for (const source of ["system", "mic"]) {
  const held = source === "mic";
  test(`local ${held ? "held mic" : "system"} rows keep the speaker from their own audio`, async () => {
    const harness = meetingRowsHarness({ holdMic: held });
    await harness.transcribe(source, "Good morning.", 5.1);
    await harness.transcribe(source, "Morning. Shall we discuss the budget today?", 10.1);
    if (held) assert.equal(harness.segments.length, 0);
    harness.release();

    const expectedRows = [
      { source, timestamp: 0, endTimestamp: 5, text: "Good morning." },
      {
        source,
        timestamp: 5,
        endTimestamp: 10,
        text: "Morning. Shall we discuss the budget today?",
      },
    ];
    const rows = normalizedMeetingRows(harness.segments);
    assert.deepEqual(rowContents(rows), expectedRows);
    const sentFinals = harness.sent.filter(({ payload }) => payload.type === "final");
    assert.deepEqual(
      rowContents(normalizedMeetingRows(sentFinals.map(({ payload }) => payload))),
      expectedRows
    );

    // Rows carry their audio's range, not their decode time. The reply's audio
    // [5, 10] overlaps speaker_0 for 3.8 s and speaker_1 for 1.2 s.
    const merged = new DiarizationManager().mergeWithTranscript(
      rows,
      [
        { start: 4, end: 5, speaker: "speaker_0" },
        { start: 5, end: 6.2, speaker: "speaker_1" },
        { start: 6.2, end: 10, speaker: "speaker_0" },
      ],
      { diarizedSource: source }
    );
    assert.deepEqual(rowContents(merged), expectedRows);
    assert.deepEqual(
      merged.map((segment) => segment.speaker),
      ["speaker_0", "speaker_0"]
    );
  });

  test(`Deepgram ${held ? "held mic" : "system"} rows retain speech after leading silence`, () => {
    const harness = meetingRowsHarness({ holdMic: held });
    const streaming = new DeepgramStreaming();
    streaming.sessionStartedAt = MEETING_START_MS;
    harness.attach(streaming, source);
    streaming.handleMessage(
      JSON.stringify({
        type: "Results",
        start: 10,
        duration: 4.6,
        is_final: true,
        speech_final: true,
        channel: {
          alternatives: [{ transcript: "Yes.", words: [{ word: "yes", start: 14, end: 14.5 }] }],
        },
      })
    );
    streaming.handleMessage(
      JSON.stringify({
        type: "Results",
        start: 14.6,
        duration: 3.4,
        is_final: true,
        speech_final: true,
        channel: {
          alternatives: [
            {
              transcript: "Let us get started.",
              words: [
                { word: "let", start: 15, end: 15.2 },
                { word: "us", start: 15.3, end: 15.5 },
                { word: "get", start: 15.6, end: 16 },
                { word: "started", start: 16.1, end: 17 },
              ],
            },
          ],
        },
      })
    );
    if (held) assert.equal(harness.segments.length, 0);
    harness.release();

    const expectedRows = [
      { source, timestamp: 10, text: "Yes." },
      { source, timestamp: 14.6, text: "Let us get started." },
    ];
    const rows = normalizedMeetingRows(harness.segments);
    assert.deepEqual(rowContents(rows), expectedRows);
    const sentFinals = harness.sent.filter(({ payload }) => payload.type === "final");
    assert.deepEqual(
      rowContents(normalizedMeetingRows(sentFinals.map(({ payload }) => payload))),
      expectedRows
    );
    const merged = new DiarizationManager().mergeWithTranscript(
      rows,
      [
        { start: 7, end: 10, speaker: "speaker_0" },
        { start: 14, end: 14.5, speaker: "speaker_1" },
        { start: 15, end: 18, speaker: "speaker_2" },
      ],
      { diarizedSource: source }
    );
    assert.deepEqual(rowContents(merged), expectedRows);
    assert.deepEqual(
      merged.map((segment) => segment.speaker),
      ["speaker_1", "speaker_2"]
    );
  });
}
