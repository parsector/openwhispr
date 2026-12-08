const similarToVoiceA = (similarity) =>
  unit([similarity, Math.sqrt(1 - similarity * similarity), 0]);

const test = require("node:test");

const assert = require("node:assert/strict");

const Module = require("node:module");

const { downsample24kTo16k, pcm16ToFloat32 } = require("../../src/utils/audioUtils");

const identifierModulePath = require.resolve("../../src/helpers/liveSpeakerIdentifier");

const originalLoad = Module._load;

function cosineSimilarity(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

function loadIdentifier(options = {}) {
  delete require.cache[identifierModulePath];
  const warnings = [];
  const interceptsOrt = "ort" in options;

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "./debugLogger") {
      return {
        info() {},
        warn(message, data) {
          warnings.push({ message, data });
        },
        debug() {},
        error() {},
      };
    }
    if (request === "./speakerEmbeddings") {
      return {
        MAX_EMBEDDING_SECONDS: 8,
        isAvailable: () => true,
        cosineSimilarity,
        extractEmbeddingFromSamples: options.extractEmbeddingFromSamples || (async () => null),
      };
    }
    if (interceptsOrt && request === "onnxruntime-node") {
      return options.ort();
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const restore = () => {
    Module._load = originalLoad;
  };

  try {
    const { LiveSpeakerIdentifier } = require(identifierModulePath);
    return { LiveSpeakerIdentifier, warnings, restore };
  } finally {
    // The ort hook must outlive module load: the identifier requires
    // onnxruntime-node lazily, from inside the test body.
    if (!interceptsOrt) restore();
  }
}

const unit = (values) => {
  const norm = Math.sqrt(values.reduce((sum, v) => sum + v * v, 0));
  return new Float32Array(values.map((v) => v / norm));
};

const voiceA = unit([1, 0, 0]);

const voiceB = unit([0, 1, 0]);

// ~0.7 similar to both A and B: without a clear margin it must stay separate.
const ambiguousVoice = unit([0.7, 0.7, 0.14]);

const sameVoice = unit([0.98, 0.2, 0]);

const voiceC = unit([0.05, 0.05, 0.99]);

test("mic-only captured speech identifies a graduated voice in the mic cohort", async (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({
    extractEmbeddingFromSamples: async () => voiceA,
    ort: () => ({
      InferenceSession: { create: async () => ({ inputNames: [], outputNames: [] }) },
    }),
  });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);
  const rows = [1, 2, 3].map((number) => ({
    source: "mic",
    speakerName: `Unknown speaker ${number}`,
  }));
  identifier._getVadProbability = async () => 1;
  assert.equal(
    await identifier.start({
      getSpeakerProfiles: () => [
        { id: 1, display_name: "Alex", embedding: voiceA, voice_usable: 1 },
      ],
      getSpeakerScope: () => ({
        noteId: 42,
        source: "note",
        revision: "alex",
        roster: [{ email: "alex@example.com" }],
        eligibleProfileIds: [1],
      }),
      onSpeakerIdentified: (result) => {
        for (const row of rows)
          if (result.cohort === row.source && result.displayName)
            row.speakerName = result.displayName;
      },
    }),
    true
  );
  await identifier.feedAudio(Buffer.alloc(24000 * 2 * 4, 1), "mic");
  assert.deepEqual(
    rows.map((row) => row.speakerName),
    ["Alex", "Alex", "Alex"]
  );
  assert.equal(identifier.transientCohorts.get("speaker_0"), "mic");
  await identifier.stop();
});

test("interleaved mic and system capture keeps separate clocks and clusters", async (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({
    extractEmbeddingFromSamples: async () => voiceA,
    ort: () => ({
      InferenceSession: { create: async () => ({ inputNames: [], outputNames: [] }) },
    }),
  });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);
  identifier._getVadProbability = async () => 1;
  const events = [];
  await identifier.start({
    getSpeakerProfiles: () => [{ id: 1, display_name: "Alex", embedding: voiceA, voice_usable: 1 }],
    getSpeakerScope: () => ({
      noteId: 42,
      source: "note",
      revision: "alex",
      roster: [{ email: "alex@example.com" }],
      eligibleProfileIds: [1],
    }),
    onSpeakerIdentified: (event) => events.push(event),
  });
  const chunk = Buffer.alloc(24000 * 2 * 2, 1);
  await identifier.feedAudio(chunk, "mic");
  await identifier.feedAudio(chunk, "system");
  await identifier.feedAudio(chunk, "mic");
  await identifier.feedAudio(chunk, "system");
  const mic = events.find((event) => event.cohort === "mic");
  const system = events.find((event) => event.cohort === "system");
  assert.equal(mic.displayName, "Alex");
  assert.equal(system.displayName, "Alex");
  assert.notEqual(mic.speakerId, system.speakerId);
  assert.equal(identifier.transientCohorts.get(mic.speakerId), "mic");
  assert.equal(identifier.transientCohorts.get(system.speakerId), "system");
  assert.ok(mic.endTime <= 2.5 && system.endTime <= 2.5, "each clock counts only its own track");
  await identifier.stop();
});

function seedMergedSession(identifier) {
  identifier.setMaxSpeakers(3);
  identifier._assignSpeakerId(voiceA);
  identifier._assignSpeakerId(voiceB);
  identifier._assignSpeakerId(sameVoice);
  const merges = identifier._performRecluster();
  assert.equal(merges.length, 1, "expected the ambiguous cluster to merge away");
  return merges[0];
}

test("new voice after a recluster merge gets a fresh id — freed ids are never reused", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  const merge = seedMergedSession(identifier);
  assert.equal(merge.remove, "speaker_2");

  // Durable state (note speaker mappings, NoteEditor's name map) may still
  // reference the retired id, so recycling it would let a new voice inherit
  // the previous person's identity.
  const resolved = identifier._resolveSpeakerForEmbedding(voiceC, { updateCentroid: true });
  assert.equal(resolved.speakerId, "speaker_3", "ids must stay monotonic within a meeting");
});

test("manual identification sticks for a voice that appeared after a merge", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  seedMergedSession(identifier);
  const resolved = identifier._resolveSpeakerForEmbedding(voiceC, { updateCentroid: true });

  // With no remapper layer, the id the transcript shows IS the cluster id, so
  // naming it must reach the right cluster.
  const mapped = identifier.mapSpeaker(resolved.speakerId, 42, "Carol", 7);
  assert.equal(mapped, true, "mapSpeaker must recognize the id shown in the transcript");

  const embedding = identifier.getSpeakerEmbedding(resolved.speakerId);
  assert.ok(embedding, "profile persistence needs the cluster embedding");

  const again = identifier._resolveSpeakerForEmbedding(voiceC, { updateCentroid: true });
  assert.equal(again.displayName, "Carol", "the manual name must carry to later speech");
});

test("stop() state keys match the resolved speaker ids", async () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  seedMergedSession(identifier);
  identifier._resolveSpeakerForEmbedding(voiceC, { updateCentroid: true });

  const state = identifier.getTransientState();
  assert.deepEqual(
    Object.keys(state).sort(),
    ["speaker_0", "speaker_1", "speaker_3"],
    "post-meeting reconciliation looks mappings up by these keys"
  );
});

test("mapSpeaker on an unknown id fails loudly during a live session", () => {
  const { LiveSpeakerIdentifier, warnings } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  identifier.setMaxSpeakers(3);
  identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  identifier.running = true;

  const mapped = identifier.mapSpeaker("speaker_9", 1, "Alice", null);
  assert.equal(mapped, false);
  const warning = warnings.find((w) => /speaker/i.test(w.message));
  assert.ok(warning, "a dropped manual identification must leave a trace in the logs");
  assert.ok(
    !JSON.stringify(warning.data ?? {}).includes("Alice"),
    "the participant's name must not be written to the logs"
  );
});

// Labeling a speaker in a past note, or editing that note's participants, routes
// through mapSpeaker with no live session and no transient clusters. Nothing was
// dropped, so warning there would put noise in every user's production log file.
test("mapSpeaker stays quiet when no session is running", () => {
  const { LiveSpeakerIdentifier, warnings } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  assert.equal(identifier.mapSpeaker("speaker_0", 1, "Alice", 42), false);
  assert.deepEqual(warnings, []);
});

