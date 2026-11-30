type ThresholdPolicy = { similarityFloor: number; runnerUpMargin: number };

type CalibrationReportBase = {
  preparationVersion?: 1;
  preparation?: Record<string, number | string | null>;
  fingerprints?: {
    profiles: string;
    referenceEvidence?: string;
    suppression?: string;
    [key: string]: unknown;
  };
  profileDistinctness?: ProfileDistinctnessDiagnostic;
  version: 3;
  id: string;
  scope: { kind: "all" | "range"; from?: string; to?: string };
  policy: Record<string, number | null>;
  failedCriteria: string[];
  nextAction: string | null;
  criteriaGroups?: { unavailableInVersion: string[]; evidenceLimits: string[] };
  evidenceScope: {
    tuningSessions: string[];
    evaluationSessions: string[];
    evaluationSource: string | null;
  };
  validation: {
    rows: number;
    positives: number;
    negatives: number;
    accepted: number;
    right: number;
    wrong: number;
    refused: number;
    precision: number | null;
    correctNameCoverage: number | null;
    checks: Record<string, boolean>;
  };
  uncertainty: string[];
  evidence: {
    notes: number;
    reviewedRows: number;
    distinctPeople: number;
    machineClaims: number;
    exactClusters: number;
    calibrationRows: number;
    storedRows: number;
    exemplarRows?: number;
    savedExemplars?: number;
    timingProvenanceCounts?: Record<string, number>;
    fingerprintIntegrity?: Array<{
      noteId: number;
      rowId: string;
      exemplarId?: string;
      evidenceKey?: string;
      reason: string;
    }>;
    reconstructedRows: number;
    reviewedCandidates: number;
    consideredRows: number;
    rowBudget: number;
    noteBudget: number;
    selectedNotes: number;
    truncatedByRowBudget: boolean;
    placementCounts: { exact: number; approximate: number; unavailable: number };
    embeddingCounts: { embedded: number; refused: number };
    coverage: string;
    exclusionCounts: Record<string, number>;
    missingVectorDiagnostics: Array<{
      noteId: number;
      reason: string;
      cause: string | null;
      messageKey: string;
      clusters: number | null;
      vectorsWritten: number | null;
    }>;
    exclusions: Array<{ reason: string }>;
  };
  analyses: {
    calibration: {
      label: string;
      rows: number;
      winner: ThresholdPolicy & { right: number; wrong: number; refused: number };
      table: Array<ThresholdPolicy & { right: number; wrong: number; refused: number }>;
    };
  };
  support: Record<string, { status: string; method?: string; reason?: string }>;
};

export type ProfileDistinctnessDiagnostic = {
  resultType: "diagnostic_only";
  model: { id: string; version: number; dimension: number };
  profiles: Array<{
    id: number;
    name: string;
    status: "comparable" | "not_comparable";
    reason: string | null;
    dimension: number;
  }>;
  matrix: {
    ids: number[];
    values: Array<Array<number | null>>;
    pairs: Array<{ left: number; right: number; cosine: number | null; collapsed: boolean }>;
    distribution: {
      count: number;
      min: number | null;
      median: number | null;
      max: number | null;
      mad: number | null;
    };
    collapseThreshold: number | null;
    collapseRule: string;
  };
  agreement: Array<{
    id: number;
    name: string | null;
    exemplars: number;
    comparable: number;
    status: "measured" | "insufficient_exemplars";
    pairs: number;
    mean: number | null;
    median: number | null;
    minPair: { left: string; right: string; cosine: number } | null;
    notComparable: Array<{ id: string; reason: string }>;
  }>;
  provenance: {
    total: number;
    counts: Record<string, number>;
    people: Array<{ name: string; total: number; counts: Record<string, number> }>;
  };
};

export type SpeakerCalibrationReport = CalibrationReportBase &
  (
    | { resultType: "supported_recommendation"; recommended: ThresholdPolicy }
    | { resultType: "diagnostic_only"; recommended: Record<string, never> }
  );
