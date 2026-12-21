import {
  prepareAutomaticSpeakerScope,
  resolveAutomaticSpeaker,
} from "../helpers/automaticSpeakerAttribution";
import { humanProtected, recordedNameAllowed } from "../helpers/speakerRosterPolicy";
import type { TranscriptSegment } from "../stores/meetingRecordingStore";
import { allocateUnknownNumbers, writeTranscriptDocument } from "../helpers/transcriptDocument";

export type TranscriptSpeakerStatus = "provisional" | "confirmed" | "suggested" | "locked";
export type TranscriptSpeakerLockSource = "user" | "diarization" | "suggestion";

const SPEAKER_STATE_FIELDS = [
  "speaker",
  "speakerName",
  "speakerIsPlaceholder",
  "suggestedName",
  "suggestedProfileId",
  "speakerStatus",
  "speakerLocked",
  "speakerLockSource",
  "machineReason",
  "speakerDecision",
] as const;

type SpeakerStateField = (typeof SPEAKER_STATE_FIELDS)[number];

const normalizeText = (text: string) => text.trim().replace(/\s+/g, " ");

const getSegmentMatchKey = (segment: TranscriptSegment) =>
  [segment.source, segment.timestamp ?? "", normalizeText(segment.text)].join("|");

const canonicalizeTranscriptSpeakerStatus = (
  status?: string,
  speakerLocked?: boolean,
  speakerLockSource?: TranscriptSpeakerLockSource
): TranscriptSpeakerStatus | undefined => {
  if (speakerLocked || speakerLockSource === "user") {
    return "locked";
  }

  switch (status) {
    case "provisional":
    case "confirmed":
    case "suggested":
    case "locked":
      return status;
    case "suggested_profile":
      return "suggested";
    case "user_locked":
      return "locked";
    case "uncertain_overlap":
      return "provisional";
    default:
      return undefined;
  }
};

const pickSpeakerStatus = (segment: TranscriptSegment): TranscriptSpeakerStatus | undefined => {
  const normalizedStatus = canonicalizeTranscriptSpeakerStatus(
    segment.speakerStatus,
    segment.speakerLocked,
    segment.speakerLockSource
  );
  if (normalizedStatus) return normalizedStatus;
  if (segment.suggestedName && !segment.speakerName) return "suggested";
  if (segment.source === "system" && segment.speakerIsPlaceholder) return "provisional";
  if (segment.speaker && segment.speaker !== "you") return "confirmed";
  return undefined;
};

export const isTranscriptSpeakerLocked = (segment: TranscriptSegment) => humanProtected(segment);

export const normalizeTranscriptSegment = (segment: TranscriptSegment): TranscriptSegment => {
  segment = resolveAutomaticSpeaker(segment, segment.speakerDecision, null, segment);
  if (!recordedNameAllowed(segment))
    segment = {
      ...segment,
      speakerName: undefined,
      suggestedName: undefined,
      suggestedProfileId: undefined,
      speakerIsPlaceholder: true,
    };
  const speakerStatus = pickSpeakerStatus(segment);
  const speakerLocked =
    !!segment.speakerLocked || segment.speakerLockSource === "user" || speakerStatus === "locked";
  return {
    ...segment,
    speakerStatus,
    speakerLocked,
    speakerLockSource: speakerLocked
      ? (segment.speakerLockSource ?? "user")
      : segment.speakerLockSource,
  };
};

export const normalizeTranscriptSegments = (segments: TranscriptSegment[], noteHighWater = 0) => {
  return (allocateUnknownNumbers(segments, noteHighWater) as TranscriptSegment[]).map(
    normalizeTranscriptSegment
  );
};

export const applyTranscriptSpeakerPatch = (
  segment: TranscriptSegment,
  patch: Partial<Pick<TranscriptSegment, SpeakerStateField>>
) =>
  normalizeTranscriptSegment(
    resolveAutomaticSpeaker(segment, segment.speakerDecision, null, { ...segment, ...patch })
  );