// Plant two clusters from the same voice; resolution would match them immediately.
function seedSimilarIdentifiedPair(identifier) {
  identifier.setMaxSpeakers(3);
  identifier._assignSpeakerId(voiceA);
  identifier._assignSpeakerId(sameVoice);
}

test("live reclustering leaves an ambiguous extra voice distinct", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier._assignSpeakerId(voiceA);
  identifier._assignSpeakerId(voiceB);
  identifier._assignSpeakerId(ambiguousVoice);
  assert.deepEqual(identifier._performRecluster(), []);
  assert.equal(identifier.transientEmbeddings.size, 3);
});

test("clusters mapped to different profiles never merge on similarity alone", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  seedSimilarIdentifiedPair(identifier);
  assert.equal(identifier.mapSpeaker("speaker_0", 1, "Alice", null), true);
  assert.equal(identifier.mapSpeaker("speaker_1", 2, "Bob", null), true);

  const merges = identifier._performRecluster();
  assert.deepEqual(merges, [], "two confirmed-distinct people must not be merged");
  assert.ok(identifier.getSpeakerEmbedding("speaker_1"), "Bob's cluster must survive");
});

for (const change of ["revision only", "participant removed"]) {
  test(`roster ${change} cannot merge acoustically distinct automatic profile assignments`, () => {
    const { LiveSpeakerIdentifier } = loadIdentifier();
    const identifier = new LiveSpeakerIdentifier();
    seedSimilarIdentifiedPair(identifier);
    let scope = { noteId: 42, revision: "before", eligibleProfileIds: [1, 2] };
    identifier.getSpeakerScope = () => scope;
    for (const [speakerId, profileId, displayName] of [
      ["speaker_0", 1, "Alice"],
      ["speaker_1", 2, "Bob"],
    ])
      identifier.mapSpeaker(speakerId, profileId, displayName, 42, {
        ...scope,
        acceptedProfileId: profileId,
        rejectionReason: null,
      });
    assert.deepEqual(identifier._performRecluster(), []);
    scope = {
      ...scope,
      revision: "after",
      eligibleProfileIds: change === "participant removed" ? [1] : [1, 2],
    };
    assert.equal(identifier.getTransientState().speaker_1.displayName, null);
    assert.deepEqual(
      identifier._performRecluster(),
      [],
      "a naming veto must not alter the acoustic partition"
    );
    assert.equal(identifier.transientEmbeddings.size, 2);
    assert.equal(identifier._findTransientSpeakerForProfile(2), "speaker_1");
    assert.equal(identifier._resolveSpeakerForEmbedding(sameVoice).displayName, null);
  });
}

test("an outsider acoustic winner retains profile-to-cluster reuse without exposing its name", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.getSpeakerProfiles = () => [
    { id: 3, display_name: "Outsider", embedding: voiceA, voice_usable: 1 },
  ];
  identifier.getSpeakerScope = () => ({
    noteId: 42,
    revision: "restricted",
    eligibleProfileIds: [1],
  });
  const first = identifier._resolveSpeakerForEmbedding(voiceA);
  assert.equal(first.displayName, null);
  assert.equal(identifier.getTransientState()[first.speakerId].profileId, null);
  assert.equal(identifier._findTransientSpeakerForProfile(3), first.speakerId);
  const repeated = identifier._resolveSpeakerForEmbedding(voiceA);
  assert.equal(repeated.speakerId, first.speakerId);
  assert.equal(repeated.displayName, null);
});

function routingAnchorFixture({ outsideInitially = false } = {}) {
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => unit([0.02, 1, 0]),
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier._resetMeetingState();
  const profile = {
    id: 1,
    display_name: "Alice",
    voice_usable: 1,
    embedding: Buffer.from(voiceA.buffer),
  };
  let scope = { noteId: 42, revision: "before", eligibleProfileIds: outsideInitially ? [2] : [1] };
  identifier.running = true;
  identifier.activeRunId = "anchor-routing";
  identifier.getSpeakerProfiles = () => [profile];
  identifier.getSpeakerScope = () => scope;
  const voice = unit([0.8, 0.6, 0]);
  identifier._assignSpeakerId(voice, 16000 * 4);
  identifier._updateCentroid("speaker_0", voice, 16000 * 4);
  if (!outsideInitially)
    identifier.mapSpeaker("speaker_0", profile.id, profile.display_name, 42, {
      ...scope,
      acceptedProfileId: profile.id,
      rejectionReason: null,
    });
  const activate = () =>
    identifier.activateAnchor({
      speakerId: "speaker_0",
      profileId: profile.id,
      rows: [{ id: "r", source: "system" }],
      runId: identifier.activeRunId,
      noteId: 42,
    });
  return {
    identifier,
    profile,
    activate,
    withdraw() {
      scope = { ...scope, revision: "withdrawn", eligibleProfileIds: [2] };
      identifier.revalidateAnchors();
    },
  };
}

for (const producer of ["active", "final"]) {
  test(`approved invited anchor ${producer} callback carries automatic evidence and withdrawal carries no name`, async () => {
    const f = routingAnchorFixture();
    assert.equal(f.activate().state, "active");
    f.identifier.mapSpeaker("speaker_0", f.profile.id, "Alice", 42);
    const events = [];
    f.identifier.onSpeakerIdentified = (event) => events.push(event);
    const emit = async () => {
      f.identifier.activeCohort = "system";
      f.identifier.speechChunks = [new Float32Array(16000 * 4)];
      f.identifier.speechVoicedSamples = f.identifier.speechChunks.reduce(
        (sum, chunk) => sum + chunk.length,
        0
      );
      f.identifier.segmentEndSample = 16000 * 4;
      if (producer === "active") await f.identifier._identifyActiveSpeechSegment(true);
      else await f.identifier._finalizeSpeechSegment();
    };
    await emit();
    assert.equal(events.at(-1).displayName, "Alice");
    assert.equal(events.at(-1).speakerDecision?.acceptedProfileId, f.profile.id);
    assert.equal(events.at(-1).speakerDecision?.path, "live_anchor");
    f.withdraw();
    await emit();
    assert.equal(events.at(-1).displayName, null);
    assert.equal(events.at(-1).speakerDecision?.acceptedProfileId, null);
    assert.equal(f.identifier.getAnchorState("speaker_0"), null);
  });
}

for (const initiallyOutside of [false, true]) {
  test(`roster ${initiallyOutside ? "activation veto" : "withdrawal"} retires naming without changing acoustic anchor routing`, () => {
    const baseline = routingAnchorFixture();
    const scoped = routingAnchorFixture({ outsideInitially: initiallyOutside });
    assert.equal(baseline.activate().state, "active");
    assert.equal(scoped.activate().state, initiallyOutside ? "refused" : "active");
    if (!initiallyOutside) scoped.withdraw();
    assert.equal(scoped.identifier.getAnchorState("speaker_0"), null);
    assert.equal(scoped.identifier.hasActiveAnchor(42, "anchor-routing"), false);
    const probe = unit([0.02, 1, 0]);
    const before = baseline.identifier._resolveSpeakerForEmbedding(probe, {
      updateCentroid: true,
      voicedSamples: 16000,
    });
    const after = scoped.identifier._resolveSpeakerForEmbedding(probe, {
      updateCentroid: true,
      voicedSamples: 16000,
    });
    assert.deepEqual(
      { speakerId: after.speakerId, uncertainty: after.uncertainty },
      { speakerId: before.speakerId, uncertainty: before.uncertainty }
    );
    assert.equal(after.displayName, null);
    assert.deepEqual(
      [...scoped.identifier.transientCounts],
      [...baseline.identifier.transientCounts]
    );
    assert.deepEqual(
      [...scoped.identifier.transientEmbeddings],
      [...baseline.identifier.transientEmbeddings]
    );
  });
}

