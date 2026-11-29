const {
  EMBEDDING_DIM,
  EMBEDDING_VERSION,
  EMBEDDING_MODEL_FILE,
} = require("../constants/speakerDetection.json");
const { readTranscriptDocument } = require("./transcriptDocument");
const { readSpeakerActionLog } = require("./speakerActionLog");

const compareId = (a, b) => String(a).localeCompare(String(b), "en", { numeric: true });
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length ? (sorted[middle] + sorted[sorted.length - 1 - middle]) / 2 : null;
};

function checkedVector(item, auditedExemplar = false) {
  const bytes = item.embedding;
  const values =
    item.vector ??
    (bytes?.length && bytes.length % 4 === 0
      ? Array.from(new Float32Array(Uint8Array.from(bytes).buffer))
      : []);
  if (values.length !== EMBEDDING_DIM)
    return { reason: "dimension_mismatch", dimension: values.length };
  // Exemplar tables predate per-vector version columns. Their audited legacy
  // conversion replaces 512-dim vectors with 192-dim CAM++ atomically; see
  // docs/speaker-space-migration.md. Only that store may infer version from shape.
  const version = item.embedding_version ?? (auditedExemplar ? EMBEDDING_VERSION : null);
  if (
    version !== EMBEDDING_VERSION ||
    (item.modelId != null && item.modelId !== EMBEDDING_MODEL_FILE)
  )
    return { reason: "model_mismatch", dimension: values.length };
  const norm = Math.hypot(...values);
  if (!values.every(Number.isFinite) || !Number.isFinite(norm) || !norm)
    return { reason: "invalid_vector", dimension: values.length };
  return { vector: values.map((value) => value / norm), dimension: values.length };
}

function cosine(a, b) {
  if (!a.vector || !b.vector) return null;
  return Math.max(
    -1,
    Math.min(
      1,
      a.vector.reduce((sum, value, i) => sum + value * b.vector[i], 0)
    )
  );
}

function matrix(profiles) {
  const checked = profiles.map((profile) => checkedVector(profile));
  const values = checked.map((left) => checked.map((right) => cosine(left, right)));
  const pairs = [];
  profiles.forEach((left, i) =>
    profiles.slice(i + 1).forEach((right, offset) => {
      pairs.push({ left: left.id, right: right.id, cosine: values[i][i + offset + 1] });
    })
  );
  const scores = pairs.map((pair) => pair.cosine).filter(Number.isFinite);
  const middle = median(scores);
  const mad = median(scores.map((score) => Math.abs(score - middle)));
  // Deliberately disclosed near-identity bounds, not a CAM++ accuracy claim or
  // a recognition setting. Sparse/flat distributions cannot define an outlier.
  const collapseThreshold = scores.length ? Math.min(0.99, Math.max(0.95, middle + 3 * mad)) : null;
  return {
    profiles: profiles.map((profile, i) => ({
      id: profile.id,
      name: profile.name,
      status: checked[i].reason ? "not_comparable" : "comparable",
      reason: checked[i].reason ?? null,
      dimension: checked[i].dimension,
    })),
    matrix: {
      ids: profiles.map((profile) => profile.id),
      values,
      pairs: pairs.map((pair) => ({
        ...pair,
        collapsed: pair.cosine != null && pair.cosine >= collapseThreshold,
      })),
      distribution: {
        count: scores.length,
        min: scores.length ? Math.min(...scores) : null,
        median: middle,
        max: scores.length ? Math.max(...scores) : null,
        mad,
      },
      collapseThreshold,
      collapseRule:
        "cosine >= min(0.99, max(0.95, median + 3 * MAD)); median and MAD use comparable off-diagonal profile pairs only. Bounds are diagnostic near-identity heuristics, not calibrated CAM++ identity boundaries. No comparable pairs: no cutoff or flags.",
    },
  };
}