export const lockTranscriptSpeaker = (
  segment: TranscriptSegment,
  patch: Partial<Pick<TranscriptSegment, SpeakerStateField>> = {}
) =>
  normalizeTranscriptSegment({
    ...segment,
    ...patch,
    speakerLocked: true,
    speakerStatus: "locked",
    speakerLockSource: "user",
  });

const mergeSpeakerFields = (
  existing: TranscriptSegment,
  incoming: TranscriptSegment,
  scope: unknown
) => {
  const merged = {
    ...incoming,
    id: existing.id,
    ...(existing.recorderName ? { recorderName: existing.recorderName } : {}),
  } as TranscriptSegment;
  const sameText = normalizeText(existing.text) === normalizeText(incoming.text);
  if (sameText && !merged.wordTimings && existing.wordTimings)
    merged.wordTimings = existing.wordTimings;
  if (sameText && !merged.audioSpan && existing.audioSpan && merged.wordTimings)
    merged.audioSpan = existing.audioSpan;
  const existingFields = existing as Record<SpeakerStateField, unknown>;
  const mergedFields = merged as Record<SpeakerStateField, unknown>;
  const preserveMachineName =
    existing.machineReason === "approved_voice" &&
    existing.speaker === incoming.speaker &&
    !isTranscriptSpeakerLocked(existing) &&
    !incoming.speakerDecision?.rejectionReason;

  for (const field of SPEAKER_STATE_FIELDS) {
    if (mergedFields[field] === undefined && existingFields[field] !== undefined) {
      if (
        incoming.parentRowId &&
        !isTranscriptSpeakerLocked(existing) &&
        (field === "speakerName" || field === "suggestedName" || field === "suggestedProfileId")
      )
        continue;
      if (
        (field === "speakerName" || field === "speakerStatus") &&
        incoming.speakerIsPlaceholder &&
        !isTranscriptSpeakerLocked(existing) &&
        !preserveMachineName
      )
        continue;
      mergedFields[field] = existingFields[field];
    }
  }

  if (
    incoming.speakerIsPlaceholder &&
    !isTranscriptSpeakerLocked(existing) &&
    !preserveMachineName
  ) {
    merged.speakerName = undefined;
    if (incoming.speakerStatus !== "confirmed") merged.speakerStatus = "provisional";
  }

  if (preserveMachineName && incoming.speakerIsPlaceholder) {
    merged.speakerIsPlaceholder = false;
    merged.speakerStatus = "confirmed";
  }

  if (isTranscriptSpeakerLocked(existing)) {
    // A user decision is authoritative, including an explicit Unknown and its cluster.
    for (const field of SPEAKER_STATE_FIELDS) {
      mergedFields[field] = existingFields[field];
    }
    merged.speakerIsPlaceholder = existing.speakerIsPlaceholder;
    merged.uncertainty = undefined;
    merged.changedAfterFinal = existing.changedAfterFinal;
    merged.finalRevision = existing.finalRevision;
    if (
      incoming.parentRowId === existing.id &&
      incoming.splitStartWord === 0 &&
      incoming.text !== existing.text
    ) {
      merged.text = existing.text;
      merged.wordTimings = existing.wordTimings;
      merged.audioSpan = existing.audioSpan;
      merged.parentRowId = existing.parentRowId;
      merged.splitStartWord = existing.splitStartWord;
    }
  }

  return normalizeTranscriptSegment(
    resolveAutomaticSpeaker(existing, existing.speakerDecision, scope, merged)
  );
};