for (const reason of [
  "correction",
  "undo",
  "reset",
  "clear_voice",
  "delete",
  "approval",
  "embedding",
  "merge",
  "stop",
]) {
  test(`${reason} invalidates private routing after its naming anchor retires`, async () => {
    const f = routingAnchorFixture();
    assert.equal(f.activate().state, "active");
    f.withdraw();
    if (reason === "correction") f.identifier.invalidateAnchor("speaker_0");
    else if (reason === "undo") f.identifier.unmapSpeaker("speaker_0", 42);
    else if (reason === "approval") f.profile.voice_usable = 0;
    else if (reason === "embedding") f.profile.embedding = Buffer.alloc(f.profile.embedding.length);
    else if (reason === "merge") {
      f.identifier._assignSpeakerId(unit([0.81, 0.59, 0]));
      assert.equal(f.identifier._performRecluster().length, 1);
    } else if (reason === "stop") await f.identifier.stop();
    else f.identifier.reconcilePeopleMutation({ type: reason, profileId: f.profile.id });
    f.identifier.revalidateAnchors();
    assert.equal(f.identifier.acousticAnchors.size, 0);
    assert.equal(f.identifier.getAnchorState("speaker_0"), null);
  });
}

for (const type of ["clear_voice", "delete", "reset"]) {
  test(`${type} retires decision and human caches for removed live clusters`, () => {
    const { LiveSpeakerIdentifier } = loadIdentifier();
    const identifier = new LiveSpeakerIdentifier();
    const scope = { noteId: 42, revision: "current", eligibleProfileIds: [1, 2] };
    identifier.getSpeakerScope = () => scope;
    const sibling = identifier._assignSpeakerId(voiceB);
    const siblingDecision = { ...scope, acceptedProfileId: 2, rejectionReason: null };
    identifier.mapSpeaker(sibling, 2, "Bob", 42, siblingDecision);
    identifier.mapSpeaker(sibling, 2, "Human Bob", 42);
    for (let i = 0; i < 20; i++) {
      const speakerId = identifier._assignSpeakerId(voiceA);
      identifier.mapSpeaker(speakerId, 1, "Alice", 42, {
        ...scope,
        decisionId: `retired-${i}`,
        acceptedProfileId: 1,
        rejectionReason: null,
      });
      identifier.mapSpeaker(speakerId, 1, "Human Alice", 42);
      assert.equal(identifier.transientDecisions.has(speakerId), true);
      assert.equal(identifier.humanClusters.has(speakerId), true);
      identifier.reconcilePeopleMutation({ type, profileId: 1 });
      assert.equal(identifier.transientDecisions.has(speakerId), false);
      assert.equal(identifier.humanClusters.has(speakerId), false);
      assert.equal(identifier.transientAcousticIdentities.has(speakerId), false);
      assert.equal(identifier.transientEmbeddings.has(speakerId), false);
    }
    assert.equal(identifier.transientDecisions.size, type === "clear_voice" ? 0 : 1);
    assert.equal(identifier.humanClusters.size, type === "clear_voice" ? 0 : 1);
    if (type !== "clear_voice")
      assert.equal(identifier.transientDecisions.get(sibling), siblingDecision);
  });
}

test("an acoustic merge releases the removed cluster's profile mutation history", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  seedSimilarIdentifiedPair(identifier);
  identifier.transientMergeOrigins.set("speaker_1", [{ profileId: 1, displayName: "Former" }]);
  const [merge] = identifier._performRecluster();
  assert.ok(merge);
  assert.equal(identifier.transientMergeOrigins.has(merge.remove), false);
});

test("clusters with different manual names never merge on similarity alone", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  seedSimilarIdentifiedPair(identifier);
  assert.equal(identifier.mapSpeaker("speaker_0", null, "Alice", null), true);
  assert.equal(identifier.mapSpeaker("speaker_1", null, "Bob", null), true);

  const merges = identifier._performRecluster();
  assert.deepEqual(merges, [], "differing user-set names assert distinct identities");
});

test("an unidentified cluster still merges into an automatically identified one", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();

  seedSimilarIdentifiedPair(identifier);
  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Alice", embedding: voiceA, voice_usable: 1 },
  ];
  identifier.getSpeakerScope = () => ({
    noteId: 42,
    source: "note",
    revision: "alice",
    roster: [],
    eligibleProfileIds: [1],
  });
  assert.equal(
    identifier.mapSpeaker("speaker_0", 1, "Alice", null, {
      revision: "alice",
      acceptedProfileId: 1,
      eligibleProfileIds: [1],
      rejectionReason: null,
    }),
    true
  );

  const merges = identifier._performRecluster();
  assert.equal(merges.length, 1, "the guard must not block ordinary convergence");
  assert.equal(merges[0].displayName, "Alice");
});

test("a new voice remains separate at the requested cap and after it rises", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.setMaxSpeakers(1);

  const first = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  const folded = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });
  assert.notEqual(folded.speakerId, first.speakerId, "at the cap the new voice remains separate");

  // Participants added mid-meeting raise the cap; the folded voice must not
  // stay captured by a centroid polluted during the at-cap period.
  identifier.setMaxSpeakers(3);
  const recovered = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });
  assert.notEqual(
    recovered.speakerId,
    first.speakerId,
    "after the cap rises the folded voice must get its own cluster"
  );
});

test("a profile-matched voice remains separate at the requested cap", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.setMaxSpeakers(1);
  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Alice", embedding: voiceA, voice_usable: 1 },
    { id: 2, display_name: "Bob", embedding: voiceB, voice_usable: 1 },
  ];

  identifier.getSpeakerScope = () => ({
    noteId: 42,
    source: "note",
    revision: "ab",
    roster: [],
    eligibleProfileIds: [1, 2],
  });
  const alice = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  assert.equal(alice.displayName, "Alice");

  // Bob overflows the cap: his utterance is folded into Alice's cluster, but
  // the cluster must keep Alice's identity — retagging it as Bob would both
  // mislabel Alice and re-capture Bob through the profile lookup later.
  const bobAtCap = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });
  assert.notEqual(bobAtCap.speakerId, alice.speakerId);
  assert.equal(bobAtCap.displayName, "Bob");

  identifier.setMaxSpeakers(3);
  const bobAfter = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });
  assert.notEqual(bobAfter.speakerId, alice.speakerId, "Bob must get his own cluster");
  assert.equal(bobAfter.displayName, "Bob");

  const aliceAgain = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  assert.equal(aliceAgain.speakerId, alice.speakerId);
  assert.equal(aliceAgain.displayName, "Alice", "Alice's cluster must still be hers");
});

// onnxruntime-node ships no darwin/x64 prebuilt binding since 1.24, so on Intel
// Macs the lazy require throws MODULE_NOT_FOUND (#1500). Speaker identification
// must degrade to "unavailable" — never take the whole meeting start down.
function missingBindingRequire() {
  const error = new Error(
    "Cannot find module '../bin/napi-v6/darwin/x64/onnxruntime_binding.node'"
  );
  error.code = "MODULE_NOT_FOUND";
  throw error;
}

function stubDownloadedModels(identifier) {
  identifier.setDiarizationManager({
    isVadModelDownloaded: () => true,
    getVadModelPath: () => __filename,
  });
}

test("isAvailable() is false when the onnxruntime binding cannot load", (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({ ort: missingBindingRequire });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  assert.equal(identifier.isAvailable(), false);
});

test("start() resolves false instead of rejecting when the binding is missing", async (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({ ort: missingBindingRequire });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  const started = await identifier.start(() => {}, {});
  assert.equal(started, false, "a missing native binding must not fail meeting start");
});

test("the binding failure is logged once, not on every availability check", (t) => {
  const { LiveSpeakerIdentifier, warnings, restore } = loadIdentifier({
    ort: missingBindingRequire,
  });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  identifier.isAvailable();
  identifier.isAvailable();

  const bindingWarnings = warnings.filter((w) => /onnxruntime/i.test(w.message));
  assert.equal(bindingWarnings.length, 1, "repeated checks must not spam the logs");
});

test("isAvailable() stays true when the binding loads", (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({ ort: () => ({}) });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  assert.equal(Boolean(identifier.isAvailable()), true);
});

// A resumed note already holds earlier sessions' speaker ids, so a session
// started with a base mints past them; the next plain start begins at 0 again.
test("start() mints cluster ids from the session's speaker index base", async (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({
    ort: () => ({
      InferenceSession: { create: async () => ({ inputNames: [], outputNames: [] }) },
    }),
  });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  assert.equal(await identifier.start({ speakerIndexBase: 3 }), true);
  assert.equal(identifier._assignSpeakerId(voiceA), "speaker_3");
  assert.equal(identifier._assignSpeakerId(ambiguousVoice), "speaker_4");
  await identifier.stop();

  assert.equal(await identifier.start(() => {}, {}), true);
  assert.equal(identifier._assignSpeakerId(voiceA), "speaker_0");
});

