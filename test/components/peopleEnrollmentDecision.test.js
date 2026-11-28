const test = require("node:test");
const assert = require("node:assert/strict");

test("committed approval remains visible when the candidate reload fails", async () => {
  const { saveEnrollmentDecision } =
    await import("../../src/components/settings/enrollmentDecision.ts");
  const candidate = {
    id: "candidate-1",
    profileId: 7,
    noteId: 12,
    noteTitle: "Meeting",
    meetingDate: "2026-11-03",
    rowIds: ["row-1"],
    durationSeconds: 4,
  };
  const api = {
    decideVoiceEnrollmentCandidate: async () => ({ success: true }),
    listVoiceEnrollmentCandidates: async () => {
      throw Error("refresh failed");
    },
    listVoiceEnrollmentSamples: async () => [],
  };
  const result = await saveEnrollmentDecision(
    candidate,
    "approve",
    "proof",
    api,
    [candidate],
    [],
    async () => {}
  );
  assert.equal(result.committed, true);
  assert.equal(result.error, "refresh_failed");
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(
    result.samples.map((sample) => sample.id),
    ["candidate-1"]
  );
});

test("a failed save keeps the candidate and reports its exact error", async () => {
  const { saveEnrollmentDecision } =
    await import("../../src/components/settings/enrollmentDecision.ts");
  const candidate = {
    id: "candidate-2",
    profileId: 7,
    noteId: 12,
    noteTitle: "Meeting",
    meetingDate: "2026-11-03",
    rowIds: ["row-1"],
    durationSeconds: 4,
  };
  const result = await saveEnrollmentDecision(
    candidate,
    "approve",
    "proof",
    {
      decideVoiceEnrollmentCandidate: async () => ({ success: false, error: "database_busy" }),
    },
    [candidate],
    [],
    async () => {}
  );
  assert.equal(result.committed, false);
  assert.equal(result.error, "database_busy");
  assert.deepEqual(result.candidates, [candidate]);
});

test("committed approval remains visible when the People refresh fails", async () => {
  const { saveEnrollmentDecision } =
    await import("../../src/components/settings/enrollmentDecision.ts");
  const candidate = {
    id: "candidate-3",
    profileId: 7,
    noteId: 12,
    noteTitle: "Meeting",
    meetingDate: "2026-11-03",
    rowIds: ["row-1"],
    durationSeconds: 4,
  };
  const api = {
    decideVoiceEnrollmentCandidate: async () => ({ success: true }),
    listVoiceEnrollmentCandidates: async () => ({ candidates: [], reasons: {} }),
    listVoiceEnrollmentSamples: async () => [{ ...candidate, odd: false }],
  };
  const result = await saveEnrollmentDecision(
    candidate,
    "approve",
    "proof",
    api,
    [candidate],
    [],
    async () => {
      throw Error("People refresh failed");
    }
  );
  assert.equal(result.committed, true);
  assert.equal(result.error, "refresh_failed");
  assert.deepEqual(
    result.samples.map((sample) => sample.id),
    ["candidate-3"]
  );
});

test("B3 an explicitly failed People refresh reports a committed refresh failure", async () => {
  const { saveEnrollmentDecision } = await import("../../src/components/settings/enrollmentDecision.ts");
  const candidate = { id: "b3", profileId: 7, rowIds: ["r"] };
  const result = await saveEnrollmentDecision(candidate, "approve", "proof", {
    decideVoiceEnrollmentCandidate: async () => ({ success: true }),
    listVoiceEnrollmentCandidates: async () => ({ candidates: [] }),
    listVoiceEnrollmentSamples: async () => [],
  }, [candidate], [], await productionFailingRefresh());
  assert.equal(result.committed, true);
  assert.equal(result.error, "refresh_failed");
});


async function productionFailingRefresh() {
  const fs = require('node:fs');
  const ts = require('typescript');
  const source = fs.readFileSync(require('node:path').resolve(__dirname, '../../src/components/settings/PeoplePage.tsx'), 'utf8');
  const tree = ts.createSourceFile('PeoplePage.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let producer;
  const visit = node => {
    if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'refresh')
      producer = node.initializer.arguments[0].getText(tree);
    ts.forEachChild(node, visit);
  }; visit(tree);
  assert.ok(producer, 'load the production People refresh callback');
  const state = {};
  const refresh = Function('window', 'refreshHistory', 'setRefreshing', 'setError', 'setPeople', 'setLoading',
    `return (${producer})`)(
    { electronAPI: { listPeople: async () => { throw Error('injected IPC list failure'); } } },
    async () => {}, value => { state.refreshing = value; }, value => { state.error = value; },
    () => assert.fail('failed IPC cannot install people'), value => { state.loading = value; });
  return async () => {
    const result = await refresh();
    assert.deepEqual(state, { refreshing: false, error: true, loading: false });
    return result;
  };
}