export const mergeTranscriptSegments = (
  existingSegments: TranscriptSegment[],
  incomingSegments: TranscriptSegment[],
  noteHighWater = 0,
  preserveMatchedNumbers = false,
  scope: unknown = null,
  splitLiveSpeakers?: SplitLiveSpeakers,
  reconciledLiveSpeakerIds?: Record<string, string>
) => {
  // Resolve a group once in this recording. Never attach a repeated phrase
  // to an arbitrary row or propagate the entire parent's audio to a child.
  const groups = new Map<string, TranscriptSegment[]>();
  for (const row of incomingSegments) {
    if (!row.splitGroupId) continue;
    const group = groups.get(row.splitGroupId) || [];
    group.push(row);
    groups.set(row.splitGroupId, group);
  }
  incomingSegments = incomingSegments.flatMap((row) => {
    if (!row.splitGroupId) return [row];
    const parts = groups.get(row.splitGroupId)!;
    if (row !== parts[0]) return [];
    const exact = existingSegments.find((r) => r.id === (row.parentRowId || row.splitGroupId));
    const previous = existingSegments.find((r) => r.id === parts[1]?.id)?.parentRowId;
    const matches = existingSegments.filter(
      (r) => r.source === row.source && r.text === row.splitParentText
    );
    const parent =
      exact ||
      existingSegments.find((r) => r.id === previous) ||
      (matches.length === 1 ? matches[0] : undefined);
    if (parent && isTranscriptSpeakerLocked(parent))
      return [{ ...parent, timestamp: row.timestamp }];
    const name = parent?.speakerNameFromUser && parent.speakerName;
    const mapped =
      parent?.speaker &&
      (splitLiveSpeakers?.[parent.speaker]?.speaker ?? reconciledLiveSpeakerIds?.[parent.speaker]);
    const dominant = parts.slice().sort((a, b) => b.text.length - a.text.length)[0];
    const namedVoice =
      mapped ||
      parts.find((r) => r.speakerName === name)?.speaker ||
      (parts.some((r) => r.speakerName !== undefined) && !dominant.speakerName
        ? dominant.speaker
        : parent?.speaker || dominant.speaker);
    return parts.map(({ splitGroupId: _group, splitParentText: _text, ...part }, index) => {
      const chosen = name && part.speaker === namedVoice;
      return {
        ...part,
        id: !index && parent ? parent.id : part.id,
        parentRowId: parent?.id ?? part.parentRowId,
        recorderName: parent?.recorderName ?? part.recorderName,
        speakerName: chosen ? name : part.speakerName || undefined,
        speakerNameFromUser: chosen ? true : undefined,
        speakerIsPlaceholder: chosen ? false : part.speakerIsPlaceholder,
        suggestedName:
          chosen && part.suggestedName === undefined
            ? parent?.suggestedName
            : part.suggestedName || undefined,
      };
    });
  });
  if (incomingSegments.length === 0) {
    return normalizeTranscriptSegments(existingSegments, noteHighWater);
  }
  if (existingSegments.length === 0) {
    return normalizeTranscriptSegments(
      incomingSegments
        .map((segment) => ({ ...segment, id: segment.id || crypto.randomUUID() }))
        .sort((a, b) => (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity)),
      noteHighWater
    );
  }

  scope = prepareAutomaticSpeakerScope(scope);
  const existingById = new Map<string, number>();
  const existingByKey = new Map<string, number[]>();

  existingSegments.forEach((segment, index) => {
    if (segment.id) existingById.set(segment.id, index);
    const key = getSegmentMatchKey(segment);
    const bucket = existingByKey.get(key);
    if (bucket) bucket.push(index);
    else existingByKey.set(key, [index]);
  });

  const usedIndexes = new Set<number>();
  const reservedExactIndexes = new Set(
    incomingSegments.flatMap((segment) => {
      const index = segment.id ? existingById.get(segment.id) : undefined;
      return index === undefined ? [] : [index];
    })
  );
  const enrichedByIndex = new Map<number, TranscriptSegment>();
  const unmatchedIncoming: TranscriptSegment[] = [];

  incomingSegments.forEach((segment) => {
    const source = existingSegments[existingById.get(segment.parentRowId || segment.id) ?? -1];
    if (source?.speaker && !segment.parentRowId && !isTranscriptSpeakerLocked(source)) {
      const match = splitLiveSpeakers?.[source.speaker];
      const mapped = match?.speaker ?? reconciledLiveSpeakerIds?.[source.speaker];
      if (mapped && segment.speaker) {
        const name =
          segment.speaker === mapped && source.speakerNameFromUser
            ? source.speakerName
            : segment.speakerName;
        segment = {
          ...segment,
          speakerName: name || undefined,
          speakerIsPlaceholder: !name,
          speakerNameFromUser: name ? source.speakerNameFromUser : undefined,
        };
      }
    }
    const parent =
      segment.parentRowId && existingSegments.find((row) => row.id === segment.parentRowId);
    if (
      segment.parentRowId &&
      segment.parentRowId !== segment.id &&
      parent &&
      isTranscriptSpeakerLocked(parent)
    )
      return;
    if (parent && isTranscriptSpeakerLocked(parent) && segment.text !== parent.text) return;
    if (parent) segment = resolveAutomaticSpeaker(parent, parent.speakerDecision, scope, segment);
    const findUnused = (candidates?: number[]) =>
      candidates?.length === 1 && !usedIndexes.has(candidates[0]) ? candidates[0] : undefined;

    let matchIndex = segment.id ? existingById.get(segment.id) : undefined;
    if (matchIndex !== undefined && usedIndexes.has(matchIndex)) matchIndex = undefined;

    const newSplitChild =
      !!segment.parentRowId && segment.parentRowId !== segment.id && !existingById.has(segment.id);
    if (matchIndex === undefined && !newSplitChild) {
      matchIndex = findUnused(
        existingByKey
          .get(getSegmentMatchKey(segment))
          ?.filter((candidateIndex) => !reservedExactIndexes.has(candidateIndex))
      );
    }

    if (matchIndex === undefined && !newSplitChild) {
      const fallbackCandidates = existingSegments
        .map((_, i) => i)
        .filter((existingIndex) => {
          const candidate = existingSegments[existingIndex];
          return (
            !usedIndexes.has(existingIndex) &&
            !reservedExactIndexes.has(existingIndex) &&
            candidate.source === segment.source &&
            candidate.text === segment.text
          );
        });
      if (fallbackCandidates.length === 1) matchIndex = fallbackCandidates[0];
    }

    if (matchIndex === undefined && !newSplitChild && Number.isFinite(segment.timestamp)) {
      const candidates = existingSegments
        .map((row, existingIndex) => ({ row, existingIndex }))
        .filter(
          ({ row, existingIndex }) =>
            !usedIndexes.has(existingIndex) &&
            !reservedExactIndexes.has(existingIndex) &&
            row.source === segment.source &&
            Number.isFinite(row.timestamp) &&
            Math.abs((row.timestamp as number) - (segment.timestamp as number)) <= 0.5
        );
      // A time-only match is safe only when there is one possible predecessor.
      if (candidates.length === 1) matchIndex = candidates[0].existingIndex;
    }

    if (matchIndex !== undefined) {
      const existing = existingSegments[matchIndex];
      // A text/time match is useful for display reconciliation, but it is not
      // lineage. Keep the corrected row and show a new transcription separately.
      if (
        existing.id !== segment.id &&
        (isTranscriptSpeakerLocked(existing) || isTranscriptSpeakerLocked(segment))
      ) {
        unmatchedIncoming.push(
          normalizeTranscriptSegment({ ...segment, id: segment.id || crypto.randomUUID() })
        );
        return;
      }
      if (existing.id !== segment.id && existing.speakerDecision) {
        // A new automatic transcription may replace this display row, but
        // fuzzy text/time correspondence conveys no attribution or veto.
        usedIndexes.add(matchIndex);
        enrichedByIndex.set(matchIndex, normalizeTranscriptSegment(segment));
        return;
      }
      usedIndexes.add(matchIndex);
      enrichedByIndex.set(
        matchIndex,
        mergeSpeakerFields(
          existing,
          {
            ...segment,
            id: existingSegments[matchIndex].id,
            unknownNumber:
              preserveMatchedNumbers || segment.speaker === existingSegments[matchIndex].speaker
                ? existingSegments[matchIndex].unknownNumber
                : undefined,
            unknownNumberHighWater: existingSegments[matchIndex].unknownNumberHighWater,
          },
          scope
        )
      );
    } else {
      unmatchedIncoming.push(
        normalizeTranscriptSegment({ ...segment, id: segment.id || crypto.randomUUID() })
      );
    }
  });

  // Stopping drains the mic and system sockets independently. A late final
  // can precede an already saved row. Only compare rows from this session:
  // later recordings in a resumed note can use a different timestamp origin.
  const late = unmatchedIncoming.sort(
    (a, b) => (a.timestamp ?? Infinity) - (b.timestamp ?? Infinity)
  );

  const merged: TranscriptSegment[] = [];
  let next = 0;
  let remainingMatches = enrichedByIndex.size;
  for (const [index, existing] of existingSegments.entries()) {
    const enriched = enrichedByIndex.get(index);
    if (!enriched) {
      merged.push(normalizeTranscriptSegment(existing));
      continue;
    }
    while (
      next < late.length &&
      (late[next].timestamp ?? Infinity) < (enriched.timestamp ?? -Infinity)
    ) {
      merged.push(late[next++]);
    }
    merged.push(enriched);
    if (--remainingMatches === 0) {
      merged.push(...late.slice(next));
      next = late.length;
    }
  }
  return normalizeTranscriptSegments(merged.concat(late.slice(next)), noteHighWater);
};