// onnxruntime-node defaults intra-op threads to every core with spinning
// workers — absurd for the tiny VAD graph running ~31x/sec, and a CPU
// regression during every meeting recording.
test("the VAD session caps ORT to a single sequential thread", async (t) => {
  let createArgs = null;
  const { LiveSpeakerIdentifier, restore } = loadIdentifier({
    ort: () => ({
      InferenceSession: {
        create: async (...args) => {
          createArgs = args;
          return { inputNames: [], outputNames: [] };
        },
      },
    }),
  });
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  stubDownloadedModels(identifier);

  assert.equal(await identifier.start(() => {}, {}), true);
  assert.deepEqual(createArgs, [
    __filename,
    { intraOpNumThreads: 1, interOpNumThreads: 1, executionMode: "sequential" },
  ]);
});

// _identifyActiveSpeechSegment runs on every speech window (~31x/sec), so its
// gates must reject cheaply — before any chunk concat or embedding work — and
// force must bypass only the interval gate, never the minimum-samples check.
const LIVE_ID_MIN_SAMPLES = Math.round(16000 * 1.6);

const LIVE_ID_INTERVAL_SAMPLES = 16000;

const MAX_EMBEDDING_SAMPLES = 16000 * 8;
// MAX_EMBEDDING_SECONDS stubbed to 8

function loadIdentifierCapturingEmbeddings() {
  const embeddingInputs = [];
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async (samples) => {
      embeddingInputs.push(samples);
      return voiceA;
    },
  });
  return { identifier: new LiveSpeakerIdentifier(), embeddingInputs };
}

test("live identification below the minimum sample count never embeds, even forced", async () => {
  const { identifier, embeddingInputs } = loadIdentifierCapturingEmbeddings();
  identifier.speechChunks = [new Float32Array(LIVE_ID_MIN_SAMPLES - 1)];
  identifier.speechVoicedSamples = identifier.speechChunks.reduce(
    (sum, chunk) => sum + chunk.length,
    0
  );
  identifier.segmentEndSample = LIVE_ID_MIN_SAMPLES - 1;

  await identifier._identifyActiveSpeechSegment();
  await identifier._identifyActiveSpeechSegment(true);

  assert.equal(embeddingInputs.length, 0);
});

test("the interval gate throttles repeat identification; force bypasses it", async () => {
  const { identifier, embeddingInputs } = loadIdentifierCapturingEmbeddings();
  identifier.speechChunks = [new Float32Array(LIVE_ID_MIN_SAMPLES)];
  identifier.speechVoicedSamples = identifier.speechChunks.reduce(
    (sum, chunk) => sum + chunk.length,
    0
  );
  identifier.lastLiveIdentificationSample = 50000;
  identifier.segmentEndSample = 50000 + LIVE_ID_INTERVAL_SAMPLES - 1;

  await identifier._identifyActiveSpeechSegment();
  assert.equal(embeddingInputs.length, 0, "within the interval, identification is throttled");

  await identifier._identifyActiveSpeechSegment(true);
  assert.equal(embeddingInputs.length, 1, "force must bypass the interval gate");
  assert.equal(identifier.lastLiveIdentificationSample, identifier.segmentEndSample);

  identifier.segmentEndSample += LIVE_ID_INTERVAL_SAMPLES;
  await identifier._identifyActiveSpeechSegment();
  assert.equal(embeddingInputs.length, 2, "once the interval elapses, identification resumes");
});

test("identification embeds the exact tail of the concatenated speech chunks", async () => {
  const { identifier, embeddingInputs } = loadIdentifierCapturingEmbeddings();
  const chunks = [1, 2, 3, 4].map((value) => new Float32Array(40000).fill(value));
  identifier.speechChunks = chunks;
  identifier.speechVoicedSamples = identifier.speechChunks.reduce(
    (sum, chunk) => sum + chunk.length,
    0
  );
  identifier.segmentEndSample = 160000;

  await identifier._identifyActiveSpeechSegment();

  const flat = new Float32Array(160000);
  chunks.forEach((chunk, i) => flat.set(chunk, i * 40000));
  assert.deepEqual(
    embeddingInputs[0],
    flat.subarray(flat.length - MAX_EMBEDDING_SAMPLES),
    "the embedding window must stay byte-identical to the pre-fix concat + slice"
  );
});

test("distinct voices are not folded when the requested session count is 1", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.setMaxSpeakers(1);

  const first = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  const second = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });

  assert.equal(cosineSimilarity(voiceA, voiceB), 0);
  assert.notEqual(second.speakerId, first.speakerId);
});

// Every 16 kHz sample the identifier produced, in order: the VAD windows it
// processed plus what is still buffered.
async function collect16kStream(identifier, chunks) {
  const windows = [];
  identifier.session = {}; // loaded: skip _ensureLoaded
  identifier._processWindow = async (window) => windows.push(Float32Array.from(window));
  for (const chunk of chunks) await identifier._processAudio(chunk);

  const stream = new Float32Array(identifier.sampleCursor + identifier.audioRemainder.length);
  windows.forEach((window, index) => stream.set(window, index * window.length));
  stream.set(identifier.audioRemainder, identifier.sampleCursor);
  return stream;
}

// Capture buffers come in arbitrary sizes: the Linux helper's 485 then 512
// samples, coalesced pipe reads, samples split across reads, and one buffer at
// an odd byteOffset.
function irregularChunks(source) {
  const sizes = [970, 1024, 1023, 1025, 1, 5, 4800, 1024];
  const chunks = [];
  for (let offset = 0, i = 0; offset < source.length; i++) {
    const size = sizes[i % sizes.length];
    chunks.push(source.subarray(offset, offset + size));
    offset += size;
  }
  const odd = Buffer.alloc(chunks[1].length + 1).subarray(1);
  chunks[1].copy(odd);
  chunks[1] = odd;
  return chunks;
}

// assert.deepEqual on 70k-sample arrays builds an enormous diff on failure.
function firstMismatch(a, b) {
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) if (a[i] !== b[i]) return i;
  return -1;
}

function makePcm(samples) {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(((i * 7919) % 60000) - 30000, i * 2);
  return pcm;
}

test("audio in irregular buffers resamples to the same 16 kHz stream as one buffer", async () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  // A whole number of resample groups, so nothing is left carried at the end.
  const source = makePcm(485 + 512 * 200);
  const expected = pcm16ToFloat32(downsample24kTo16k(source));

  const stream = await collect16kStream(new LiveSpeakerIdentifier(), irregularChunks(source));

  assert.equal(stream.length, expected.length, "no 16 kHz sample is lost or gained");
  assert.equal(firstMismatch(stream, expected), -1, "same samples, in order");
});

test("a new meeting never inherits the previous meeting's partial resample group", async () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const reused = new LiveSpeakerIdentifier();
  reused.session = {};
  await reused._processAudio(Buffer.alloc(4, 0x7f));
  reused._resetMeetingState();

  const chunks = irregularChunks(makePcm(512 * 30));
  const afterReset = await collect16kStream(reused, chunks);
  const fresh = await collect16kStream(new LiveSpeakerIdentifier(), chunks);

  assert.equal(firstMismatch(afterReset, fresh), -1);
});

test("undo clears a live name and profile before the next identification", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  const first = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  assert.equal(identifier.mapSpeaker(first.speakerId, 42, "Alex", 7), true);
  assert.equal(identifier.unmapSpeaker(first.speakerId, 7), true);
  const next = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  assert.equal(next.displayName, null);
  assert.equal(identifier.transientProfileIds.has(first.speakerId), false);
});