function agreement(samples, profiles) {
  const groups = new Map();
  for (const sample of samples) {
    if (!sample.approved_at || sample.valid === 0) continue;
    if (!groups.has(sample.profile_id)) groups.set(sample.profile_id, []);
    groups.get(sample.profile_id).push(sample);
  }
  return [...groups]
    .sort(([a], [b]) => compareId(a, b))
    .map(([id, items]) => {
      const ordered = [...items].sort((a, b) => compareId(a.id, b.id));
      const checked = ordered.map((item) => checkedVector(item, true));
      const pairs = [];
      checked.forEach((left, i) =>
        checked.slice(i + 1).forEach((right, offset) => {
          const score = cosine(left, right);
          if (score != null)
            pairs.push({ left: ordered[i].id, right: ordered[i + offset + 1].id, cosine: score });
        })
      );
      const scores = pairs.map((pair) => pair.cosine);
      return {
        id,
        name: profiles.find((profile) => profile.id === id)?.name ?? null,
        exemplars: ordered.length,
        comparable: checked.filter((item) => !item.reason).length,
        status: pairs.length ? "measured" : "insufficient_exemplars",
        pairs: pairs.length,
        mean: scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : null,
        median: median(scores),
        minPair: pairs.reduce((min, pair) => (!min || pair.cosine < min.cosine ? pair : min), null),
        notComparable: ordered.flatMap((item, i) =>
          checked[i].reason ? [{ id: item.id, reason: checked[i].reason }] : []
        ),
      };
    });
}

const emptyCounts = () => ({
  explicit_correction: 0,
  approved_recommendation: 0,
  unconfirmed_machine_claim: 0,
  approved_exemplar: 0,
  unknown: 0,
});
const normalized = (value) =>
  String(value || "")
    .normalize("NFKC")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();

function provenance(examples, notes) {
  // Index once: do not scan the action history for every scored row.
  const indexed = new Map(
    notes.map((note) => {
      const log = readSpeakerActionLog(note);
      const actions = new Map();
      for (const action of [...log.actions].sort((a, b) => (a.sequence || 0) - (b.sequence || 0))) {
        const ids = new Set([
          ...(action.event?.affectedRowIds ||
            action.event?.rowIds ||
            (action.event?.rowId ? [action.event.rowId] : [])),
          ...Object.keys(action.event?.snapshots || {}),
          ...(action.record?.rows || []).map((row) => row.id),
          ...(action.kind === "adoption" && !action.record?.rows && action.record?.after
            ? readTranscriptDocument(action.record.after).rows.map((row) => row.id)
            : []),
        ]);
        for (const id of ids)
          if (["correction", "adoption", "reconsideration"].includes(action.kind))
            actions.set(id, action);
      }
      return [
        note.id,
        {
          log,
          actions,
          rows: new Map(readTranscriptDocument(note.transcript).rows.map((row) => [row.id, row])),
        },
      ];
    })
  );
  const counts = emptyCounts(),
    people = new Map();
  for (const example of examples) {
    const entry = indexed.get(example.noteId);
    const row = entry?.rows.get(example.rowId);
    const action = entry?.actions.get(example.rowId);
    let source = "unknown";
    if (example.exemplarId) source = "approved_exemplar";
    else if (!entry?.log.quarantined && row) {
      if (action?.kind === "adoption") source = "approved_recommendation";
      else if (action?.event?.actor === "user" && action.kind === "correction") {
        const saved = action.event.snapshots?.[example.rowId];
        const accepted =
          saved?.previous?.suggestedName &&
          (normalized(saved.previous.suggestedName) === normalized(saved.next?.speakerName) ||
            (saved.previous.suggestedProfileId != null &&
              saved.previous.suggestedProfileId === saved.next?.suggestedProfileId));
        source = accepted ? "approved_recommendation" : "explicit_correction";
      } else if (row.speakerLockSource === "user") source = "explicit_correction";
      else if (
        row.speakerName &&
        (action?.event?.actor === "machine" ||
          row.machineReason ||
          row.speakerStatus === "confirmed" ||
          row.speakerStatus === "provisional")
      )
        source = "unconfirmed_machine_claim";
    }
    counts[source]++;
    if (!people.has(example.truePerson))
      people.set(example.truePerson, { name: example.truePerson, total: 0, counts: emptyCounts() });
    const person = people.get(example.truePerson);
    person.total++;
    person.counts[source]++;
  }
  return {
    total: examples.length,
    counts,
    people: [...people.values()].sort((a, b) => compareId(a.name, b.name)),
  };
}

function buildDistinctness(profiles, approvedExemplars, examples, notes) {
  return {
    resultType: "diagnostic_only",
    model: { id: EMBEDDING_MODEL_FILE, version: EMBEDDING_VERSION, dimension: EMBEDDING_DIM },
    ...matrix([...profiles].sort((a, b) => compareId(a.id, b.id))),
    agreement: agreement(approvedExemplars, profiles),
    provenance: provenance(examples, notes),
  };
}

module.exports = { buildDistinctness };