export type SplitLiveSpeakers = Record<string, { speaker: string; name: string }>;

// Install an action response only within the committed action's affected set.
// Rows that arrived while IPC was pending keep their own evidence and locks.
export const restoreTranscriptSpeakerRows = (
  existing: TranscriptSegment[],
  committed: TranscriptSegment[],
  scope: unknown,
  affectedRowIds: string[]
): TranscriptSegment[] => {
  const affected = new Set(affectedRowIds);
  const byId = new Map(existing.map((row) => [row.id, row]));
  const incoming = new Map(committed.map((row) => [row.id, row]));
  const rows = existing.map((row) =>
    affected.has(row.id) && incoming.has(row.id)
      ? normalizeTranscriptSegment(
          resolveAutomaticSpeaker(row, row.speakerDecision, scope, incoming.get(row.id), {
            restorationRowIds: affectedRowIds,
          })
        )
      : row
  );
  return [
    ...rows,
    ...committed
      .filter((row) => !byId.has(row.id))
      .map((row) => normalizeTranscriptSegment(resolveAutomaticSpeaker(row, null, scope, row))),
  ];
};

export const serializeTranscriptSegments = (segments: TranscriptSegment[], noteHighWater = 0) => {
  const normalized = normalizeTranscriptSegments(segments, noteHighWater);
  return writeTranscriptDocument(
    normalized.map((segment) => ({
      id: segment.id || crypto.randomUUID(),
      audioSpan: segment.audioSpan,
      audioContentHash: segment.audioContentHash,
      wordTimings: segment.wordTimings,
      parentRowId: segment.parentRowId,
      splitStartWord: segment.splitStartWord,
      changedAfterFinal: segment.changedAfterFinal,
      finalAnalysisCompleted: segment.finalAnalysisCompleted,
      finalRevision: segment.finalRevision,
      unknownNumber: segment.unknownNumber,
      unknownNumberHighWater: segment.unknownNumberHighWater,
      uncertainty: segment.uncertainty,
      diarizationRunId: segment.diarizationRunId,
      correctionRevision: segment.correctionRevision,
      speakerAssessmentAvailable: segment.speakerAssessmentAvailable,
      importedUnlabeled: segment.importedUnlabeled,
      quarantinedCorrections: segment.quarantinedCorrections,
      text: segment.text,
      source: segment.source,
      timestamp: segment.timestamp,
      speechStart: segment.speechStart,
      speechEnd: segment.speechEnd,
      recordingId: segment.recordingId,
      recordingOrigin: segment.recordingOrigin,
      timebase: segment.timebase,
      recordingStartTimestamp: segment.recordingStartTimestamp,
      endTimestamp: segment.endTimestamp,
      speaker: segment.speaker,
      speakerName: segment.speakerName,
      speakerNameFromUser: segment.speakerNameFromUser,
      recorderName: segment.recorderName,
      speakerIsPlaceholder: segment.speakerIsPlaceholder,
      suggestedName: segment.suggestedName,
      suggestedProfileId: segment.suggestedProfileId,
      speakerStatus: segment.speakerStatus,
      speakerLocked: segment.speakerLocked,
      speakerLockSource: segment.speakerLockSource,
      machineReason: segment.machineReason,
      speakerDecision: segment.speakerDecision,
      speakerReviewRequired: segment.speakerReviewRequired,
      speakerBoundary: segment.speakerBoundary,
      speakerAssignment: segment.speakerAssignment,
    })),
    Math.max(noteHighWater, ...normalized.map((segment) => segment.unknownNumberHighWater || 0), 0)
  );
};