// The roster is a veto after the global acoustic decision, never a candidate filter.
test("note roster A/B vetoes acoustic winner C in live recognition and carry-forward", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  const profiles = [
    {
      id: 1,
      display_name: "A",
      email: "a@example.com",
      embedding: unit([0.7, Math.sqrt(0.51), 0]),
      voice_usable: 1,
    },
    {
      id: 2,
      display_name: "B",
      email: "b@example.com",
      embedding: unit([0.3, 0, Math.sqrt(0.91)]),
      voice_usable: 1,
    },
    {
      id: 3,
      display_name: "C",
      email: "c@example.com",
      embedding: unit([0.95, Math.sqrt(0.0975), 0]),
      voice_usable: 1,
    },
  ];
  identifier.getSpeakerProfiles = () => profiles;
  identifier.getSpeakerScope = () => ({
    noteId: 42,
    source: "note",
    revision: "ab",
    roster: [{ email: "a@example.com" }, { email: "b@example.com" }],
    eligibleProfileIds: [1, 2],
  });
  const result = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  assert.equal(
    result.displayName,
    null,
    "C wins acoustically but must remain Unknown; A is not promoted"
  );
  identifier.transientProfileIds.set(result.speakerId, 3);
  identifier.transientDisplayNames.set(result.speakerId, "C");
  assert.equal(
    identifier._resolveSpeakerForEmbedding(voiceA).displayName,
    null,
    "cached C must also be vetoed"
  );
});

test("roster missing note context fails closed even for a perfect known voice", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.getSpeakerProfiles = () => [
    { id: 3, display_name: "C", embedding: voiceA, voice_usable: 1 },
  ];
  assert.equal(identifier._resolveSpeakerForEmbedding(voiceA).displayName, null);
});

test("roster live withdrawal revokes a carried name while preserving distinct voices", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  const profiles = [
    { id: 1, display_name: "A", email: "a@example.com", embedding: voiceA, voice_usable: 1 },
    { id: 3, display_name: "C", email: "c@example.com", embedding: voiceB, voice_usable: 1 },
  ];
  identifier.getSpeakerProfiles = () => profiles;
  let ids = [1, 3];
  identifier.getSpeakerScope = () => ({
    noteId: 42,
    source: "note",
    revision: JSON.stringify(ids),
    roster: [],
    eligibleProfileIds: ids,
  });
  const c = identifier._resolveSpeakerForEmbedding(voiceB, { updateCentroid: true });
  assert.equal(c.displayName, "C");
  ids = [1];
  assert.equal(identifier._resolveSpeakerForEmbedding(voiceB).displayName, null);
  const a = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  assert.equal(a.displayName, "A");
  assert.notEqual(a.speakerId, c.speakerId);
});

test("roster live automatic decisions carry their owning note into final reconciliation", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "A", email: "a@example.com", embedding: voiceA, voice_usable: 1 },
  ];
  identifier.getSpeakerScope = () => ({
    noteId: 42,
    source: "note",
    revision: "a",
    roster: [{ email: "a@example.com" }],
    eligibleProfileIds: [1],
  });
  const result = identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  assert.equal(result.displayName, "A");
  assert.equal(identifier.getTransientState()[result.speakerId].noteId, 42);
});

test("roster manual outsider correction cannot name another cluster through automatic merging", () => {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  seedSimilarIdentifiedPair(identifier);
  identifier.getSpeakerScope = () => ({
    noteId: 42,
    source: "note",
    revision: "ab",
    roster: [],
    eligibleProfileIds: [1, 2],
  });
  identifier.mapSpeaker("speaker_0", 3, "C", 42);
  const merges = identifier._performRecluster();
  assert.equal(merges.length, 1, "human attribution must not change acoustic clustering");
  assert.equal(merges[0].displayName, null, "the merge cannot extend the human name");
  assert.equal(identifier.transientEmbeddings.has(merges[0].remove), false);
  assert.equal(identifier.transientDisplayNames.has(merges[0].keep), false);
  assert.equal(identifier.transientProfileIds.has(merges[0].keep), false);
  assert.equal(identifier.humanClusters.has(merges[0].keep), false);
  const result = identifier._resolveSpeakerForEmbedding(
    identifier.getSpeakerEmbedding(merges[0].keep)
  );
  assert.equal(result.displayName, null, "later automatic attribution cannot inherit human C");
  assert.equal(identifier.getTransientState()[merges[0].keep].humanAssigned, false);
});

test("run6: a matching batch reuses its supplied profile and fingerprint snapshot", (t) => {
  const { LiveSpeakerIdentifier, restore } = loadIdentifier();
  t.after(restore);
  const identifier = new LiveSpeakerIdentifier();
  const profile = {
    id: 1,
    display_name: "A",
    email: "a@example.com",
    voice_usable: 1,
    embedding: Float32Array.of(1, 0),
  };
  const scope = require("../../src/helpers/speakerRosterPolicy").resolveSpeakerRoster(
    { id: 42, participants: "[]" },
    null,
    [profile]
  );
  scope.profileFingerprints = [{ id: 1, fingerprint: "cached" }];
  let reads = 0;
  identifier.getSpeakerProfiles = () => {
    reads++;
    return [profile];
  };
  identifier.getSpeakerScope = () => scope;
  identifier.activeRunId = "run";
  for (let i = 0; i < 2000; i++) {
    const id = `speaker_${i}`;
    identifier.setEligibilityState(id, "eligible-unmatched");
    const match = identifier.matchEligibleCluster(id, Float32Array.of(1, 0), {
      profiles: [profile],
      scope,
    });
    assert.equal(match.profile.id, 1);
    assert.equal(match.speakerDecision.profileFingerprints, scope.profileFingerprints);
  }
  assert.equal(reads, 0);
});

test("A1 continuous speech revalidates a changed voice before carrying its name", async () => {
  let vector = voiceA;
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => vector,
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.enabled = true;
  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Alice", embedding: voiceA, voice_usable: 1 },
    { id: 2, display_name: "Bob", embedding: voiceB, voice_usable: 1 },
  ];
  identifier.getSpeakerScope = () => ({
    noteId: 42,
    revision: "ab",
    roster: [],
    eligibleProfileIds: [1, 2],
  });
  identifier.speechActive = true;
  identifier.speechChunks = [new Float32Array(32000)];
  identifier.speechVoicedSamples = identifier.speechChunks.reduce(
    (sum, chunk) => sum + chunk.length,
    0
  );
  identifier.segmentStartSample = 0;
  identifier.segmentEndSample = 32000;
  const events = [];
  identifier.onSpeakerIdentified = (event) => events.push(event);
  await identifier._identifyActiveSpeechSegment(true);
  vector = voiceB;
  identifier.speechChunks.push(new Float32Array(25600));
  identifier.speechVoicedSamples += 25600;
  identifier.segmentEndSample += 25600;
  await identifier._identifyActiveSpeechSegment(true);
  assert.deepEqual(
    events.map((event) => event.displayName),
    ["Alice", "Bob"]
  );
  assert.notEqual(events[0].speakerId, events[1].speakerId);
  assert.notEqual(events[0].speakerDecision.decisionId, events[1].speakerDecision.decisionId);
});

test("A4 trailing silence cannot satisfy the minimum voiced duration", async () => {
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => voiceA,
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.enabled = true;
  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Alice", embedding: voiceA, voice_usable: 1 },
  ];
  identifier.getSpeakerScope = () => ({
    noteId: 42,
    revision: "a",
    roster: [],
    eligibleProfileIds: [1],
  });
  const events = [];
  identifier.onSpeakerIdentified = (event) => events.push(event);
  let probability = 1;
  identifier._getVadProbability = async () => probability;
  for (let i = 0; i < 56; i++) {
    if (i === 32) probability = 0;
    await identifier._processWindow(new Float32Array(512), i * 512, (i + 1) * 512);
  }
  assert.equal(events.filter((event) => event.displayName).length, 0);
});

