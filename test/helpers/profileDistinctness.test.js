const test = require("node:test");
const assert = require("node:assert/strict");
const { buildReport } = require("../../src/helpers/speakerInAppCalibration");
const {
  EMBEDDING_DIM,
  EMBEDDING_VERSION,
  EMBEDDING_MODEL_FILE,
} = require("../../src/constants/speakerDetection.json");

const vector = (x, y = 0, dimension = EMBEDDING_DIM) => [x, y, ...Array(dimension - 2).fill(0)];
const profile = (id, values) => ({
  id,
  name: `Person ${id}`,
  vector: values,
  embedding_version: EMBEDDING_VERSION,
  modelId: EMBEDDING_MODEL_FILE,
});
const sample = (id, profileId, values, extra = {}) => ({
  id,
  profile_id: profileId,
  embedding: Buffer.from(new Float32Array(values).buffer),
  approved_at: "2026-11-01",
  valid: 1,
  ...extra,
});
const report = (input) =>
  buildReport({ rows: [], profiles: [], scope: { kind: "all" }, modelFingerprint: null, ...input });

test("calibration flags two near-identical current CAM++ profiles as collapsed", () => {
  const result = report({ profiles: [profile(1, vector(1)), profile(2, vector(1, 0.001))] });
  assert.ok(result.profileDistinctness, "calibration report must include distinctness diagnostics");
  const data = result.profileDistinctness;
  assert.equal(data.resultType, "diagnostic_only");
  assert.equal(data.matrix.pairs[0].collapsed, true);
  assert.ok(data.matrix.pairs[0].cosine > 0.999);
  assert.equal(data.matrix.values[0][1], data.matrix.values[1][0]);
  assert.equal(data.matrix.distribution.count, 1);
  assert.match(data.matrix.collapseRule, /median|MAD/);
  assert.equal(result.resultType, "diagnostic_only");
  assert.deepEqual(result.recommended, {});
  assert.equal(result.support.similarityFloor.status, "uncalibrated");
});

test("a clearly separated profile pair is measured without a collapsed flag", () => {
  const data = report({
    profiles: [profile(1, vector(1)), profile(2, vector(0, 1))],
  }).profileDistinctness;
  assert.ok(data, "distinctness matrix is required even for separated profiles");
  assert.equal(data.matrix.pairs[0].cosine, 0);
  assert.equal(data.matrix.pairs[0].collapsed, false);
});

test("one approved exemplar is excluded from agreement without error", () => {
  const data = report({
    profiles: [profile(1, vector(1))],
    approvedExemplars: [sample("one", 1, vector(1))],
  }).profileDistinctness;
  assert.ok(data, "single-exemplar inventory must be reported");
  assert.equal(data.agreement[0].status, "insufficient_exemplars");
  assert.equal(data.agreement[0].mean, null);
  assert.equal(data.agreement[0].pairs, 0);
});

test("contradictory approved exemplars show low agreement using all stored pairs", () => {
  const data = report({
    approvedExemplars: [
      sample("one", 1, vector(1)),
      sample("two", 1, vector(-1)),
      sample("three", 1, vector(0, 1)),
    ],
  }).profileDistinctness;
  assert.ok(data, "agreement must include people without a selected recognition profile");
  assert.equal(data.agreement[0].mean, -1 / 3);
  assert.equal(data.agreement[0].median, 0);
  assert.deepEqual(data.agreement[0].minPair, { left: "one", right: "two", cosine: -1 });
  assert.equal(data.agreement[0].pairs, 3);
});

test("provenance counts the actual post-exclusion/grouping sweep labels by recorded action", () => {
  const rows = ["corrected", "approved", "machine", "duplicate", "excluded"].map((id) => ({
    noteId: 1,
    rowId: id,
    revision: id,
    clusterId: id === "duplicate" ? "corrected" : id,
    truePerson: "Person 1",
    vector: vector(1),
    vectorSource: "reconstructed-row-audio",
    start: 0,
    end: 2,
    from: 0,
    to: 2,
    timingProvenance: "exact_stored_span",
  }));
  rows[3].vectorSource = null;
  rows[0].vectorSource = null;
  const transcript = [
    { id: "corrected", speakerName: "Person 1", speakerLockSource: "user" },
    { id: "approved", speakerName: "Person 1", speakerLockSource: "user" },
    {
      id: "machine",
      speakerName: "Person 1",
      speakerStatus: "confirmed",
      machineReason: "approved_voice",
    },
  ];
  const actions = [
    {
      id: "c",
      kind: "correction",
      sequence: 1,
      event: {
        actor: "user",
        affectedRowIds: ["corrected"],
        snapshots: { corrected: { previous: { speakerName: "Other" }, next: transcript[0] } },
      },
    },
    {
      id: "a",
      kind: "correction",
      sequence: 2,
      event: {
        actor: "user",
        affectedRowIds: ["approved"],
        snapshots: {
          approved: {
            previous: { suggestedName: "Person 1", suggestedProfileId: 1 },
            next: { ...transcript[1], suggestedProfileId: 1 },
          },
        },
      },
    },
  ];
  const data = report({
    rows,
    profiles: [profile(1, vector(1))],
    diagnosticNotes: [
      {
        id: 1,
        transcript: JSON.stringify(transcript),
        speaker_action_log: JSON.stringify({ version: 1, nextSequence: 3, actions }),
      },
    ],
    exclusions: [{ noteId: 1, rowId: "excluded", reason: "fixture_exclusion" }],
  }).profileDistinctness;
  assert.ok(data, "census must be attached to the calibration report");
  assert.deepEqual(data.provenance.counts, {
    explicit_correction: 1,
    approved_recommendation: 1,
    unconfirmed_machine_claim: 1,
    approved_exemplar: 0,
    unknown: 0,
  });
  assert.equal(data.provenance.total, 3);
  assert.deepEqual(data.provenance.people[0].counts, data.provenance.counts);
});