// A speaker mapping renames a whole diarization cluster; a locked segment is the
// user correcting one stretch of it. The correction has to outrank the cluster,
// or reassigning part of a mis-split block appears to do nothing (#1533). This
// mirrors the precedence the exporter already applies in transcriptFormatter.js.
export const resolveMappedSpeakerName = (
  segment: TranscriptSegment,
  speakerMappings?: Record<string, string>
): string | undefined => {
  if (!recordedNameAllowed(segment)) return undefined;
  if (isTranscriptSpeakerLocked(segment) || segment.diarizationRunId || segment.speakerDecision)
    return segment.speakerIsPlaceholder ? undefined : segment.speakerName;
  const mapped =
    segment.speaker && !(segment.speaker === "you" && segment.recorderName)
      ? speakerMappings?.[segment.speaker]
      : undefined;
  if (mapped) return mapped;
  if (segment.speakerIsPlaceholder) return undefined;
  return (
    segment.speakerName ||
    (typeof segment.speaker === "string" &&
    segment.speaker !== "you" &&
    !segment.speaker.startsWith("speaker_")
      ? segment.speaker
      : undefined)
  );
};

export const resolveSegmentSpeakerName = (
  segment: TranscriptSegment,
  speakerMappings?: Record<string, string>
): string | undefined =>
  recordedNameAllowed(segment)
    ? resolveMappedSpeakerName(segment, speakerMappings) ||
      (segment.speakerIsPlaceholder ? undefined : segment.speakerName)
    : undefined;

// Naming a speaker "You" is how the user marks their own voice. The name is
// stored in the UI language it was saved in, so English "You" counts in every
// language alongside the current one.
export const isYouSpeakerName = (name: string, youLabel: string): boolean => {
  const normalized = name.trim().toLowerCase();
  return normalized === "you" || normalized === youLabel.toLowerCase();
};

// A name decides the side when one exists. An unnamed microphone cluster uses
// the note owner's visual lane, without identifying its speaker as the owner.
export const isSelfSideSegment = (
  segment: TranscriptSegment,
  speakerMappings: Record<string, string> | undefined,
  youLabel: string
): boolean => {
  const name = resolveSegmentSpeakerName(segment, speakerMappings);
  if (name) {
    // Automatic remote matches may be wrong; only a user lock moves them
    // to the note owner's side. Mappings also hold automatic matches.
    const autoNamedRemote = segment.source === "system" && !isTranscriptSpeakerLocked(segment);
    return !autoNamedRemote && isYouSpeakerName(name, youLabel);
  }
  if (segment.speaker === "you") return !isTranscriptSpeakerLocked(segment);
  return segment.source === "mic";
};