test("A5 reconsideration uses the configured uncalibrated policy", () => {
  const config = require("../../src/helpers/speakerDecisionThresholds");
  config.configure(null);
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const identifier = new LiveSpeakerIdentifier();
  const vector = unit([1, 0, 0]);
  identifier.getSpeakerProfiles = () => [
    { id: 1, display_name: "Alice", embedding: unit([0.8, 0.6, 0]), voice_usable: 1 },
    {
      id: 2,
      display_name: "Bob",
      embedding: unit([0.75, 0, Math.sqrt(1 - 0.75 ** 2)]),
      voice_usable: 1,
    },
  ];
  identifier.getSpeakerScope = () => ({
    noteId: 42,
    revision: "ab",
    roster: [],
    eligibleProfileIds: [1, 2],
  });
  const live = identifier._resolveSpeakerForEmbedding(vector);
  const reconsidered = identifier.matchEligibleCluster(live.speakerId, vector, {
    evaluateRow: true,
  });
  assert.equal(live.displayName, null);
  assert.equal(reconsidered.profile, undefined);
  assert.equal(reconsidered.reason, "close_match");
  assert.equal(live.speakerDecision.effectiveThresholds.runnerUpMargin, 0.08);
  assert.deepEqual(
    reconsidered.speakerDecision.effectiveThresholds,
    live.speakerDecision.effectiveThresholds
  );
});

for (const finalize of [false, true]) {
  for (const retainedSamples of [32 * 512, 25600]) {
    test(`N1 ${finalize ? "final" : "live"} split rechecks duration and embeds retained voice (${retainedSamples})`, async () => {
      const inputs = [];
      const { LiveSpeakerIdentifier } = loadIdentifier({
        extractEmbeddingFromSamples: async (samples) => {
          inputs.push(samples.length);
          // The unsplit observation suggests Bob; only retained audio is Carol.
          return samples[0] === 1 ? (samples.length === 25600 ? voiceA : voiceB) : voiceC;
        },
      });
      const identifier = new LiveSpeakerIdentifier();
      identifier.enabled = true;
      identifier.getSpeakerProfiles = () =>
        [voiceA, voiceB, voiceC].map((embedding, i) => ({
          id: i + 1,
          display_name: ["Alice", "Bob", "Carol"][i],
          embedding,
          voice_usable: 1,
        }));
      identifier.getSpeakerScope = () =>
        require("../../src/helpers/speakerRosterPolicy").resolveSpeakerRoster(
          { id: 42, participants: "[]", speaker_roster_revision: 0 },
          null,
          identifier.getSpeakerProfiles()
        );
      const events = [];
      identifier.onSpeakerIdentified = (event) => events.push(event);
      identifier.segmentStartSample = 0;
      identifier.segmentEndSample = identifier.speechVoicedSamples = 25600;
      identifier.speechChunks = [new Float32Array(25600).fill(1)];
      await identifier._identifyActiveSpeechSegment();
      assert.equal(events[0].displayName, "Alice");
      identifier.speechChunks.push(new Float32Array(retainedSamples).fill(2));
      identifier.segmentEndSample += retainedSamples;
      identifier.speechVoicedSamples += retainedSamples;
      const centroidUpdates = [];
      const resolve = identifier._resolveSpeakerForEmbedding.bind(identifier);
      identifier._resolveSpeakerForEmbedding = (embedding, options) => {
        if (options.updateCentroid) centroidUpdates.push(options.voicedSamples);
        return resolve(embedding, options);
      };
      await identifier[finalize ? "_finalizeSpeechSegment" : "_identifyActiveSpeechSegment"]();
      assert.equal(identifier.segmentStartSample, 25600);
      if (retainedSamples < 25600) {
        assert.equal(events.length, 1, "subminimum retained speech must defer naming");
        assert.deepEqual(
          centroidUpdates,
          [],
          "subminimum retained speech must not update a centroid"
        );
        if (!finalize) {
          identifier.speechChunks.push(new Float32Array(25600 - retainedSamples).fill(2));
          identifier.segmentEndSample += 25600 - retainedSamples;
          identifier.speechVoicedSamples += 25600 - retainedSamples;
          await identifier._identifyActiveSpeechSegment();
          assert.equal(
            events.at(-1).displayName,
            "Carol",
            "naming resumes once retained voice qualifies"
          );
        }
      } else {
        assert.equal(events.at(-1).displayName, "Carol", "named decision uses retained embedding");
        assert.equal(inputs.at(-1), retainedSamples);
      }
    });
  }
}

// The gate (automatic mode): a voice that matches no confirmed speaker is held
// as a candidate until it has been heard enough, so one person drifting below
// the match threshold doesn't split into several speakers.
const bea = { id: 7, display_name: "Bea", embedding: voiceB, voice_usable: 1 };

function loadIdentifierHearingVoices() {
  let voice = null;
  let probability = 0;
  let cursor = 0;
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => voice,
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.getSpeakerScope = () => ({
    noteId: 42,
    revision: "test",
    roster: [],
    eligibleProfileIds: (identifier.getSpeakerProfiles?.() || []).map((p) => p.id),
  });
  identifier._getVadProbability = async () => probability;

  const feed = async (windows, vadProbability) => {
    probability = vadProbability;
    for (let i = 0; i < windows; i++) {
      identifier.sampleCursor = cursor + 512;
      await identifier._processWindow(new Float32Array(512), cursor, cursor + 512);
      cursor += 512;
    }
  };
  const speak = async (interimVoice, finalVoice = interimVoice, seconds = 3) => {
    voice = interimVoice;
    await feed(Math.ceil((16000 * seconds) / 512), 1);
    voice = finalVoice;
    await feed(24, 0);
  };
  return { identifier, speak };
}

function gatedIdentifier({ profiles = [] } = {}) {
  const { LiveSpeakerIdentifier } = loadIdentifier();
  const id = new LiveSpeakerIdentifier();
  id.setSpeakerLimit({ maxSpeakers: 7, gated: true });
  id.getSpeakerProfiles = () => profiles;
  id.getSpeakerScope = () => ({
    noteId: 42,
    revision: "test",
    roster: [],
    eligibleProfileIds: profiles.map((p) => p.id),
  });
  return { id, LiveSpeakerIdentifier };
}

const hear = (identifier, voice, startTime, seconds) =>
  identifier._resolveSpeakerForEmbedding(voice, {
    updateCentroid: true,
    segment: { seconds, startTime, endTime: startTime + seconds },
  });

const pick = (result, ...keys) =>
  Object.fromEntries(
    (keys.length ? keys : ["speakerId", "backfill"]).map((key) => [key, result[key]])
  );

const oneHot = (axis) => {
  const values = new Array(12).fill(0);
  values[axis] = 1;
  return new Float32Array(values);
};

test("gated: the first voice is a speaker at once", () => {
  const { id } = gatedIdentifier();
  assert.equal(hear(id, voiceA, 0, 2).speakerId, "speaker_0");
});

test("gated: a voice heard once creates no speaker and uses no label number", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  assert.equal(hear(id, voiceB, 10, 2).speakerId, null);
  assert.equal(id._resolveSpeakerForEmbedding(voiceB, { updateCentroid: false }).speakerId, null);
  assert.equal(id.getConfirmedSpeakerCount(), 1);
  // One 12 s stretch is enough on its own; the next real speaker is Speaker 2.
  assert.equal(hear(id, voiceC, 20, 12).speakerId, "speaker_1");
});

test("gated: a third stretch totalling 8 s promotes the voice and hands back its earlier windows", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 3);
  hear(id, voiceB, 20, 3);
  const result = hear(id, voiceB, 30, 3);
  assert.equal(result.speakerId, "speaker_1");
  assert.deepEqual(result.backfill, [
    { startTime: 10, endTime: 13 },
    { startTime: 20, endTime: 23 },
  ]);
});

test("gated: three stretches under 8 s in total are not enough", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 2);
  hear(id, voiceB, 20, 2);
  assert.equal(hear(id, voiceB, 30, 2).speakerId, null);
});

test("gated: two long stretches are not enough short of 12 s each", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 5);
  assert.equal(hear(id, voiceB, 20, 5).speakerId, null);
});

test("gated: one stretch of 12 s is enough", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  assert.deepEqual(pick(hear(id, voiceB, 10, 12)), { speakerId: "speaker_1", backfill: [] });
});

test("gated: a voice 0.5 like a confirmed speaker joins it; ungated it does not", () => {
  const { id, LiveSpeakerIdentifier } = gatedIdentifier();
  const near = unit([0.5, 0.866, 0]); // 0.5 to A: above 0.45, below 0.6
  hear(id, voiceA, 0, 2);
  assert.equal(hear(id, near, 10, 3).speakerId, "speaker_0");

  const open = new LiveSpeakerIdentifier();
  open.setSpeakerLimit({ maxSpeakers: 3, gated: false });
  hear(open, voiceA, 0, 2);
  assert.equal(hear(open, near, 10, 3).speakerId, "speaker_1");
});