test("legacy dimension and wrong model profiles and exemplars are explicitly not comparable", () => {
  const data = report({
    profiles: [
      profile(1, vector(1)),
      profile(2, vector(1, 0, 512)),
      { ...profile(3, vector(1)), modelId: "other-model" },
      { ...profile(4, vector(1)), embedding_version: 2 },
    ],
    approvedExemplars: [
      sample("one", 1, vector(1)),
      sample("legacy", 1, vector(1, 0, 512)),
      sample("wrong", 1, vector(1), { modelId: "other-model" }),
    ],
  }).profileDistinctness;
  assert.ok(data, "incompatible profiles must remain visible");
  assert.deepEqual(
    data.profiles.map((p) => p.status),
    ["comparable", "not_comparable", "not_comparable", "not_comparable"]
  );
  assert.equal(data.matrix.pairs.length, 6);
  assert.ok(data.matrix.pairs.every((pair) => pair.cosine === null && !pair.collapsed));
  assert.equal(data.agreement[0].notComparable.length, 2);
  assert.equal(data.agreement[0].pairs, 0);
  const json = JSON.stringify(data);
  assert.doesNotMatch(json, /"vector"|"embedding"|"ciphertext"|"snapshots"/);
  assert.equal(
    json,
    JSON.stringify(
      report({
        profiles: [
          profile(1, vector(1)),
          profile(2, vector(1, 0, 512)),
          { ...profile(3, vector(1)), modelId: "other-model" },
          { ...profile(4, vector(1)), embedding_version: 2 },
        ],
        approvedExemplars: [
          sample("one", 1, vector(1)),
          sample("legacy", 1, vector(1, 0, 512)),
          sample("wrong", 1, vector(1), { modelId: "other-model" }),
        ],
      }).profileDistinctness
    )
  );
});

test("the existing calibration job uses production selection and loaded approvals without diagnostic inference or writes", async (t) => {
  const { fixture } = require("../lib/calibrationLivenessFixture");
  const { runJobLocal } = require("../../src/helpers/speakerInAppCalibration");
  const f = await fixture(102, 90);
  t.after(() => f.close());
  const bytes = Buffer.from(new Float32Array(vector(1)).buffer);
  f.database.db.prepare("UPDATE voice_exemplar_audio SET embedding=?").run(bytes);
  const selected = f.database.getSpeakerProfiles(true, { includeProvisional: true });
  assert.equal(selected.length, 30);
  const before = f.database.db.prepare("SELECT total_changes() AS n").get().n;
  let selections = 0;
  const select = f.database.getSpeakerProfiles.bind(f.database);
  f.database.getSpeakerProfiles = (...args) => {
    selections++;
    assert.deepEqual(args, [true, { includeProvisional: true }]);
    return select(...args);
  };
  const job = { state: "running", progress: { processedRows: 0, reembeddedRows: 0, bytesRead: 0 } };
  await runJobLocal(
    job,
    f.database,
    f.store,
    { kind: "all" },
    { notes: 100, rows: 200 },
    {
      isAvailable: () => false,
      extractEmbeddingFromSamples: () => assert.fail("no model work is needed for distinctness"),
    }
  );
  assert.ok(selections > 0);
  assert.equal(job.state, "complete");
  const data = job.report.profileDistinctness;
  assert.deepEqual(
    data.profiles.map((p) => p.id),
    selected.map((p) => p.id)
  );
  assert.ok(data.profiles.every((p) => p.status === "comparable"));
  assert.equal(data.matrix.pairs.length, 435);
  assert.equal(data.agreement.length, 30);
  assert.ok(data.agreement.every((p) => p.exemplars === 3 && p.pairs === 3));
  assert.equal(data.provenance.counts.approved_exemplar, job.report.evidence.exemplarRows);
  assert.equal(data.provenance.total, job.report.analyses.calibration.rows);
  assert.equal(job.report.resultType, "diagnostic_only");
  assert.deepEqual(job.report.recommended, {});
  assert.equal(f.database.db.prepare("SELECT total_changes() AS n").get().n, before);
});

test("legacy full-document label approvals are counted, while quarantined history remains unknown", () => {
  const row = { id: "adopted", speakerName: "Person 1", speakerLockSource: "user" };
  const input = {
    profiles: [profile(1, vector(1))],
    rows: [
      {
        noteId: 1,
        rowId: row.id,
        clusterId: "one",
        truePerson: row.speakerName,
        vector: vector(1),
        start: 0,
        end: 2,
        from: 0,
        to: 2,
        timingProvenance: "exact_stored_span",
      },
    ],
    diagnosticNotes: [
      {
        id: 1,
        transcript: JSON.stringify([row]),
        speaker_action_log: JSON.stringify({
          version: 1,
          nextSequence: 2,
          actions: [
            {
              id: "legacy",
              kind: "adoption",
              sequence: 1,
              record: { before: JSON.stringify([{ id: row.id }]), after: JSON.stringify([row]) },
            },
          ],
        }),
      },
    ],
  };
  assert.equal(report(input).profileDistinctness.provenance.counts.approved_recommendation, 1);
  const log = JSON.parse(input.diagnosticNotes[0].speaker_action_log);
  log.quarantined = true;
  input.diagnosticNotes[0].speaker_action_log = JSON.stringify(log);
  assert.equal(report(input).profileDistinctness.provenance.counts.unknown, 1);
});