test("gated: a stored profile still needs the effective calibration floor", () => {
  const { id } = gatedIdentifier({ profiles: [bea] });
  hear(id, voiceA, 0, 2);
  const floor = require("../../src/helpers/speakerDecisionThresholds").effectivePolicy()
    .similarityFloor;
  const below = floor - 0.1;
  const result = hear(id, unit([0, below, Math.sqrt(1 - below ** 2)]), 10, 3);
  assert.equal(result.displayName ?? null, null);
  assert.equal(result.speakerId, null, "held as a candidate, not matched to Bea or to A");
});

test("gated: a candidate that settles onto a confirmed speaker is absorbed", () => {
  const { id } = gatedIdentifier();
  const drift = unit([0.42, 0.907, 0]); // 0.42 to A: below 0.45
  const settle = unit([0.42, 0.45, 0.788]); // 0.42 to A, 0.58 to drift; the pair's mean is 0.47 to A
  hear(id, voiceA, 0, 2);
  assert.equal(hear(id, drift, 10, 2).speakerId, null);
  const result = hear(id, settle, 20, 2);
  assert.equal(result.speakerId, "speaker_0");
  assert.deepEqual(result.backfill, [{ startTime: 10, endTime: 12 }]);
  assert.equal(id.getConfirmedSpeakerCount(), 1);
});

test("gated: a voice matching a stored profile is a speaker at once, with its name", () => {
  const { id } = gatedIdentifier({ profiles: [bea] });
  hear(id, voiceA, 0, 2);
  assert.deepEqual(pick(hear(id, voiceB, 10, 2), "speakerId", "displayName"), {
    speakerId: "speaker_1",
    displayName: "Bea",
  });
});

test("gated: at the cap a weak match labels the speaker but stays out of its voice", () => {
  const { id } = gatedIdentifier();
  id.setSpeakerLimit({ maxSpeakers: 2, gated: true });
  hear(id, voiceA, 0, 2);
  assert.equal(hear(id, voiceB, 10, 12).speakerId, "speaker_1");

  const overflow = unit([0.5, 0, Math.sqrt(0.75)]);
  assert.equal(hear(id, overflow, 30, 3).speakerId, "speaker_0");
  assert.deepEqual(id.getSpeakerEmbedding("speaker_0"), voiceA);

  hear(id, similarToVoiceA(0.9), 40, 3);
  assert.ok(
    cosineSimilarity(id.getSpeakerEmbedding("speaker_0"), voiceA) < 1,
    "a match on the ungated threshold still trains the speaker at the cap"
  );
});

test("turning the gate off drops candidates and behaves as before", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 2);
  id.setSpeakerLimit({ maxSpeakers: 3, gated: false });
  assert.equal(id._candidates.length, 0);
  assert.deepEqual(pick(hear(id, voiceB, 20, 2)), { speakerId: "speaker_1", backfill: [] });
});

test("candidates are not in the stop state, recluster or mapSpeaker", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 2);
  assert.deepEqual(Object.keys(id.getTransientState()), ["speaker_0"]);
  assert.deepEqual(id._performRecluster(), []);
  assert.equal(id.getSpeakerEmbedding("speaker_1"), null, "no speaker exists for the candidate");
  assert.equal(id.mapSpeaker("speaker_1", 3, "Bea", 9), false);

  // speaker_1 is exactly the id a promotion gives this candidate.
  assert.equal(hear(id, voiceB, 20, 12).speakerId, "speaker_1");
  assert.equal(id.mapSpeaker("speaker_1", 3, "Bea", 9), true);
});

test("a held voice carries its earlier lines when promoted beyond the requested cap", () => {
  const { id } = gatedIdentifier();
  id.setSpeakerLimit({ maxSpeakers: 2, gated: true });
  hear(id, oneHot(0), 0, 2);
  assert.equal(hear(id, oneHot(1), 10, 2).speakerId, null);
  assert.equal(hear(id, oneHot(2), 20, 12).speakerId, "speaker_1");

  assert.deepEqual(pick(hear(id, oneHot(1), 40, 12), "forced", "backfill"), {
    forced: false,
    backfill: [{ startTime: 10, endTime: 12 }],
  });
  assert.equal(id._candidates.length, 0);
});

test("a promoted speaker is weighted by the segments it was heard in", () => {
  const { id } = gatedIdentifier();
  hear(id, oneHot(0), 0, 2);
  hear(id, oneHot(1), 10, 3);
  hear(id, oneHot(1), 20, 3);
  assert.equal(hear(id, oneHot(1), 30, 3).speakerId, "speaker_1");
  assert.equal(id.transientCounts.get("speaker_1"), 3);
});

// A live window matches at the gated threshold on about 1.6 s of audio.
test("gated: a finished segment that doesn't match its live window's speaker is judged again", () => {
  const { id } = gatedIdentifier();
  hear(id, oneHot(0), 0, 2);
  const centroid = Array.from(id.getSpeakerEmbedding("speaker_0"));

  id.currentSegmentSpeakerId = "speaker_0";
  assert.equal(hear(id, oneHot(1), 10, 2).speakerId, null);
  assert.equal(id._candidates.length, 1);
  assert.deepEqual(Array.from(id.getSpeakerEmbedding("speaker_0")), centroid);

  id.currentSegmentSpeakerId = "speaker_0";
  assert.equal(hear(id, oneHot(0), 20, 2).speakerId, "speaker_0");
});

test("gated: a held voice's lines go to the speaker a stored profile then confirms", () => {
  const { id } = gatedIdentifier({
    profiles: [{ id: 7, display_name: "Bea", embedding: oneHot(1), voice_usable: 1 }],
  });
  hear(id, oneHot(0), 0, 2);

  // 0.55 like the profile: under its 0.6, so the voice is held.
  const drifted = oneHot(2);
  drifted[1] = 0.55;
  drifted[2] = Math.sqrt(1 - 0.55 ** 2);
  assert.equal(hear(id, drifted, 10, 2).speakerId, null);

  assert.deepEqual(pick(hear(id, oneHot(1), 20, 2), "speakerId", "displayName", "backfill"), {
    speakerId: "speaker_1",
    displayName: "Bea",
    backfill: [{ startTime: 10, endTime: 12 }],
  });
  assert.equal(id._candidates.length, 0);
});

// Feeds 5 s of a new voice's live windows beside one confirmed speaker and
// counts the embeddings extracted.
async function countLiveExtractions({ gated }) {
  let extractions = 0;
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => {
      extractions += 1;
      return voiceB;
    },
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.setSpeakerLimit({ maxSpeakers: 7, gated });
  identifier._resolveSpeakerForEmbedding(voiceA, { updateCentroid: true });
  identifier._getVadProbability = async () => 1;
  const emitted = [];
  identifier.onSpeakerIdentified = (event) => emitted.push(event);

  for (let cursor = 0; cursor < 16000 * 5; cursor += 512) {
    await identifier._processWindow(new Float32Array(512), cursor, cursor + 512);
  }
  return { extractions, emitted, identifier };
}

test("a held voice's live windows are throttled like any other voice's", async () => {
  const ungated = await countLiveExtractions({ gated: false });
  const gated = await countLiveExtractions({ gated: true });

  assert.equal(ungated.extractions, 4, "about one extraction per second of speech");
  assert.equal(gated.extractions, ungated.extractions);
  assert.deepEqual(gated.emitted, [], "a held voice is never identified live");
  assert.equal(gated.identifier.currentSegmentSpeakerId, null);
});

test("at most 8 candidates are kept, the weakest dropped first", () => {
  const { id } = gatedIdentifier();
  hear(id, oneHot(0), 0, 2);
  for (let i = 1; i <= 9; i += 1) hear(id, oneHot(i), i * 10, i === 1 ? 1.6 : 3);
  assert.equal(id._candidates.length, 8);
  // The 1.6 s one was dropped, so this starts again.
  assert.equal(hear(id, oneHot(1), 200, 3).speakerId, null);
  const restarted = id._candidates.find((candidate) =>
    candidate.windows.some((window) => window.startTime === 200)
  );
  assert.equal(restarted.windows.length, 1);
});

test("start() resets candidates with the rest of the meeting state", () => {
  const { id } = gatedIdentifier();
  hear(id, voiceA, 0, 2);
  hear(id, voiceB, 10, 2);
  id._resetMeetingState();
  assert.equal(id._candidates.length, 0);
});

test("a promotion emits the earlier windows first, flagged retroactive", async () => {
  let voice = null;
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => voice,
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.setSpeakerLimit({ maxSpeakers: 7, gated: true });
  const emitted = [];
  identifier.onSpeakerIdentified = (event) => emitted.push(event);

  const finishSegment = async (segmentVoice, startSeconds) => {
    voice = segmentVoice;
    identifier.speechActive = true;
    identifier.speechChunks = [new Float32Array(16000 * 3)];
    identifier.speechVoicedSamples = 16000 * 3;
    identifier.segmentStartSample = 16000 * startSeconds;
    identifier.segmentEndSample = 16000 * (startSeconds + 3);
    await identifier._finalizeSpeechSegment();
  };

  await finishSegment(voiceA, 0);
  for (const startSeconds of [10, 20, 30]) await finishSegment(voiceB, startSeconds);

  assert.deepEqual(
    emitted.map((e) => [e.speakerId, !!e.retroactive]),
    [
      ["speaker_0", false],
      ["speaker_1", true],
      ["speaker_1", true],
      ["speaker_1", false],
    ]
  );
  assert.deepEqual(
    emitted.map((e) => e.startTime),
    [0, 9.25, 19.25, 29.25],
    "the earlier windows go out oldest first, before the current one"
  );
});

test("the gate's evidence rule and thresholds are pinned", () => {
  loadIdentifier();
  assert.deepEqual(
    pick(
      require(identifierModulePath),
      "CANDIDATE_MIN_SEGMENTS",
      "CANDIDATE_MIN_SECONDS",
      "CANDIDATE_SOLO_SECONDS",
      "MAX_CANDIDATES",
      "AUTO_MATCH_THRESHOLD"
    ),
    {
      CANDIDATE_MIN_SEGMENTS: 3,
      CANDIDATE_MIN_SECONDS: 8,
      CANDIDATE_SOLO_SECONDS: 12,
      MAX_CANDIDATES: 8,
      AUTO_MATCH_THRESHOLD: 0.45,
    }
  );
});

test("an enrolled attendee wins over a weak transient match, including at final rejudgment", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  const enrolledVoice = similarToVoiceA(0.5);
  identifier.setSpeakerLimit({ maxSpeakers: 2, gated: true });
  identifier.getSpeakerProfiles = () => [{ ...bea, embedding: enrolledVoice }];
  const events = [];
  identifier.onSpeakerIdentified = (event) => events.push(event);
  await speak(voiceA);
  await speak(voiceA, enrolledVoice);
  assert.equal(events.at(-2).tentative, true);
  assert.equal(events.at(-1).tentative, undefined);
  assert.equal(events.at(-1).displayName, "Bea");
  assert.equal(events.at(-1).speakerId, "speaker_1");
  assert.equal(events.at(-1).rejudged, true);
  assert.deepEqual(identifier.getSpeakerEmbedding("speaker_0"), voiceA);
});

test("a final promotion backfills the candidate's earlier rejudged turn beyond the requested cap", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  identifier.setSpeakerLimit({ maxSpeakers: 2, gated: true });
  const events = [];
  identifier.onSpeakerIdentified = (event) => events.push(event);
  await speak(voiceA);
  await speak(voiceA, voiceB);
  identifier.getSpeakerProfiles = () => [{ ...bea, embedding: voiceC }];
  await speak(voiceC);
  await speak(voiceB, voiceB, 12);
  const backfilled = events.filter((event) => event.retroactive);
  assert.equal(backfilled.length, 1);
  assert.equal(backfilled[0].speakerId, events.at(-1).speakerId);
  assert.equal(backfilled[0].rejudged, true);
  assert.ok(backfilled[0].speechEndTime < 8);
  assert.equal(identifier._candidates.length, 0);
});

test("re-enabling identification only backfills turns heard while enabled", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  identifier.setSpeakerLimit({ maxSpeakers: 3, gated: true });
  const events = [];
  identifier.onSpeakerIdentified = (event) => events.push(event);
  await speak(voiceA);
  await speak(voiceB);
  identifier.setEnabled(false);
  await speak(voiceB);
  await speak(voiceB);
  identifier.setEnabled(true);
  await speak(voiceB);
  await speak(voiceB);
  const replayedStarts = events
    .filter((event) => event.retroactive)
    .map((event) => event.speechStartTime);
  assert.ok(
    replayedStarts.some((start) => start < 4),
    "retains evidence from the enabled turn"
  );
  assert.ok(
    replayedStarts.every((start) => start < 4 || start > 15),
    "excludes both disabled turns"
  );
  assert.equal(events.at(-1).speakerId, "speaker_1");
});

test("queued audio keeps its position and toggle state when the identifier is behind", async () => {
  const { LiveSpeakerIdentifier } = loadIdentifier({
    extractEmbeddingFromSamples: async () => voiceA,
  });
  const identifier = new LiveSpeakerIdentifier();
  identifier.running = true;
  identifier.session = {};
  identifier._getVadProbability = async () => 1;
  const emitted = [];
  identifier.onSpeakerIdentified = (event) => emitted.push(event);
  const fiveSeconds = Buffer.alloc(24000 * 2 * 5);
  const first = identifier.feedAudio(fiveSeconds);
  identifier.setEnabled(false);
  const disabled = identifier.feedAudio(fiveSeconds);
  identifier.setEnabled(true);
  const last = identifier.feedAudio(fiveSeconds);
  const stopping = identifier.stop();
  identifier.setEnabled(false); // A debounced toggle left over from the recording.
  const [, , , finalState] = await Promise.all([first, disabled, last, stopping]);
  assert.deepEqual(Object.keys(finalState), ["speaker_0"]);
  assert.ok(emitted.some((event) => event.speechStartTime === 0));
  assert.ok(emitted.some((event) => event.startTime >= 10));
  assert.ok(emitted.every((event) => event.speechEndTime < 5 || event.startTime >= 10));
});

test("an enrolled overflow voice cannot train a weakly matching speaker", async () => {
  const { identifier, speak } = loadIdentifierHearingVoices();
  const enrolledVoice = similarToVoiceA(0.5);
  identifier.setSpeakerLimit({ maxSpeakers: 2, gated: true });
  identifier.getSpeakerProfiles = () => [
    { ...bea, embedding: enrolledVoice },
    { id: 8, display_name: "Cam", embedding: voiceC, voice_usable: 1 },
  ];
  await speak(voiceA);
  await speak(voiceC);
  await speak(enrolledVoice);
  assert.deepEqual(identifier.getSpeakerEmbedding("speaker_0"), voiceA);
  assert.equal(identifier.getConfirmedSpeakerCount(), 3);
  assert.equal(identifier.transientProfileIds.get("speaker_2"), bea.id);
});

// Paired negative regressions for the owner's forced-fold exclusion.
for (const gated of [false, true]) {
  test(`fork no-fold ${gated ? "gated" : "ordinary"} call input preserves distinct voices at and after a lowered cap`, async () => {
    const { identifier, speak } = loadIdentifierHearingVoices();
    identifier.setSpeakerLimit({ maxSpeakers: 1, gated });
    const events = [];
    identifier.onSpeakerIdentified = (event) => events.push(event);
    await speak(voiceA);
    await speak(voiceB, voiceB, gated ? 12 : 3);
    const a = events.find((event) => event.speakerId === "speaker_0");
    const b = events.find((event) => event.speakerId === "speaker_1");
    assert.ok(a && b, "both actual captured voices receive identities");
    assert.notEqual(a.speakerId, b.speakerId);
    assert.ok(events.every((event) => !event.forced));
    assert.deepEqual(identifier.getSpeakerEmbedding("speaker_0"), voiceA);
    identifier.setSpeakerLimit({ maxSpeakers: 1, gated });
    await speak(voiceB);
    assert.equal(events.at(-1).speakerId, "speaker_1");
    assert.deepEqual(Object.keys(identifier.getTransientState()), ["speaker_0", "speaker_1"]);
  });
}
