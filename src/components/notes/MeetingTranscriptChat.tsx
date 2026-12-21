import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Check, GitFork, Loader2, MicOff, Sparkles, Users, X } from "../icons";
import { useStickToBottom } from "../../hooks/useStickToBottom";
import { Popover, PopoverTrigger, PopoverContent } from "../ui/popover";
import { Toggle } from "../ui/toggle";
import { cn } from "../lib/utils";
import { MAX_SPEAKER_COUNT } from "../../constants/speakerDetection.json";
import type { TranscriptSegment } from "../../stores/meetingRecordingStore";
import { useTodosStore } from "../../stores/todosStore";
import { latestCorrection } from "../../utils/transcriptCorrections";
import { projectSpeakerActions } from "../../utils/speakerActionProjection";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import type { Commitment } from "../../types/electron";
import { isOverdue } from "../../helpers/commitments/overdue";
import { sourceChipsByIndex } from "../todos/sourceChips";
import {
  MeetingAudioPlayback,
  PlaybackUnavailableError,
  playbackRange,
} from "../../utils/meetingAudioPlayback";
import {
  isSelfSideSegment,
  isTranscriptSpeakerLocked,
  isYouSpeakerName,
  normalizeTranscriptSegments,
  resolveMappedSpeakerName,
  resolveSegmentSpeakerName,
  type TranscriptSpeakerStatus,
} from "../../utils/transcriptSpeakerState";

import { Tooltip } from "../ui/tooltip";
import {
  extractMeetingSpeakerRoster,
  findSentenceSplitPoints,
  getAssignableUnnamedSpeakers,
  getEffectiveSpeakerKey,
  getSpeakerMergeTargets,
  getSpeakerNumber,
  isLikelyEmail,
  SPEAKER_COLORS,
  type MeetingSpeakerRosterEntry,
  type SpeakerMergeTarget,
} from "../../utils/speakerRoster";
import {
  InlineSplitTurnEditor,
  MeetingSpeakerRosterBar,
  SpeakerPicker as RosterPicker,
} from "./MeetingSpeakerControls";

const SPEAKER_BORDER_COLORS = [
  "border-s-brand-solid/50",
  "border-s-green-solid/50",
  "border-s-accent-solid/50",
  "border-s-amber-solid/50",
  "border-s-brand-solid/50",
  "border-s-text-primary/50",
  "border-s-text-secondary/50",
  "border-s-red-solid/50",
];

const BUBBLE_STYLES = {
  mic: {
    align: "justify-start",
    radius: "rounded-es-sm",
    bg: "bg-brand-solid/60 text-on-solid/80",
    cursor: "bg-text-on-solid/60",
  },
  system: {
    align: "justify-end",
    radius: "rounded-ee-sm",
    bg: "bg-surface-primary/70 border border-default/70 text-primary/80",
    cursor: "bg-text-primary/40",
  },
} as const;

// One unlabelled line of transcript; measureElement corrects each row on mount.
const ESTIMATED_ROW_PX = 56;
// Renders a screenful before the scroll element has been measured, instead of
// an empty list for one frame. Replaced by the real rect on mount.
const INITIAL_VIEWPORT_RECT = { width: 400, height: 600 };

const getSpeakerStateLabel = (state: TranscriptSpeakerStatus, t: (key: string) => string) => {
  switch (state) {
    case "locked":
      return t("notes.speaker.state.locked");
    case "provisional":
      return t("notes.speaker.state.provisional");
    case "suggested":
      return t("notes.speaker.state.suggested");
    case "confirmed":
    default:
      return t("notes.speaker.state.confirmed");
  }
};

function PartialBubble({
  text,
  source,
  speakerLabel,
  speakerState,
  t,
}: {
  text: string;
  source: "mic" | "system";
  speakerLabel?: string;
  speakerState?: TranscriptSpeakerStatus;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const s = BUBBLE_STYLES[source];
  return (
    <div
      className={cn("flex", s.align)}
      style={{ animation: "agent-message-in 150ms ease-out both" }}
    >
      <div className="max-w-[80%] flex flex-col">
        {speakerLabel && (
          <div className="mb-0.5 flex items-center gap-1 px-1">
            <span dir="auto" className="text-[11px] font-medium text-secondary/70">
              {speakerLabel}
            </span>
            {speakerState === "provisional" && (
              <span className="inline-flex items-center gap-0.5 text-[10px] font-medium text-secondary/70">
                <Sparkles size={9} />
                {getSpeakerStateLabel("provisional", t)}
              </span>
            )}
          </div>
        )}
        <div
          className={cn(
            "px-3 py-1.5 rounded-lg",
            s.radius,
            s.bg,
            "text-[13px] leading-relaxed italic"
          )}
        >
          <span dir="auto">{text}</span>
          <span
            className={cn("inline-block w-[2px] h-[13px] align-middle ms-0.5", s.cursor)}
            style={{ animation: "agent-cursor-blink 800ms steps(1) infinite" }}
          />
        </div>
      </div>
    </div>
  );
}

const nameFromEmail = (email: string) => email.split("@")[0] || email;

interface SpeakerProfileLite {
  id?: number;
  display_name: string;
  email: string | null;
  voice_usable?: number;
}

interface SpeakerPickerProps {
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  onSelectName: (name: string, email?: string | null, profileId?: number) => void;
  onClose: () => void;
  // Selecting a name, including "This is me", only assigns labels.
  self?: "offer" | "exclude";
  t: (key: string, opts?: Record<string, unknown>) => string;
}

function AddContactButton({
  profile,
  onAttachEmail,
  onOpenChange,
  t,
}: {
  profile: { id: number; display_name: string };
  onAttachEmail: (profileId: number, email: string | null) => void;
  onOpenChange?: (open: boolean) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");

  const canSave = isLikelyEmail(draft);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(next);
    if (!next) setDraft("");
  };

  const submit = () => {
    if (!canSave) return;
    onAttachEmail(profile.id, draft.trim().toLowerCase());
    handleOpenChange(false);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={cn(
            "inline-flex items-center mb-0.5 px-1.5 py-0.5 rounded-md text-[11px] outline-none cursor-pointer",
            "border border-dashed border-default/70",
            "text-primary/50 hover:text-primary hover:border-default/90 active:scale-[0.98]",
            "transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-focus"
          )}
        >
          {t("notes.speaker.addContact")}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-3">
        <div dir="auto" className="text-xs font-medium text-primary truncate mb-2">
          {profile.display_name}
        </div>
        <input
          dir="ltr"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              submit();
            } else if (e.key === "Escape") {
              handleOpenChange(false);
            }
          }}
          placeholder={t("notes.speaker.emailPlaceholder")}
          className={cn(
            "w-full px-2 py-1.5 rounded-md bg-transparent text-xs text-primary",
            "placeholder:text-primary/45 outline-none",
            "border border-default/70 hover:border-hover focus-visible:border-brand-solid focus-visible:ring-2 focus-visible:ring-brand-solid/10 transition-colors"
          )}
          autoFocus
          type="email"
        />
        <div className="flex justify-end gap-1 mt-2">
          <button
            type="button"
            onClick={() => handleOpenChange(false)}
            className="px-2 py-1 rounded-md text-[11px] text-primary/50 hover:text-primary hover:bg-text-primary/5 active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
          >
            {t("notes.speaker.cancel")}
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={!canSave}
            className={cn(
              "px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus",
              "bg-brand-solid text-on-solid hover:bg-brand-solid/90 active:scale-[0.98]",
              "disabled:bg-surface-secondary disabled:text-secondary/45 disabled:pointer-events-none"
            )}
          >
            {t("notes.speaker.save")}
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function RosterLabel({
  speakerId,
  segment,
  resolvedName,
  isNameFromMapping,
  speakerProfiles,
  participants,
  colorIdx,
  isOriginallyYou,
  recorderLabel,
  self,
  clusterTurnCount,
  rosterEntry,
  rosterEntries,
  isRecording,
  canSplit,
  onOpenSplit,
  onOpenChange,
  onMap,
  onRenameRosterEntry,
  onAssignSegment,
  onAssignSegmentCluster,
  onMergeSpeakers,
  onMergeRosterEntry,
  onConfirm,
  onDismiss,
  t,
}: {
  speakerId: string;
  segment: TranscriptSegment;
  resolvedName?: string;
  isNameFromMapping: boolean;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  colorIdx: number;
  isOriginallyYou: boolean;
  recorderLabel: string;
  self?: "offer" | "exclude";
  clusterTurnCount: number;
  rosterEntry?: MeetingSpeakerRosterEntry;
  rosterEntries?: MeetingSpeakerRosterEntry[];
  isRecording?: boolean;
  canSplit?: boolean;
  onOpenSplit?: () => void;
  onOpenChange?: (open: boolean) => void;
  onMap?: (
    speakerId: string,
    name: string,
    email?: string | null,
    profileId?: number,
    recorderName?: string
  ) => void;
  onRenameRosterEntry?: (
    entry: MeetingSpeakerRosterEntry,
    name: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegment?: (
    segmentId: string,
    name: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegmentCluster?: (segmentId: string, target: SpeakerMergeTarget) => void;
  onMergeSpeakers?: (sourceSpeakerId: string, target: SpeakerMergeTarget) => void;
  onMergeRosterEntry?: (entry: MeetingSpeakerRosterEntry, target: SpeakerMergeTarget) => void;
  onConfirm?: (speakerId: string, name: string, profileId: number, recorderName?: string) => void;
  onDismiss?: (speakerId: string) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [open, setOpen] = useState(false);
  const closingForSplitRef = useRef(false);
  const handleOpenChange = (next: boolean) => {
    if (next) closingForSplitRef.current = false;
    setOpen(next);
    onOpenChange?.(next);
  };
  const handlePopoverCloseAutoFocus = (event: Event) => {
    if (!closingForSplitRef.current) return;
    event.preventDefault();
    closingForSplitRef.current = false;
  };
  const speakerState =
    segment.speakerLocked || isTranscriptSpeakerLocked(segment)
      ? "locked"
      : segment.speakerStatus ||
        (segment.suggestedName && !resolvedName
          ? "suggested"
          : segment.speakerName || resolvedName
            ? "confirmed"
            : segment.speakerIsPlaceholder
              ? "provisional"
              : undefined);

  const hasSuggestion = !!segment.suggestedName && !resolvedName;

  const canMerge = Boolean(
    onMergeSpeakers || (onMergeRosterEntry && rosterEntry && rosterEntry.speakerIds.length > 1)
  );
  const mergeTargets: SpeakerMergeTarget[] =
    !isRecording && canMerge && rosterEntries
      ? getSpeakerMergeTargets(rosterEntries, speakerId, segment.source, {
          sourceKey: rosterEntry?.key,
          isSelfSpeaker: isOriginallyYou || rosterEntry?.isSelf,
        })
      : [];

  const handleMergeWith = canMerge
    ? (target: SpeakerMergeTarget) => {
        if (onMergeRosterEntry && rosterEntry && rosterEntry.speakerIds.length > 1) {
          onMergeRosterEntry(rosterEntry, target);
        } else {
          onMergeSpeakers?.(speakerId, target);
        }
        handleOpenChange(false);
      }
    : undefined;

  const assignableSpeakers: SpeakerMergeTarget[] =
    !isRecording && onAssignSegmentCluster && rosterEntries
      ? getAssignableUnnamedSpeakers(rosterEntries, [segment])
      : [];

  const handleAssignCluster = onAssignSegmentCluster
    ? (target: SpeakerMergeTarget) => {
        onAssignSegmentCluster(segment.id, target);
        handleOpenChange(false);
      }
    : undefined;

  const scopeControl =
    onAssignSegment && clusterTurnCount > 1
      ? {
          turnCount: clusterTurnCount,
          onSelectSingle: (name: string, email?: string | null, profileId?: number) => {
            onAssignSegment(segment.id, name, email, profileId);
            handleOpenChange(false);
          },
          onSelectSingleCluster: !isRecording ? handleAssignCluster : undefined,
        }
      : undefined;

  const hasConfirmedUserAssignedName = Boolean(
    (resolvedName || segment.speakerName) &&
    !segment.speakerIsPlaceholder &&
    !segment.suggestedName &&
    (isNameFromMapping || isTranscriptSpeakerLocked(segment) || segment.speakerNameFromUser)
  );
  const defaultScope: "all" | "single" =
    scopeControl && hasConfirmedUserAssignedName ? "single" : "all";

  const speakerContext = rosterEntry
    ? {
        quote: rosterEntry.representativeQuote,
        turnCount: rosterEntry.turnCount,
        firstTimestamp: rosterEntry.formattedFirstTimestamp,
      }
    : undefined;

  const handleSelectClusterName = (name: string, email?: string | null, profileId?: number) => {
    if (onRenameRosterEntry && rosterEntry && rosterEntry.speakerIds.length > 1) {
      onRenameRosterEntry(rosterEntry, name, email, profileId);
      handleOpenChange(false);
      return;
    }
    if (!speakerId && onAssignSegment) {
      onAssignSegment(segment.id, name, email, profileId);
      handleOpenChange(false);
      return;
    }
    if (segment.recorderName) onMap?.(speakerId, name, email, profileId, segment.recorderName);
    else onMap?.(speakerId, name, email, profileId);
    handleOpenChange(false);
  };

  if (hasSuggestion) {
    const suggestedLabel = isYouSpeakerName(segment.suggestedName!, t("notes.speaker.you"))
      ? recorderLabel
      : segment.suggestedName!;
    return (
      <span className="inline-flex items-center gap-0.5 mb-0.5 rounded-md border border-dashed border-amber-solid/45 bg-amber-surface/40 ps-1.5 pe-0.5 py-0.5">
        <Popover open={open} onOpenChange={handleOpenChange}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="inline-flex items-center text-[11px] font-medium text-primary/85 hover:text-primary transition-colors cursor-pointer outline-none rounded-sm focus-visible:ring-1 focus-visible:ring-focus"
              title={t("notes.speaker.isThisPerson", { name: suggestedLabel })}
            >
              <span dir="auto">{suggestedLabel}</span>
              <span aria-hidden="true" className="text-amber font-semibold">
                ?
              </span>
            </button>
          </PopoverTrigger>
          <PopoverContent className="w-72 p-0" onCloseAutoFocus={handlePopoverCloseAutoFocus}>
            <RosterPicker
              speakerProfiles={speakerProfiles}
              participants={participants}
              assignableSpeakers={assignableSpeakers}
              onSelectCluster={handleAssignCluster}
              speakerContext={speakerContext}
              suggestion={{
                label: suggestedLabel,
                onConfirm: () => {
                  onConfirm?.(
                    speakerId,
                    segment.suggestedName!,
                    segment.suggestedProfileId!,
                    segment.recorderName
                  );
                  handleOpenChange(false);
                },
                onDismiss: () => {
                  onDismiss?.(speakerId);
                  handleOpenChange(false);
                },
              }}
              scopeControl={scopeControl}
              defaultScope={defaultScope}
              mergeTargets={mergeTargets}
              onMergeWith={handleMergeWith}
              onRequestSplit={
                canSplit && onOpenSplit
                  ? () => {
                      closingForSplitRef.current = true;
                      handleOpenChange(false);
                      onOpenSplit();
                    }
                  : undefined
              }
              onSelectName={handleSelectClusterName}
              self={self}
              t={t}
            />
          </PopoverContent>
        </Popover>
        <button
          type="button"
          onClick={() =>
            onConfirm?.(
              speakerId,
              segment.suggestedName!,
              segment.suggestedProfileId!,
              segment.recorderName
            )
          }
          aria-label={t("notes.speaker.confirmSuggestion", { name: suggestedLabel })}
          title={t("notes.speaker.confirmSuggestion", { name: suggestedLabel })}
          className="p-0.5 rounded transition-colors cursor-pointer text-secondary hover:text-green hover:bg-green-surface/60 active:scale-95 outline-none focus-visible:ring-1 focus-visible:ring-focus"
        >
          <Check size={11} />
        </button>
        <button
          type="button"
          onClick={() => onDismiss?.(speakerId)}
          aria-label={t("notes.speaker.dismissSuggestion")}
          title={t("notes.speaker.dismissSuggestion")}
          className="p-0.5 rounded transition-colors cursor-pointer text-secondary hover:text-red hover:bg-red-surface/60 active:scale-95 outline-none focus-visible:ring-1 focus-visible:ring-focus"
        >
          <X size={11} />
        </button>
      </span>
    );
  }

  // A "You" stored on the segment was named where the note was recorded, so it
  // is the recorder; a "You" from this device's own mappings is the viewer.
  const shownName =
    resolvedName && !isNameFromMapping && isYouSpeakerName(resolvedName, t("notes.speaker.you"))
      ? recorderLabel
      : resolvedName;
  const displayLabel =
    shownName ||
    segment.speakerName ||
    (segment.source === "mic" && !isOriginallyYou
      ? segment.recorderName ||
        (!speakerId && recorderLabel !== t("notes.speaker.you")
          ? recorderLabel
          : t("notes.speaker.yourMicrophone"))
      : isOriginallyYou
        ? recorderLabel
        : t("notes.speaker.unknownNumber", {
            n: segment.unknownNumber ?? getSpeakerNumber(speakerId),
          }));
  const isUnmapped = !resolvedName && !segment.speakerName;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          data-speaker-chip={speakerId}
          className={cn(
            "inline-flex items-center text-[11px] font-medium mb-0.5 px-1.5 py-0.5 rounded-md outline-none cursor-pointer",
            "border border-default/70",
            "hover:bg-text-primary/5 hover:border-default/90 active:scale-[0.98]",
            "transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-focus",
            SPEAKER_COLORS[colorIdx],
            isUnmapped && "border-dashed",
            speakerState === "provisional" && "italic"
          )}
        >
          <span dir="auto">{displayLabel}</span>
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-0" onCloseAutoFocus={handlePopoverCloseAutoFocus}>
        <RosterPicker
          speakerProfiles={speakerProfiles}
          participants={participants}
          assignableSpeakers={assignableSpeakers}
          onSelectCluster={handleAssignCluster}
          speakerContext={speakerContext}
          scopeControl={scopeControl}
          defaultScope={defaultScope}
          mergeTargets={mergeTargets}
          onMergeWith={handleMergeWith}
          onRequestSplit={
            canSplit && onOpenSplit
              ? () => {
                  closingForSplitRef.current = true;
                  handleOpenChange(false);
                  onOpenSplit();
                }
              : undefined
          }
          onSelectName={handleSelectClusterName}
          self={self}
          t={t}
        />
      </PopoverContent>
    </Popover>
  );
}

function SpeakerPicker({
  speakerProfiles,
  participants,
  onSelectName,
  onClose,
  self,
  t,
}: SpeakerPickerProps) {
  const [search, setSearch] = useState("");
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const lower = search.toLowerCase();
  const trimmed = search.trim();
  const trimmedLower = trimmed.toLowerCase();

  const youLabel = t("notes.speaker.you");
  const youLower = youLabel.trim().toLowerCase();
  const thisIsMe = t("notes.speaker.thisIsMe");
  const selfProfiles = self
    ? (speakerProfiles || []).filter((p) => isYouSpeakerName(p.display_name, youLabel))
    : [];
  // Reuse the existing identity label without changing its voice embedding.
  const selfProfile = selfProfiles.find((p) => p.id != null) ?? selfProfiles[0];
  const matchesSelf =
    !!self &&
    !!trimmed &&
    (isYouSpeakerName(trimmed, youLabel) ||
      selfProfiles.some((p) => p.email?.toLowerCase() === trimmedLower));
  const showSelf =
    self === "offer" &&
    (!trimmed ||
      matchesSelf ||
      youLower.includes(trimmedLower) ||
      thisIsMe.toLowerCase().includes(trimmedLower) ||
      !!selfProfile?.email?.toLowerCase().includes(trimmedLower));

  const filteredParticipants = (participants || []).filter(
    (p) =>
      !search ||
      (p.displayName || "").toLowerCase().includes(lower) ||
      p.email.toLowerCase().includes(lower)
  );
  const filteredProfiles = (speakerProfiles || []).filter(
    (p) =>
      !selfProfiles.includes(p) &&
      (!search ||
        p.display_name.toLowerCase().includes(lower) ||
        (p.email && p.email.toLowerCase().includes(lower)))
  );

  const hasExactMatch =
    matchesSelf ||
    filteredParticipants.some(
      (p) =>
        (p.displayName || "").toLowerCase() === trimmedLower ||
        p.email.toLowerCase() === trimmedLower
    ) ||
    filteredProfiles.some(
      (p) =>
        p.display_name.toLowerCase() === trimmedLower ||
        (p.email && p.email.toLowerCase() === trimmedLower)
    );
  const canCreate = !!trimmed && !hasExactMatch;
  const inputIsEmail = isLikelyEmail(trimmed);

  const submitCreate = () => {
    if (!canCreate) return;
    if (inputIsEmail) {
      const email = trimmed.toLowerCase();
      onSelectName(nameFromEmail(email), email);
    } else {
      onSelectName(trimmed, null);
    }
    setSearch("");
  };

  const selectSelf = () =>
    onSelectName(
      selfProfile?.display_name ?? youLabel,
      selfProfile?.email ?? null,
      selfProfile?.id
    );

  const visibleParticipants = filteredParticipants.slice(0, 5);
  const visibleProfiles = filteredProfiles.slice(0, 5);
  const selectionRows = [
    ...(showSelf ? [selectSelf] : []),
    ...visibleParticipants.map(
      (p) => () =>
        onSelectName(
          p.displayName || p.email.split("@")[0],
          p.email,
          speakerProfiles?.find((profile) => profile.email?.toLowerCase() === p.email.toLowerCase())
            ?.id
        )
    ),
    ...visibleProfiles.map((p) => () => onSelectName(p.display_name, p.email, p.id)),
  ];
  const createIndex = selectionRows.length;
  const rows = canCreate ? [...selectionRows, submitCreate] : selectionRows;

  useEffect(() => {
    if (activeIndex !== null) {
      listRef.current
        ?.querySelector(`[data-speaker-picker-index="${activeIndex}"]`)
        ?.scrollIntoView?.({ block: "nearest" });
    }
  }, [activeIndex]);

  const rowClassName = (index: number) =>
    cn(
      "flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs text-primary/70 hover:bg-text-primary/5 transition-colors cursor-pointer",
      activeIndex === index && "bg-text-primary/10 text-primary"
    );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (rows.length) {
        setActiveIndex((current) =>
          current === null
            ? e.key === "ArrowDown"
              ? 0
              : rows.length - 1
            : (current + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length
        );
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (activeIndex !== null) rows[activeIndex]?.();
      else selectionRows[0]?.();
    }
  };

  const isEmpty =
    !showSelf && !filteredParticipants.length && !filteredProfiles.length && !canCreate;

  return (
    <>
      <div className="p-2 border-b border-default/70">
        <input
          dir="auto"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setActiveIndex(null);
          }}
          onKeyDown={handleKeyDown}
          placeholder={t("notes.speaker.nameOrEmailPlaceholder")}
          className="w-full px-2 py-1.5 rounded-md bg-transparent text-xs text-primary placeholder:text-primary/45 outline-none border-none appearance-none"
          autoFocus
        />
      </div>
      <div ref={listRef} className="max-h-52 overflow-y-auto">
        {showSelf && (
          <div className="p-1 border-b border-default/70">
            <button
              data-speaker-picker-index={0}
              onClick={selectionRows[0]}
              className={rowClassName(0)}
            >
              <span dir="auto" className="truncate flex-1 text-start">
                {thisIsMe}
              </span>
            </button>
          </div>
        )}
        {filteredParticipants.length > 0 && (
          <div className="p-1 border-b border-default/70">
            <div className="px-2 py-1 text-[11px] font-medium text-secondary">
              {t("notes.speaker.meetingAttendees")}
            </div>
            {visibleParticipants.map((p, index) => (
              <button
                key={p.email}
                data-speaker-picker-index={index + (showSelf ? 1 : 0)}
                onClick={selectionRows[index + (showSelf ? 1 : 0)]}
                className={rowClassName(index + (showSelf ? 1 : 0))}
              >
                <span dir="auto" className="truncate flex-1 text-start">
                  {p.displayName || p.email}
                </span>
                {p.displayName && (
                  <span dir="ltr" className="text-primary/45 truncate text-[11px]">
                    {p.email}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {filteredProfiles.length > 0 && (
          <div className="p-1 border-b border-default/70">
            <div className="px-2 py-1 text-[11px] font-medium text-secondary">
              {t("notes.speaker.knownSpeakers")}
            </div>
            {visibleProfiles.map((p, index) => (
              <button
                key={p.id ?? `name-${p.display_name}`}
                data-speaker-picker-index={index + (showSelf ? 1 : 0) + visibleParticipants.length}
                onClick={selectionRows[index + (showSelf ? 1 : 0) + visibleParticipants.length]}
                className={rowClassName(index + (showSelf ? 1 : 0) + visibleParticipants.length)}
              >
                <span dir="auto" className="truncate flex-1 text-start">
                  {p.display_name}
                </span>
                {p.email && (
                  <span dir="ltr" className="text-primary/45 truncate text-[11px]">
                    {p.email}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}
        {canCreate && (
          <div className="p-1">
            <button
              data-speaker-picker-index={createIndex}
              onClick={submitCreate}
              className={rowClassName(createIndex)}
            >
              <span className="text-primary/50 shrink-0">{t("notes.speaker.createNewPrefix")}</span>
              {inputIsEmail ? (
                <>
                  <span dir="auto" className="text-primary truncate">
                    {nameFromEmail(trimmed)}
                  </span>
                  <span dir="ltr" className="text-primary/45 truncate text-[11px]">
                    {trimmed.toLowerCase()}
                  </span>
                </>
              ) : (
                <span dir="auto" className="text-primary truncate">
                  {trimmed}
                </span>
              )}
            </button>
          </div>
        )}
        {isEmpty && (
          <div className="px-3 py-4 text-center text-[11px] text-primary/45">
            {t("notes.speaker.nameOrEmailPlaceholder")}
          </div>
        )}
      </div>
    </>
  );
}

function SpeakerLabel({
  speakerId,
  segment,
  resolvedName,
  isNameFromMapping,
  speakerProfiles,
  participants,
  isOriginallyYou,
  recorderLabel,
  self,
  onMap,
  onAssignScope,
  onSplitCluster,
  onUndoCorrection,
  selectedRowIds,
  selectedClusterCount,
  clusterRowCount,
  onConfirm,
  onDismiss,
  t,
}: {
  speakerId: string;
  segment: TranscriptSegment;
  resolvedName?: string;
  isNameFromMapping: boolean;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  isOriginallyYou: boolean;
  recorderLabel: string;
  self?: "offer" | "exclude";
  onMap?: (
    speakerId: string,
    name: string,
    email?: string | null,
    profileId?: number,
    recorderName?: string
  ) => void;
  onAssignScope?: (
    scope: "row" | "selected" | "cluster",
    rowId: string,
    name: string | null,
    profileId?: number,
    email?: string | null
  ) => void;
  onSplitCluster?: (rowId: string) => void;
  onUndoCorrection?: (id: string) => void;
  selectedRowIds?: Set<string>;
  selectedClusterCount: number;
  clusterRowCount: number;
  onConfirm?: (speakerId: string, name: string, profileId: number, recorderName?: string) => void;
  onDismiss?: (speakerId: string) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<"row" | "selected" | "cluster">("row");
  const storedName = segment.speakerIsPlaceholder ? undefined : segment.speakerName;
  const speakerState =
    segment.speakerLocked || isTranscriptSpeakerLocked(segment)
      ? "locked"
      : segment.speakerStatus ||
        (segment.suggestedName && !resolvedName
          ? "suggested"
          : storedName || resolvedName
            ? "confirmed"
            : segment.speakerIsPlaceholder
              ? "provisional"
              : undefined);

  const hasSuggestion = !!segment.suggestedName && !resolvedName;

  const shownName =
    resolvedName && !isNameFromMapping && isYouSpeakerName(resolvedName, t("notes.speaker.you"))
      ? recorderLabel
      : resolvedName;
  const displayLabel =
    shownName ||
    storedName ||
    (segment.source === "mic" &&
    speakerId !== "you" &&
    !segment.recorderName &&
    (speakerId || recorderLabel === t("notes.speaker.you"))
      ? t("notes.speaker.yourMicrophone")
      : undefined) ||
    (segment.source === "mic" &&
    !speakerId &&
    (segment.recorderName || recorderLabel !== t("notes.speaker.you"))
      ? recorderLabel
      : undefined) ||
    (isOriginallyYou && !isTranscriptSpeakerLocked(segment)
      ? recorderLabel
      : speakerId === "speaker_mic"
        ? t("notes.speaker.unknownNumber", { n: segment.unknownNumber ?? 1 })
        : t("notes.speaker.unknownNumber", { n: segment.unknownNumber ?? 1 }));
  const isUnmapped = !resolvedName && !storedName;

  return (
    <>
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (next) setScope("row");
        }}
      >
        <PopoverTrigger asChild>
          <button
            data-speaker-chip
            type="button"
            disabled={!onMap && !onAssignScope}
            className={cn(
              "inline-flex items-center text-[11px] font-medium mb-0.5 px-1.5 py-0.5 rounded-md outline-none cursor-pointer",
              "border border-default/70",
              "hover:bg-text-primary/5 hover:border-default/90",
              "transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-default",
              "text-primary",
              isUnmapped && "border-dashed",
              speakerState === "provisional" && "italic"
            )}
          >
            <span dir="auto">
              {onAssignScope && onMap ? t("notes.speaker.scope.label") : displayLabel}
            </span>
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-72 p-0">
          <div
            className="flex gap-1 p-2 border-b border-default/70"
            role="group"
            aria-label={t("notes.speaker.scope.label")}
          >
            {(
              [
                "row",
                ...(selectedRowIds?.size ? ["selected"] : []),
                ...(segment.speaker ? ["cluster"] : []),
              ] as Array<"row" | "selected" | "cluster">
            ).map((choice) => (
              <button
                key={choice}
                type="button"
                aria-pressed={scope === choice}
                onClick={() => setScope(choice)}
                className={cn(
                  "rounded px-2 py-1 text-[11px] hover:bg-text-primary/10",
                  scope === choice && "bg-text-primary/10 font-medium"
                )}
              >
                {t(`notes.speaker.scope.${choice}`)}
              </button>
            ))}
          </div>
          {scope === "cluster" && (
            <div
              className="px-3 pt-2 text-[11px] text-secondary"
              data-affected-rows={clusterRowCount}
            >
              {t("notes.speaker.scope.changesRows", { n: clusterRowCount })}
            </div>
          )}
          {clusterRowCount > 1 && segment.speaker && onSplitCluster && (
            <div className="border-b border-default/70 px-3 py-2">
              <p className="mb-1 text-[11px] text-secondary">
                {t("notes.speaker.splitPreview", {
                  moved:
                    selectedClusterCount > 0 && selectedClusterCount < clusterRowCount
                      ? selectedClusterCount
                      : 1,
                  total: clusterRowCount,
                })}
              </p>
              <button
                type="button"
                className="rounded px-2 py-1 text-xs font-medium text-primary hover:bg-text-primary/10 focus-visible:ring-2 focus-visible:ring-focus"
                onClick={() => {
                  onSplitCluster(segment.id);
                  setOpen(false);
                }}
              >
                {t("notes.speaker.splitCluster")}
              </button>
            </div>
          )}
          <SpeakerPicker
            speakerProfiles={speakerProfiles}
            participants={participants}
            onSelectName={(name, email, profileId) => {
              if (scope === "cluster" || !onAssignScope) {
                if (segment.speaker) {
                  if (segment.recorderName)
                    onMap?.(speakerId, name, email, profileId, segment.recorderName);
                  else onMap?.(speakerId, name, email, profileId);
                }
              } else if (email) onAssignScope(scope, segment.id, name, profileId, email);
              else onAssignScope(scope, segment.id, name, profileId);
              setOpen(false);
            }}
            onClose={() => setOpen(false)}
            self={self}
            t={t}
          />
          <div className="border-t border-default/70 px-2 py-1.5 flex items-center gap-2">
            {onAssignScope && (
              <button
                type="button"
                className="rounded px-2 py-1 text-[11px] hover:bg-text-primary/10 focus-visible:ring-2 focus-visible:ring-focus"
                onClick={() => {
                  onAssignScope?.(scope, segment.id, null);
                  setOpen(false);
                }}
              >
                {t("notes.speaker.scope.unknown")}
              </button>
            )}
            {onUndoCorrection &&
              segment.corrections
                ?.filter((correction) => correction.undoAvailable)
                .map((correction) => (
                  <button
                    key={correction.id}
                    type="button"
                    className="rounded px-2 py-1 text-[11px] hover:bg-text-primary/10 focus-visible:ring-2 focus-visible:ring-focus"
                    onClick={() => {
                      onUndoCorrection?.(correction.id);
                      setOpen(false);
                    }}
                  >
                    {t("notes.speaker.restore")}
                  </button>
                ))}
          </div>
        </PopoverContent>
      </Popover>
      {hasSuggestion && (
        <span className="group inline-flex items-center gap-1 mb-0.5 px-1">
          <span dir="auto" className="text-[11px] font-medium italic text-secondary/70">
            {isYouSpeakerName(segment.suggestedName!, t("notes.speaker.you"))
              ? recorderLabel
              : segment.suggestedName}
          </span>
          {onConfirm && (
            <button
              type="button"
              onClick={() =>
                onConfirm(
                  speakerId,
                  segment.suggestedName!,
                  segment.suggestedProfileId!,
                  segment.recorderName
                )
              }
              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 p-0.5 rounded transition-opacity cursor-pointer text-secondary hover:text-green-solid"
              aria-label={t("notes.speaker.confirmed")}
            >
              <Check size={12} />
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              onClick={() => onDismiss(speakerId)}
              className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 p-0.5 rounded transition-opacity cursor-pointer text-secondary hover:text-red-solid"
              aria-label={t("notes.speaker.cancel")}
            >
              <X size={12} />
            </button>
          )}
        </span>
      )}
    </>
  );
}

function SelectCheckbox({
  isSelected,
  onToggle,
  className,
}: {
  isSelected: boolean;
  onToggle: () => void;
  className?: string;
}) {
  return (
    <button
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      aria-pressed={isSelected}
      className={cn(
        "w-4 h-4 rounded-full border flex items-center justify-center transition-all cursor-pointer",
        isSelected
          ? "border-brand-solid bg-brand-solid text-on-solid opacity-100"
          : "border-default/70 bg-surface-primary/80 opacity-0 group-hover:opacity-100 hover:border-text-primary/50",
        className
      )}
    >
      {isSelected && <Check size={10} strokeWidth={3} />}
    </button>
  );
}

export function SelectionBar({
  onClear,
  speakerProfiles,
  participants,
  onAssignName,
  selectedSegments,
  speakerMappings,
  t,
}: {
  onClear: () => void;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  onAssignName: (name: string, email?: string | null, profileId?: number) => void;
  selectedSegments: TranscriptSegment[];
  speakerMappings?: Record<string, string>;
  t: (key: string, opts?: Record<string, unknown>) => string;
}) {
  const [open, setOpen] = useState(false);
  const offerSelf = selectedSegments.some(
    (segment) =>
      !isSelfSideSegment(segment, speakerMappings, t("notes.speaker.you")) ||
      (segment.source === "mic" &&
        segment.speaker !== "you" &&
        !resolveSegmentSpeakerName(segment, speakerMappings))
  );
  return (
    <div
      className="flex items-center gap-3 rounded-md border border-default/70 bg-surface-primary/95 backdrop-blur px-3 py-1.5 text-xs shadow-lg"
      style={{ animation: "agent-message-in 150ms ease-out both" }}
    >
      <span className="text-primary/70 tabular-nums">
        {t("notes.speaker.selected", { n: selectedSegments.length })}
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button className="inline-flex items-center gap-1 px-2 py-1 rounded text-primary hover:bg-text-primary/10 transition-colors cursor-pointer">
            <Users size={12} />
            {t("notes.speaker.assignTo")}
          </button>
        </PopoverTrigger>
        <PopoverContent className="w-72 p-0">
          <SpeakerPicker
            speakerProfiles={speakerProfiles}
            participants={participants}
            onSelectName={(name, email, profileId) => {
              onAssignName(name, email, profileId);
              setOpen(false);
            }}
            onClose={() => setOpen(false)}
            self={offerSelf ? "offer" : undefined}
            t={t}
          />
        </PopoverContent>
      </Popover>
      <button
        onClick={onClear}
        className="px-2 py-1 rounded text-secondary hover:bg-text-primary/5 hover:text-primary transition-colors cursor-pointer"
      >
        {t("notes.speaker.deselectAll")}
      </button>
    </div>
  );
}

interface SegmentRowProps {
  segment: TranscriptSegment;
  sourceChips?: Commitment[];
  onOpenSourceTodos?: () => void;
  selfSide: boolean;
  recorderLabel: string;
  sameSpeaker: boolean;
  isFirst: boolean;
  isNewest: boolean;
  colorIdx: number;
  isSelected: boolean;
  activeName?: string;
  isNameFromMapping: boolean;
  clusterTurnCount: number;
  rosterEntry?: MeetingSpeakerRosterEntry;
  rosterEntries?: MeetingSpeakerRosterEntry[];
  isRecording?: boolean;
  onRenameRosterEntry?: (
    entry: MeetingSpeakerRosterEntry,
    displayName: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegment?: (
    segmentId: string,
    displayName: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegmentCluster?: (segmentId: string, target: SpeakerMergeTarget) => void;
  onMergeSpeakers?: (sourceSpeakerId: string, target: SpeakerMergeTarget) => void;
  onMergeRosterEntry?: (entry: MeetingSpeakerRosterEntry, target: SpeakerMergeTarget) => void;
  onSplitSegment?: (
    segmentId: string,
    splitIndex: number,
    secondSpeaker: {
      speakerId?: string;
      speakerName: string;
      source?: "mic" | "system";
      isMapped?: boolean;
      suggestedName?: string;
      suggestedProfileId?: number;
      recorderName?: string;
    }
  ) => void;
  matchedProfile?: SpeakerProfileLite;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  onAssignSpeakerScope?: (
    scope: "row" | "selected" | "cluster",
    rowId: string,
    name: string | null,
    profileId?: number,
    email?: string | null
  ) => void;
  onSplitCluster?: (rowId: string) => void;
  onUndoCorrection?: (id: string) => void;
  selectedRowIds?: Set<string>;
  selectedClusterCount: number;
  clusterRowCount: number;
  onMapSpeaker?: (
    speakerId: string,
    displayName: string,
    email?: string | null,
    profileId?: number,
    recorderName?: string
  ) => void;
  onConfirmSuggestion?: (
    speakerId: string,
    suggestedName: string,
    profileId: number,
    recorderName?: string
  ) => void;
  onDismissSuggestion?: (speakerId: string) => void;
  onAttachSpeakerEmail?: (profileId: number, email: string | null) => void;
  onToggleSelect?: (segmentId: string) => void;
  t: (key: string, opts?: Record<string, unknown>) => string;
  audioState?: string;
  audioUnavailableReason?: "timebase" | "gap" | "track";
  playing?: boolean;
  onPlayAudio?: (segment: TranscriptSegment) => void;
}

// Memoized so live partials (several per second) only re-render the two partial
// bubbles, not every settled row. Everything a row displays arrives as a prop
// whose identity/value only changes when that row's rendering changes. Only the
// arriving row animates in: a virtualized row remounts whenever it scrolls back
// into view, so older rows would replay their entrance.
const SegmentRow = memo(function SegmentRow({
  segment,
  sourceChips,
  onOpenSourceTodos,
  selfSide,
  recorderLabel,
  sameSpeaker,
  isFirst,
  isNewest,
  colorIdx,
  isSelected,
  activeName,
  isNameFromMapping,
  matchedProfile,
  speakerProfiles,
  participants,
  clusterTurnCount,
  rosterEntry,
  rosterEntries,
  isRecording,
  onRenameRosterEntry,
  onAssignSegment,
  onAssignSegmentCluster,
  onMergeSpeakers,
  onMergeRosterEntry,
  onSplitSegment,
  onMapSpeaker,
  onAssignSpeakerScope,
  onSplitCluster,
  onUndoCorrection,
  selectedRowIds,
  selectedClusterCount,
  clusterRowCount,
  onConfirmSuggestion,
  onDismissSuggestion,
  onAttachSpeakerEmail,
  onToggleSelect,
  t,
  audioState,
  audioUnavailableReason,
  playing,
  onPlayAudio,
}: SegmentRowProps) {
  const [splitOpen, setSplitOpen] = useState(false);
  const [speakerMenuOpen, setSpeakerMenuOpen] = useState(false);
  const [contactOpen, setContactOpen] = useState(false);
  const hasSpeaker =
    !!segment.speaker ||
    !!segment.speakerName ||
    !!segment.speakerLocked ||
    segment.source === "mic";
  const isOriginallyYou = segment.speaker === "you";
  const isSystemSpeaker = hasSpeaker && !selfSide;
  // Mic location alone cannot identify the owner; the picker can still offer
  // an explicit self assignment for an unnamed cluster.
  const self =
    segment.source === "system"
      ? "exclude"
      : !isOriginallyYou && (!activeName || !selfSide)
        ? "offer"
        : undefined;
  const selectable = !!onToggleSelect;

  const splitPoints = useMemo(
    () => (!isRecording && onSplitSegment ? findSentenceSplitPoints(segment.text) : []),
    [isRecording, onSplitSegment, segment.text]
  );
  const canSplit = splitPoints.length > 0 && !!onSplitSegment && !isRecording;

  // The user's own voice profile isn't a contact.
  const canAddContact =
    !!matchedProfile &&
    matchedProfile.id != null &&
    !matchedProfile.email &&
    !isYouSpeakerName(matchedProfile.display_name, t("notes.speaker.you")) &&
    !!onAttachSpeakerEmail;
  const rowAction = latestCorrection(segment);
  const rowChangeNote =
    rowAction?.kind === "split"
      ? t("notes.speaker.splitCluster")
      : rowAction?.kind === "correction" &&
          rowAction.actor === "user" &&
          rowAction.previous.speakerName !== rowAction.next.speakerName
        ? `${t("people.correctionAction")}: ${rowAction.previous.speakerName || t("people.unknown")} → ${rowAction.next.speakerName || t("people.unknown")}`
        : null;

  const isSplitOpen = canSplit && splitOpen;
  const rowRef = useRef<HTMLDivElement>(null);
  const splitTriggerRef = useRef<HTMLButtonElement>(null);
  // The editor's focused control unmounts with it: hand focus back to the
  // toggle (or to the row if splitting a 2-sentence turn removed the toggle).
  const closeSplit = () => {
    setSplitOpen(false);
    splitTriggerRef.current?.focus();
  };
  const confirmSplit = (
    splitIndex: number,
    secondSpeaker: Parameters<NonNullable<SegmentRowProps["onSplitSegment"]>>[2]
  ) => {
    onSplitSegment?.(segment.id, splitIndex, secondSpeaker);
    setSplitOpen(false);
    requestAnimationFrame(() => {
      if (splitTriggerRef.current?.isConnected) {
        splitTriggerRef.current.focus();
      } else if (rowRef.current?.isConnected) {
        const host = rowRef.current;
        host.tabIndex = -1;
        host.focus();
        host.addEventListener("blur", () => host.removeAttribute("tabindex"), { once: true });
      }
    });
  };
  const isContactOpen = canAddContact && contactOpen;
  const keepLabelVisible = isSplitOpen || speakerMenuOpen || isContactOpen;

  useEffect(() => {
    if (!canSplit && splitOpen) {
      setSplitOpen(false);
    }
  }, [canSplit, splitOpen]);

  useEffect(() => {
    if (!canAddContact && contactOpen) {
      setContactOpen(false);
    }
  }, [canAddContact, contactOpen]);

  const splitTrigger = canSplit && (
    <button
      ref={splitTriggerRef}
      type="button"
      onClick={() => setSplitOpen((prev) => !prev)}
      aria-pressed={isSplitOpen}
      className={cn(
        "inline-flex items-center gap-0.5 mb-0.5 px-1.5 py-0.5 rounded-md text-[10px] font-medium outline-none cursor-pointer",
        "transition-[color,background-color,opacity] duration-150 focus-visible:opacity-100 focus-visible:ring-1 focus-visible:ring-focus active:scale-[0.98]",
        isSplitOpen
          ? "bg-brand-solid/15 text-brand opacity-100"
          : "text-secondary/75 hover:text-primary hover:bg-text-primary/5",
        keepLabelVisible
          ? "opacity-100"
          : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
      )}
      title={t("notes.speaker.splitTurnAction")}
    >
      <GitFork size={10} aria-hidden="true" />
      <span>{t("notes.speaker.splitShort")}</span>
    </button>
  );

  const effectiveClusterTurnCount =
    onRenameRosterEntry && rosterEntry && rosterEntry.speakerIds.length > 1
      ? rosterEntry.turnCount
      : hasSpeaker
        ? clusterTurnCount
        : 1;
  const canLabelUnassignedSystem =
    !hasSpeaker && segment.source === "system" && !isRecording && Boolean(onAssignSegment);
  const useRosterPicker = Boolean(
    onAssignSegment ||
    onMergeSpeakers ||
    onMergeRosterEntry ||
    onSplitSegment ||
    onConfirmSuggestion
  );
  const labelElement =
    hasSpeaker || canLabelUnassignedSystem || onAssignSpeakerScope ? (
      <div className="flex items-center gap-1">
        {useRosterPicker && (
          <RosterLabel
            speakerId={segment.speaker ?? ""}
            segment={segment}
            resolvedName={activeName}
            isNameFromMapping={isNameFromMapping}
            speakerProfiles={speakerProfiles}
            participants={participants}
            colorIdx={colorIdx}
            isOriginallyYou={isOriginallyYou}
            recorderLabel={segment.recorderName || recorderLabel}
            self={self}
            clusterTurnCount={effectiveClusterTurnCount}
            rosterEntry={rosterEntry}
            rosterEntries={rosterEntries}
            isRecording={isRecording}
            canSplit={canSplit && !isSplitOpen}
            onOpenSplit={() => setSplitOpen(true)}
            onOpenChange={setSpeakerMenuOpen}
            onMap={onMapSpeaker}
            onRenameRosterEntry={onRenameRosterEntry}
            onAssignSegment={onAssignSegment}
            onAssignSegmentCluster={onAssignSegmentCluster}
            onMergeSpeakers={hasSpeaker ? onMergeSpeakers : undefined}
            onMergeRosterEntry={hasSpeaker ? onMergeRosterEntry : undefined}
            onConfirm={onConfirmSuggestion}
            onDismiss={onDismissSuggestion}
            t={t}
          />
        )}
        {(onAssignSpeakerScope || !useRosterPicker) && (
          <SpeakerLabel
            speakerId={segment.speaker || ""}
            segment={segment}
            resolvedName={activeName}
            isNameFromMapping={isNameFromMapping}
            speakerProfiles={speakerProfiles}
            participants={participants}
            isOriginallyYou={isOriginallyYou}
            recorderLabel={segment.recorderName || recorderLabel}
            self={self}
            onMap={onMapSpeaker}
            onAssignScope={onAssignSpeakerScope}
            onSplitCluster={onSplitCluster}
            onUndoCorrection={onUndoCorrection}
            selectedRowIds={selectedRowIds}
            selectedClusterCount={selectedClusterCount}
            clusterRowCount={clusterRowCount}
            onConfirm={onConfirmSuggestion}
            onDismiss={onDismissSuggestion}
            t={t}
          />
        )}
        {canAddContact && matchedProfile && matchedProfile.id != null && (
          <AddContactButton
            profile={{ id: matchedProfile.id, display_name: matchedProfile.display_name }}
            onAttachEmail={onAttachSpeakerEmail!}
            onOpenChange={setContactOpen}
            t={t}
          />
        )}
        {splitTrigger}
      </div>
    ) : segment.source === "mic" ? (
      <div className="flex items-center gap-1">
        <span className="text-[11px] font-medium mb-0.5 px-1.5" dir="auto">
          {activeName && !isYouSpeakerName(activeName, t("notes.speaker.you"))
            ? activeName
            : segment.recorderName || recorderLabel}
        </span>
        {splitTrigger}
      </div>
    ) : splitTrigger ? (
      <div className="flex items-center gap-1">{splitTrigger}</div>
    ) : null;

  return (
    <div ref={rowRef} className="outline-none">
      <div
        className={cn(
          "group flex flex-col",
          selfSide ? "items-start" : "items-end",
          !sameSpeaker && !isFirst && "mt-2",
          selectable && (selfSide ? "ps-6" : "pe-6")
        )}
        style={isNewest ? { animation: "agent-message-in 200ms ease-out both" } : undefined}
      >
        {labelElement && !sameSpeaker && labelElement}
        {labelElement && sameSpeaker && (
          <div
            className={cn(
              "grid transition-[grid-template-rows,opacity] duration-150 ease-out",
              keepLabelVisible
                ? "grid-rows-[1fr] opacity-100 pointer-events-auto"
                : "grid-rows-[1fr] opacity-100 group-hover:grid-rows-[1fr] group-hover:opacity-100 group-hover:pointer-events-auto group-focus-within:grid-rows-[1fr] group-focus-within:opacity-100 group-focus-within:pointer-events-auto"
            )}
          >
            <div className="overflow-hidden">{labelElement}</div>
          </div>
        )}
        {(segment.speakerReviewRequired ||
          segment.speakerDecision?.acousticEvaluation === "not_evaluated" ||
          segment.uncertainty ||
          segment.changedAfterFinal ||
          segment.machineReason ||
          rowChangeNote ||
          (onUndoCorrection && rowAction) ||
          segment.quarantinedCorrections?.length ||
          (!segment.speakerAssessmentAvailable &&
            !segment.speakerLocked &&
            !segment.speakerName)) && (
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 pb-0.5 text-[11px] text-secondary">
            {segment.importedUnlabeled && !segment.speakerName && (
              <span>{t("notes.speaker.importedUnlabeled")}</span>
            )}
            {!segment.speakerLocked &&
              (segment.speakerDecision?.acousticEvaluation === "not_evaluated" ||
                (!segment.importedUnlabeled &&
                  !segment.speakerAssessmentAvailable &&
                  !segment.speakerName)) && <span>{t("notes.speaker.notAssessed")}</span>}
            {!!segment.quarantinedCorrections?.length && (
              <span>
                {t("notes.speaker.correctionHistoryUnresolved", {
                  n: segment.quarantinedCorrections.length,
                })}
              </span>
            )}
            {segment.uncertainty && (
              <span>
                {segment.uncertainty.reason === "close_match" && segment.uncertainty.candidates
                  ? t("notes.speaker.reason.closeMatch", {
                      first: segment.uncertainty.candidates[0],
                      second: segment.uncertainty.candidates[1],
                    })
                  : t(`notes.speaker.reason.${segment.uncertainty.reason}`)}
              </span>
            )}
            {segment.changedAfterFinal && segment.uncertainty?.reason !== "changed_after_final" && (
              <span>{t("notes.speaker.reason.changed_after_final")}</span>
            )}
            {segment.machineReason === "approved_voice" && (
              <span>{t("notes.speaker.reason.approved_voice")}</span>
            )}
            {rowChangeNote && (
              <span dir="auto" className="min-w-0 break-words">
                {rowChangeNote}
              </span>
            )}
            {onUndoCorrection && rowAction?.undoAvailable && (
              <button
                type="button"
                className="underline underline-offset-2 hover:text-primary focus-visible:ring-2 focus-visible:ring-focus"
                onClick={() => onUndoCorrection(rowAction.id)}
              >
                {t("notes.speaker.restore")}
              </button>
            )}
            {onUndoCorrection && rowAction && !rowAction.undoAvailable && (
              <span>
                {rowAction.unavailableReason
                  ? t(`people.errors.${rowAction.unavailableReason}`, {
                      defaultValue: t("people.actionError"),
                    })
                  : t("people.undoOrder")}
              </span>
            )}
          </div>
        )}
        <div className="relative max-w-[80%]">
          {isSplitOpen ? (
            <InlineSplitTurnEditor
              text={segment.text}
              selfSide={selfSide}
              splitPoints={splitPoints}
              rosterEntries={rosterEntries ?? []}
              currentRosterKey={rosterEntry?.key}
              currentSpeakerId={segment.speaker}
              onConfirmSplit={confirmSplit}
              onCancel={closeSplit}
              t={t}
            />
          ) : (
            <div
              className={cn(
                "px-3 py-1.5 cursor-default transition-colors",
                "text-[13px] leading-relaxed",
                selfSide
                  ? cn(
                      "bg-brand-solid/90 text-on-solid",
                      sameSpeaker ? "rounded-lg rounded-ss-sm" : "rounded-lg rounded-es-sm"
                    )
                  : cn(
                      "bg-surface-primary border border-default/70 text-primary",
                      sameSpeaker ? "rounded-lg rounded-se-sm" : "rounded-lg rounded-ee-sm",
                      isSystemSpeaker && cn("border-s-2", SPEAKER_BORDER_COLORS[colorIdx])
                    ),
                isSelected && "ring-2 ring-brand-solid/60"
              )}
            >
              <span dir="auto">{segment.text}</span>
            </div>
          )}
          {audioState && (
            <div className="mt-1 px-1 text-[11px] text-secondary">
              {audioUnavailableReason ? (
                <span>{t(`meetingAudio.${audioUnavailableReason}`)}</span>
              ) : (audioState === "complete" ||
                  audioState === "recording" ||
                  audioState === "incomplete") &&
                (segment.audioSpan || segment.timestamp != null) &&
                onPlayAudio ? (
                <button
                  type="button"
                  onClick={() => onPlayAudio(segment)}
                  className="rounded px-1 py-0.5 underline underline-offset-2 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  aria-label={
                    t(playing ? "meetingAudio.pause" : "meetingAudio.play") + ": " + segment.text
                  }
                >
                  {t(playing ? "meetingAudio.pause" : "meetingAudio.play")}
                  {(!segment.wordTimings?.length || !segment.audioSpan) && (
                    <span className="ms-1">
                      ·{" "}
                      {t(
                        segment.speechStart == null
                          ? "meetingAudio.noOnset"
                          : "meetingAudio.approximate"
                      )}
                    </span>
                  )}
                </button>
              ) : (
                <span>
                  {t(
                    `meetingAudio.${
                      ["expired", "deleted", "evicted", "incomplete"].includes(audioState)
                        ? audioState
                        : audioState === "key_unavailable"
                          ? "keyUnavailable"
                          : "unavailable"
                    }`
                  )}
                </span>
              )}
            </div>
          )}
          {sourceChips?.map((row) => (
            <button
              key={row.id}
              type="button"
              title={row.text}
              onClick={onOpenSourceTodos}
              className={`mt-1 flex max-w-full items-center gap-1.5 rounded-full border border-default/70 bg-surface-secondary/50 px-2 py-0.5 text-start text-[11px] hover:bg-surface-secondary ${isOverdue(row) ? "text-red-solid" : "text-secondary"}`}
            >
              <span
                aria-hidden="true"
                className={`size-1.5 shrink-0 rounded-full ${isOverdue(row) ? "bg-red-solid" : "bg-brand-solid"}`}
              />
              <span className="min-w-0 truncate">{row.text}</span>
            </button>
          ))}
          {selectable && !isSplitOpen && (
            <SelectCheckbox
              isSelected={isSelected}
              onToggle={() => onToggleSelect?.(segment.id)}
              className={cn("absolute top-1.5", selfSide ? "-start-6" : "-end-6")}
            />
          )}
        </div>
      </div>
    </div>
  );
});
interface MeetingTranscriptChatProps {
  segments: TranscriptSegment[];
  speakerActionLog?: string | null;
  readOnly?: boolean;
  noteId?: number;
  onRenameRosterEntry?: (
    entry: MeetingSpeakerRosterEntry,
    displayName: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegment?: (
    segmentId: string,
    displayName: string,
    email?: string | null,
    profileId?: number
  ) => void;
  onAssignSegmentCluster?: (segmentId: string, target: SpeakerMergeTarget) => void;
  onMergeSpeakers?: (sourceSpeakerId: string, target: SpeakerMergeTarget) => void;
  onMergeRosterEntry?: (entry: MeetingSpeakerRosterEntry, target: SpeakerMergeTarget) => void;
  onSplitSegment?: (
    segmentId: string,
    splitIndex: number,
    secondSpeaker: {
      speakerId?: string;
      speakerName: string;
      source?: "mic" | "system";
      isMapped?: boolean;
      suggestedName?: string;
      suggestedProfileId?: number;
      recorderName?: string;
    }
  ) => void;
  showSpeakerRoster?: boolean;
  micPartial?: string;
  systemPartial?: string;
  systemPartialSpeakerId?: string | null;
  systemPartialSpeakerName?: string | null;
  speakerMappings?: Record<string, string>;
  speakerProfiles?: SpeakerProfileLite[];
  participants?: Array<{ email: string; displayName: string | null }>;
  selectedSegmentIds?: Set<string>;
  isRecording?: boolean;
  isDiarizing?: boolean;
  sessionDiarizationEnabled?: boolean;
  sessionExpectedCount?: number | null;
  sessionSharedMic?: boolean;
  onSetSessionSharedMic?: (value: boolean) => void;
  userTouchedStepper?: boolean;
  liveSpeakerDetectionActive?: boolean;
  onSetSessionDiarizationEnabled?: (enabled: boolean) => void;
  onSetSessionExpectedCount?: (count: number) => void;
  onAssignSpeakerScope?: (
    scope: "row" | "selected" | "cluster",
    rowId: string,
    name: string | null,
    profileId?: number,
    email?: string | null
  ) => void;
  onSplitCluster?: (rowId: string) => void;
  onUndoCorrection?: (id: string) => void;
  onMapSpeaker?: (
    speakerId: string,
    displayName: string,
    email?: string | null,
    profileId?: number,
    recorderName?: string
  ) => void;
  onConfirmSuggestion?: (
    speakerId: string,
    suggestedName: string,
    profileId: number,
    recorderName?: string
  ) => void;
  onDismissSuggestion?: (speakerId: string) => void;
  onAttachSpeakerEmail?: (profileId: number, email: string | null) => void;
  onToggleSelect?: (segmentId: string) => void;
  reviewOnly?: boolean;
  contentClassName?: string;
  focusRowId?: string;
  /** Label for the recorder's own lines; "You" unless the note is someone else's. */
  recorderLabel?: string;
  /** The live recording's microphone is muted; system audio is still transcribed. */
  micMuted?: boolean;
}

export function MeetingTranscriptChat({
  segments: providedSegments,
  speakerActionLog,
  readOnly = false,
  noteId,
  micPartial,
  systemPartial,
  systemPartialSpeakerId,
  systemPartialSpeakerName,
  speakerMappings,
  speakerProfiles,
  participants,
  selectedSegmentIds,
  isRecording,
  isDiarizing,
  sessionDiarizationEnabled = true,
  sessionExpectedCount = null,
  sessionSharedMic = false,
  onSetSessionSharedMic,
  userTouchedStepper = false,
  liveSpeakerDetectionActive = false,
  onSetSessionExpectedCount,
  onMapSpeaker,
  onRenameRosterEntry,
  onAssignSegment,
  onAssignSegmentCluster,
  onMergeSpeakers,
  onMergeRosterEntry,
  onSplitSegment,
  showSpeakerRoster,
  onAssignSpeakerScope,
  onSplitCluster,
  onUndoCorrection,
  onConfirmSuggestion,
  onDismissSuggestion,
  onAttachSpeakerEmail,
  onToggleSelect,
  reviewOnly = false,
  focusRowId,
  contentClassName,
  recorderLabel: recorderLabelProp,
  micMuted = false,
}: MeetingTranscriptChatProps) {
  const segments = useMemo(
    () => normalizeTranscriptSegments(projectSpeakerActions(providedSegments, speakerActionLog)),
    [providedSegments, speakerActionLog]
  );
  const { t } = useTranslation();
  const [audioStatus, setAudioStatus] = useState<{
    state: string;
    reason?: string | null;
    bytes: number;
    startedAt?: number;
    recordingId?: string | number;
    tracks?: Partial<
      Record<"mic" | "system", { chunks: Array<{ startSample: number; sampleCount: number }> }>
    >;
    keep?: boolean;
  } | null>(null);
  const [audioUsage, setAudioUsage] = useState<{
    usedBytes: number;
    budgetBytes: number;
    days: 3 | 7 | 30;
    evictions: Array<{ noteId: number; title: string; at: number }>;
  } | null>(null);
  const [audioMessage, setAudioMessage] = useState("");
  const [playingRowId, setPlayingRowId] = useState<string | null>(null);
  const playbackRef = useRef<MeetingAudioPlayback | null>(null);
  if (!playbackRef.current) playbackRef.current = new MeetingAudioPlayback();
  const statusRequestRef = useRef(0);
  const refreshAudio = useCallback(() => {
    if (noteId == null) return;
    const request = ++statusRequestRef.current;
    void window.electronAPI?.meetingAudioStatus?.(noteId).then((status) => {
      if (request === statusRequestRef.current) setAudioStatus(status);
    });
    void window.electronAPI?.meetingAudioUsage?.().then((usage) => setAudioUsage(usage));
  }, [noteId]);
  useEffect(() => {
    refreshAudio();
    const timer = window.setInterval(refreshAudio, isRecording ? 5000 : 30000);
    return () => window.clearInterval(timer);
  }, [refreshAudio, isRecording]);
  useEffect(
    () => () => {
      playbackRef.current?.invalidate();
      statusRequestRef.current++;
    },
    [noteId]
  );
  useEffect(() => {
    if (
      ["deleted", "expired", "evicted", "unavailable", "key_unavailable"].includes(
        audioStatus?.state || ""
      )
    ) {
      playbackRef.current?.invalidate();
      setPlayingRowId(null);
    }
  }, [audioStatus?.state]);
  useEffect(
    () =>
      window.electronAPI?.onMeetingAudioChanged?.((change) => {
        if (change.noteId !== noteId) return;
        playbackRef.current?.invalidate();
        statusRequestRef.current++;
        setPlayingRowId(null);
        setAudioStatus({ state: change.state, bytes: 0 });
        refreshAudio();
      }),
    [noteId, refreshAudio]
  );
  const playAudio = useCallback(
    async (segment: TranscriptSegment) => {
      if (
        noteId == null ||
        (!segment.audioSpan && (segment.timestamp == null || audioStatus?.startedAt == null))
      )
        return;
      if (playingRowId === segment.id) {
        playbackRef.current?.invalidate();
        setPlayingRowId(null);
        return;
      }
      try {
        const request = playbackRef.current!.request();
        const { from, to, track } = playbackRange(
          segment,
          segments,
          audioStatus?.recordingId ?? noteId,
          audioStatus?.startedAt,
          audioStatus?.tracks
        );
        const response = await window.electronAPI?.meetingAudioSpan?.(noteId, track, from, to);
        if (!playbackRef.current?.isCurrent(request)) return;
        if (!response?.wav) {
          setAudioMessage(
            t(
              `meetingAudio.${response?.state === "not_flushed" ? "notFlushed" : response?.state === "gap" ? "gap" : "unavailable"}`
            )
          );
          refreshAudio();
          return;
        }
        const binary = atob(response.wav);
        const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
        const url = URL.createObjectURL(new Blob([bytes], { type: "audio/wav" }));
        const player = new Audio(url);
        if (!playbackRef.current?.install(request, url, player)) return;
        player.onended = () => {
          if (playbackRef.current?.isCurrent(request)) setPlayingRowId(null);
        };
        await player.play();
        if (!playbackRef.current?.isCurrent(request)) return;
        setPlayingRowId(segment.id);
        setAudioMessage(response.partial ? t("meetingAudio.partial") : "");
      } catch (error) {
        setAudioMessage(
          t(
            error instanceof PlaybackUnavailableError
              ? `meetingAudio.${error.reason}`
              : "meetingAudio.unavailable"
          )
        );
      }
    },
    [noteId, audioStatus, playingRowId, refreshAudio, t, segments]
  );
  const deleteAudio = useCallback(async () => {
    if (noteId == null || !audioStatus) return;
    const size = `${new Intl.NumberFormat().format(audioStatus.bytes)} B`;
    if (!window.confirm(t("meetingAudio.confirmDelete", { size }))) return;
    playbackRef.current?.invalidate();
    statusRequestRef.current++;
    setPlayingRowId(null);
    try {
      const result = await window.electronAPI?.meetingAudioDelete?.(noteId);
      if (result?.state !== "deleted") setAudioMessage(t("meetingAudio.unavailable"));
    } catch {
      setAudioMessage(t("meetingAudio.unavailable"));
    }
    refreshAudio();
  }, [noteId, audioStatus, refreshAudio, t]);
  const [sourceChips, setSourceChips] = useState<{ noteId: number; rows: Commitment[] } | null>(
    null
  );
  useEffect(() => {
    if (noteId == null) {
      setSourceChips(null);
      return;
    }
    let active = true;
    const refresh = () => {
      const request =
        typeof window !== "undefined"
          ? window.electronAPI?.commitmentsForNote?.(noteId)
          : undefined;
      if (!request) {
        if (active) setSourceChips({ noteId, rows: [] });
        return;
      }
      void request
        .then((rows) => {
          if (active) setSourceChips({ noteId, rows });
        })
        .catch(() => {
          if (active) setSourceChips({ noteId, rows: [] });
        });
    };
    refresh();
    const off =
      typeof window !== "undefined"
        ? window.electronAPI?.onCommitmentsUpdated?.(refresh)
        : undefined;
    // Scheduled mute expiry refreshes the store without emitting an IPC update.
    const offStore = useTodosStore.subscribe((state, previous) => {
      if (state.rows !== previous.rows) refresh();
    });
    return () => {
      active = false;
      off?.();
      offStore();
    };
  }, [noteId]);
  const chipsByIndex = useMemo(
    () => sourceChipsByIndex(sourceChips && sourceChips.noteId === noteId ? sourceChips.rows : []),
    [sourceChips, noteId]
  );
  const openSourceTodos = useCallback(() => {
    if (noteId != null && typeof window !== "undefined")
      void window.electronAPI?.commitmentsOpenTodos?.({ kind: "note", value: String(noteId) });
  }, [noteId]);
  const hasContent = segments.length > 0 || Boolean(micPartial) || Boolean(systemPartial);
  const reviewCount = segments.filter(
    (segment) =>
      segment.uncertainty || segment.speakerReviewRequired || segment.quarantinedCorrections?.length
  ).length;
  const shownIndexes = useMemo(() => {
    if (!reviewOnly) return segments.map((_, index) => index);
    const indexes = new Set<number>();
    segments.forEach((segment, index) => {
      if (
        !segment.uncertainty &&
        !segment.speakerReviewRequired &&
        !segment.quarantinedCorrections?.length
      )
        return;
      if (index > 0) indexes.add(index - 1);
      indexes.add(index);
      if (index + 1 < segments.length) indexes.add(index + 1);
    });
    return [...indexes].sort((a, b) => a - b);
  }, [segments, reviewOnly]);
  // The scroller mounts only once content exists, and a recording opens with
  // partials before its first final segment — the follow effect must re-run on
  // that mount too, or it runs against a null node and never attaches its
  // resize observer.
  const followDep = useMemo(() => ({ segments, hasContent }), [segments, hasContent]);
  const {
    scrollRef,
    handleScroll,
    handleWheel,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
  } = useStickToBottom<HTMLDivElement>(followDep);

  // Rows are keyed by segment id, not index: segments are inserted by timestamp
  // and retracted mid-list, which would misalign an index-keyed size cache.
  const virtualizer = useVirtualizer({
    count: shownIndexes.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW_PX,
    getItemKey: (index) => segments[shownIndexes[index]].id,
    initialRect: INITIAL_VIEWPORT_RECT,
    overscan: 8,
  });
  const totalSize = virtualizer.getTotalSize();
  useEffect(() => {
    if (!focusRowId) return;
    const index = shownIndexes.findIndex((i) => segments[i]?.id === focusRowId);
    if (index < 0) return;
    virtualizer.scrollToIndex(index, { align: "center" });
    const timer = window.setTimeout(
      () =>
        document
          .querySelector<HTMLElement>(`[data-speaker-row-id="${CSS.escape(focusRowId)}"]`)
          ?.focus(),
      80
    );
    return () => window.clearTimeout(timer);
  }, [focusRowId, shownIndexes, segments, virtualizer]);

  const systemPartialSpeakerLabel =
    systemPartialSpeakerName ||
    (systemPartialSpeakerId
      ? t("notes.speaker.unknownNumber", { n: getSpeakerNumber(systemPartialSpeakerId) })
      : undefined);
  const systemPartialSpeakerState = systemPartialSpeakerId
    ? systemPartialSpeakerName
      ? "confirmed"
      : "provisional"
    : undefined;

  // Per-segment derivations hoisted out of the row map: rows receive them as
  // stable props, so partial ticks (which change neither input) skip every row.
  const youLabel = t("notes.speaker.you");
  const recorderLabel = recorderLabelProp ?? youLabel;
  const rowMeta = useMemo(
    () =>
      segments.map((segment) => ({
        key: `${getEffectiveSpeakerKey(segment, speakerMappings, youLabel)}:${segment.recorderName ?? ""}`,
        activeName: resolveSegmentSpeakerName(segment, speakerMappings),
        isNameFromMapping:
          !isTranscriptSpeakerLocked(segment) &&
          !segment.diarizationRunId &&
          !!segment.speaker &&
          !(segment.speaker === "you" && segment.recorderName) &&
          !!speakerMappings?.[segment.speaker],
        selfSide: isSelfSideSegment(segment, speakerMappings, youLabel),
      })),
    [segments, speakerMappings, youLabel]
  );

  const clusterCounts = useMemo(() => {
    const runs = new Map<
      TranscriptSegment["diarizationRunId"],
      Map<TranscriptSegment["speaker"], { total: number; selected: number }>
    >();
    for (const row of segments) {
      let clusters = runs.get(row.diarizationRunId);
      if (!clusters) runs.set(row.diarizationRunId, (clusters = new Map()));
      const count = clusters.get(row.speaker) || { total: 0, selected: 0 };
      count.total++;
      if (selectedSegmentIds?.has(row.id)) count.selected++;
      clusters.set(row.speaker, count);
    }
    return runs;
  }, [segments, selectedSegmentIds]);

  const colorByKey = useMemo(() => {
    const map = new Map<string, number>();
    let nextIdx = 0;
    segments.forEach((segment, i) => {
      if (segment.source === "mic" && !segment.speaker) return;
      // Bubbles on the user's side aren't colored, so they take no slot.
      if (rowMeta[i].selfSide) return;
      const key = rowMeta[i].key;
      if (!map.has(key)) {
        map.set(key, nextIdx % SPEAKER_BORDER_COLORS.length);
        nextIdx += 1;
      }
    });
    return map;
  }, [segments, rowMeta]);

  // First profile with an id per display name — mirrors the .find() each row did.
  const profilesByName = useMemo(() => {
    const map = new Map<string, SpeakerProfileLite>();
    for (const profile of speakerProfiles ?? []) {
      if (profile.id != null && !map.has(profile.display_name)) {
        map.set(profile.display_name, profile);
      }
    }
    return map;
  }, [speakerProfiles]);

  const roster = useMemo(
    () =>
      extractMeetingSpeakerRoster({
        segments,
        speakerMappings,
        youLabel,
        recorderLabel,
        formatSpeakerNumber: (n) => t("notes.speaker.label", { n }),
        colorByKey,
        paletteSize: SPEAKER_COLORS.length,
      }),
    [segments, speakerMappings, youLabel, recorderLabel, t, colorByKey]
  );

  const rosterByKey = useMemo(() => {
    const map = new Map<string, MeetingSpeakerRosterEntry>();
    for (const entry of roster.entries) {
      map.set(entry.key, entry);
    }
    return map;
  }, [roster.entries]);

  const shouldRenderRoster =
    (showSpeakerRoster ?? Boolean(onMapSpeaker)) &&
    roster.hasRemoteOrDiarizedSpeakers &&
    roster.entries.length > 0;
  const micMutedStatus = isRecording && micMuted && (
    <span
      role="status"
      className="flex items-center gap-1 rounded-md bg-amber-surface px-1.5 py-0.5 text-xs text-amber"
    >
      <MicOff size={12} className="shrink-0 text-amber-solid" />
      {t("notes.editor.micMuted")}
    </span>
  );

  const showSpeakerBar = Boolean(isDiarizing || (isRecording && sessionDiarizationEnabled));

  const showAssumedHint =
    !isDiarizing &&
    sessionDiarizationEnabled &&
    sessionExpectedCount == null &&
    !(participants && participants.length > 0) &&
    !userTouchedStepper;
  const speakerBar = showSpeakerBar && (
    <div className={cn("shrink-0 px-4 pt-2 mb-1.5", contentClassName)}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5 rounded-lg border border-default/70 bg-surface-primary/40 text-xs text-primary">
        <div className="flex items-center gap-1.5 min-w-0">
          {isDiarizing ? (
            <Loader2 size={12} className="animate-spin text-secondary shrink-0" />
          ) : (
            <Sparkles size={12} className="shrink-0 text-brand-solid" />
          )}
          <span className="truncate">
            {isDiarizing ? t("notes.speaker.pill.finalizing") : t("notes.speaker.pill.identifying")}
          </span>
          {showAssumedHint && (
            <span className="text-secondary truncate">
              {/* The capture device can be active while the room is silent or
                  the identification model is unavailable. */}
              {t(
                liveSpeakerDetectionActive
                  ? "notes.speaker.pill.assumedHintAuto"
                  : "notes.speaker.pill.assumedHint"
              )}
            </span>
          )}
        </div>
        {micMutedStatus}
        <div className="flex-1" />
        {!isDiarizing && (
          <div className="flex items-center gap-1.5">
            <span className="text-secondary">{t("notes.speaker.pill.speakersLabel")}</span>
            <div className="flex items-center gap-0.5 rounded-md border border-default bg-surface-primary/60">
              <button
                onClick={() => onSetSessionExpectedCount?.((sessionExpectedCount ?? 2) - 1)}
                disabled={sessionExpectedCount == null || sessionExpectedCount <= 1}
                className="px-1.5 py-0.5 rounded-s-md hover:bg-accent-solid focus-visible:bg-accent-solid focus-visible:outline-none disabled:opacity-30 disabled:pointer-events-none transition-colors"
                aria-label={t("notes.speaker.pill.decAria")}
              >
                −
              </button>
              <span className="px-1.5 tabular-nums" aria-live="polite">
                {sessionExpectedCount === 1
                  ? t("notes.speaker.pill.justYou")
                  : (sessionExpectedCount ?? t("notes.speaker.scope.unknown"))}
              </span>
              <button
                onClick={() => onSetSessionExpectedCount?.((sessionExpectedCount ?? 1) + 1)}
                disabled={sessionExpectedCount != null && sessionExpectedCount >= MAX_SPEAKER_COUNT}
                className="px-1.5 py-0.5 rounded-e-md hover:bg-accent-solid focus-visible:bg-accent-solid focus-visible:outline-none disabled:opacity-30 disabled:pointer-events-none transition-colors"
                aria-label={t("notes.speaker.pill.incAria")}
              >
                +
              </button>
            </div>
          </div>
        )}
        {!isDiarizing && (
          <Tooltip content={t("notes.speaker.pill.sharedMicTooltip")}>
            <div className="flex items-center gap-1.5">
              <span
                onClick={() => onSetSessionSharedMic?.(!sessionSharedMic)}
                className="inline-flex items-center gap-1 text-secondary hover:text-primary active:scale-[0.98] cursor-pointer select-none transition-colors"
              >
                <Users size={11} className="shrink-0" />
                <span>{t("notes.speaker.pill.sharedMic")}</span>
              </span>
              <div className="scale-75 -my-1">
                <Toggle
                  ariaLabel={t("notes.speaker.pill.sharedMicAria")}
                  checked={sessionSharedMic}
                  onChange={(next) => onSetSessionSharedMic?.(next)}
                />
              </div>
            </div>
          </Tooltip>
        )}
      </div>
    </div>
  );
  if (!hasContent) {
    return (
      <div className="h-full flex flex-col">
        {speakerBar}
        {audioStatus && audioStatus.state !== "unavailable" && (
          <div className="px-4 py-2 text-xs text-secondary" role="status">
            {t(
              `meetingAudio.${
                ["expired", "deleted", "evicted", "incomplete"].includes(audioStatus.state)
                  ? audioStatus.state
                  : audioStatus.state === "key_unavailable"
                    ? "keyUnavailable"
                    : "storage"
              }`,
              {
                used: ((audioUsage?.usedBytes || 0) / 1_000_000).toFixed(3),
                budget: ((audioUsage?.budgetBytes || 0) / 1_000_000).toFixed(3),
              }
            )}
            {audioUsage && readOnly && (
              <span className="ms-2">{t("meetingAudio.readOnlyPolicy")}</span>
            )}
            {!readOnly &&
              (audioStatus.state === "complete" || audioStatus.state === "incomplete") && (
                <button
                  type="button"
                  onClick={() => void deleteAudio()}
                  className="ms-2 underline focus-visible:ring-2 focus-visible:ring-focus"
                >
                  {t("meetingAudio.delete")}
                </button>
              )}
          </div>
        )}
        <div className="flex-1 flex items-center justify-center px-5">
          <p className="text-xs text-secondary/70 select-none">
            {t("notes.editor.conversationWillAppear")}
          </p>
          {micMutedStatus}
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col">
      {audioStatus && (
        <div
          className="shrink-0 flex flex-wrap items-center gap-2 px-4 py-1 text-[11px] text-secondary"
          role="status"
        >
          {audioUsage && (
            <span>
              {t("meetingAudio.storage", {
                used: (audioUsage.usedBytes / 1_000_000).toFixed(3),
                budget: (audioUsage.budgetBytes / 1_000_000).toFixed(3),
              })}
            </span>
          )}
          {(audioStatus.state === "incomplete" || audioStatus.state === "key_unavailable") && (
            <span>
              {audioStatus.reason?.includes("key")
                ? t("meetingAudio.keyUnavailable")
                : t("meetingAudio.incomplete")}
            </span>
          )}
          {audioUsage && readOnly && <span>{t("meetingAudio.readOnlyPolicy")}</span>}
          {audioUsage && !readOnly && (
            <>
              <span className="flex items-center gap-1">
                {t("meetingAudio.retention")}
                <Select
                  value={String(audioUsage.days)}
                  onValueChange={(value) => {
                    void window.electronAPI
                      ?.meetingAudioSetPolicy?.({
                        days: Number(value) as 3 | 7 | 30,
                        budgetBytes: audioUsage.budgetBytes,
                      })
                      ?.then(refreshAudio)
                      .catch(() => setAudioMessage(t("meetingAudio.unavailable")));
                  }}
                >
                  <SelectTrigger
                    aria-label={t("meetingAudio.retention")}
                    className="h-8 w-auto gap-2"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[3, 7, 30].map((days) => (
                      <SelectItem key={days} value={String(days)}>
                        {days} {t("meetingAudio.days")}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </span>
              <span className="flex items-center gap-1">
                {t("meetingAudio.budget")}
                <Select
                  value={String(audioUsage.budgetBytes)}
                  onValueChange={(value) => {
                    void window.electronAPI
                      ?.meetingAudioSetPolicy?.({
                        days: audioUsage.days,
                        budgetBytes: Number(value),
                      })
                      ?.then(refreshAudio)
                      .catch(() => setAudioMessage(t("meetingAudio.unavailable")));
                  }}
                >
                  <SelectTrigger aria-label={t("meetingAudio.budget")} className="h-8 w-auto gap-2">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[500_000_000, 2 * 1024 * 1024 * 1024, 10_000_000_000].map((bytes) => (
                      <SelectItem key={bytes} value={String(bytes)}>
                        {(bytes / 1_000_000_000).toFixed(1)} GB
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </span>
              {audioUsage.evictions.length > 0 && (
                <span>
                  {t("meetingAudio.evictedNotes", {
                    titles: audioUsage.evictions
                      .slice(0, 3)
                      .map((item) => item.title)
                      .join(", "),
                  })}
                </span>
              )}
            </>
          )}
          {!readOnly &&
            (audioStatus.state === "complete" ||
              audioStatus.state === "incomplete" ||
              audioStatus.state === "recording") && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    if (noteId != null)
                      void window.electronAPI
                        ?.meetingAudioSetKeep?.(noteId, !audioStatus.keep)
                        ?.then(refreshAudio)
                        .catch(() => setAudioMessage(t("meetingAudio.unavailable")));
                  }}
                  className="underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-focus"
                >
                  {t(audioStatus.keep ? "meetingAudio.unkeep" : "meetingAudio.keep")}
                </button>
                {audioStatus.state !== "recording" && (
                  <button
                    type="button"
                    onClick={() => void deleteAudio()}
                    className="underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    {t("meetingAudio.delete")}
                  </button>
                )}
              </>
            )}
          {noteId != null && (
            <button
              type="button"
              className="underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-focus"
              onClick={() =>
                void window.electronAPI
                  ?.exportMeetingCalibration?.(noteId)
                  .then((result) => {
                    if (result?.success)
                      setAudioMessage(
                        t("meetingAudio.calibrationExported", { folder: result.folder })
                      );
                    else if (!result?.canceled)
                      setAudioMessage(result?.error || t("meetingAudio.unavailable"));
                  })
                  .catch(() => setAudioMessage(t("meetingAudio.unavailable")))
              }
            >
              {t("meetingAudio.exportCalibration")}
            </button>
          )}
          {audioMessage && <span>{audioMessage}</span>}
        </div>
      )}
      {speakerBar}
      {!showSpeakerBar && micMutedStatus}
      {shouldRenderRoster && (
        <MeetingSpeakerRosterBar
          entries={roster.entries}
          speakerProfiles={speakerProfiles}
          participants={participants}
          isRecording={Boolean(isRecording || isDiarizing)}
          onMapSpeaker={onMapSpeaker}
          onRenameRosterEntry={onRenameRosterEntry}
          onConfirmSuggestion={onConfirmSuggestion}
          onDismissSuggestion={onDismissSuggestion}
          onMergeSpeakers={onMergeSpeakers}
          onMergeRosterEntry={onMergeRosterEntry}
          contentClassName={contentClassName}
          t={t}
        />
      )}
      {isRecording &&
        sessionDiarizationEnabled &&
        speakerProfiles?.every((profile) => !profile.voice_usable) && (
          <p className={cn("px-7 pb-2 text-xs text-secondary", contentClassName)}>
            {t("notes.speaker.noApprovedVoices")}
          </p>
        )}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        className="flex-1 min-h-0 overflow-y-auto pt-2 agent-chat-scroll pb-[var(--floating-inset,96px)]"
      >
        <div className={cn("px-4", contentClassName)}>
          <div style={{ height: totalSize, width: "100%", position: "relative" }}>
            {virtualizer.getVirtualItems().map((virtualItem) => {
              const i = shownIndexes[virtualItem.index];
              const segment = segments[i];
              const { key, activeName, isNameFromMapping, selfSide } = rowMeta[i];
              const isSystemSpeaker = !!segment.speaker && !selfSide;
              let audioUnavailableReason: "timebase" | "gap" | "track" | undefined;
              if (
                audioStatus?.tracks &&
                ["complete", "incomplete", "recording"].includes(audioStatus.state) &&
                noteId != null &&
                (segment.audioSpan || segment.timestamp != null)
              ) {
                try {
                  playbackRange(
                    segment,
                    segments,
                    audioStatus.recordingId ?? noteId,
                    audioStatus.startedAt,
                    audioStatus.tracks
                  );
                } catch (error) {
                  if (error instanceof PlaybackUnavailableError)
                    audioUnavailableReason = error.reason;
                }
              }
              return (
                <div
                  key={segment.id}
                  data-speaker-row-id={segment.id}
                  tabIndex={-1}
                  data-index={virtualItem.index}
                  ref={virtualizer.measureElement}
                  className="pb-1.5 focus:outline-none focus:ring-2 focus:ring-brand-solid/50 focus:rounded-md"
                  style={{
                    position: "absolute",
                    top: 0,
                    left: 0,
                    width: "100%",
                    transform: `translateY(${virtualItem.start}px)`,
                  }}
                >
                  <SegmentRow
                    segment={segment}
                    sourceChips={chipsByIndex.get(i)}
                    onOpenSourceTodos={noteId == null ? undefined : openSourceTodos}
                    selfSide={selfSide}
                    recorderLabel={recorderLabel}
                    sameSpeaker={
                      i > 0 &&
                      rowMeta[i - 1].key === key &&
                      rowMeta[i - 1].selfSide === selfSide &&
                      (rowMeta[i - 1].isNameFromMapping === isNameFromMapping ||
                        !isYouSpeakerName(activeName ?? "", youLabel) ||
                        (segment.recorderName || recorderLabel) === youLabel)
                    }
                    isFirst={i === 0}
                    isNewest={i === segments.length - 1}
                    colorIdx={isSystemSpeaker ? (colorByKey.get(key) ?? 0) : 0}
                    isSelected={selectedSegmentIds?.has(segment.id) ?? false}
                    activeName={activeName}
                    isNameFromMapping={isNameFromMapping}
                    matchedProfile={activeName ? profilesByName.get(activeName) : undefined}
                    speakerProfiles={speakerProfiles}
                    participants={participants}
                    clusterTurnCount={
                      segment.speaker ? (roster.turnCountBySpeakerId.get(segment.speaker) ?? 1) : 1
                    }
                    rosterEntry={rosterByKey.get(key)}
                    rosterEntries={roster.entries}
                    isRecording={Boolean(isRecording || isDiarizing)}
                    onRenameRosterEntry={onRenameRosterEntry}
                    onAssignSegment={onAssignSegment}
                    onAssignSegmentCluster={onAssignSegmentCluster}
                    onMergeSpeakers={onMergeSpeakers}
                    onMergeRosterEntry={onMergeRosterEntry}
                    onSplitSegment={onSplitSegment}
                    onMapSpeaker={onMapSpeaker}
                    onAssignSpeakerScope={onAssignSpeakerScope}
                    onSplitCluster={onSplitCluster}
                    onUndoCorrection={onUndoCorrection}
                    selectedRowIds={selectedSegmentIds}
                    selectedClusterCount={
                      clusterCounts.get(segment.diarizationRunId)?.get(segment.speaker)?.selected ??
                      0
                    }
                    clusterRowCount={
                      clusterCounts.get(segment.diarizationRunId)?.get(segment.speaker)?.total ?? 0
                    }
                    onConfirmSuggestion={onConfirmSuggestion}
                    onDismissSuggestion={onDismissSuggestion}
                    onAttachSpeakerEmail={onAttachSpeakerEmail}
                    onToggleSelect={onToggleSelect}
                    t={t}
                    audioState={
                      audioStatus?.state === "unavailable" ? undefined : audioStatus?.state
                    }
                    audioUnavailableReason={audioUnavailableReason}
                    playing={playingRowId === segment.id}
                    onPlayAudio={
                      segment.audioSpan || audioStatus?.startedAt != null ? playAudio : undefined
                    }
                  />
                </div>
              );
            })}
          </div>

          <div className="flex flex-col gap-1.5">
            {[
              { text: micPartial, source: "mic" as const, speakerLabel: undefined },
              {
                text: systemPartial,
                source: "system" as const,
                speakerLabel: systemPartialSpeakerLabel,
              },
            ].map(
              ({ text, source, speakerLabel }) =>
                text && (
                  <PartialBubble
                    key={source}
                    text={text}
                    source={source}
                    speakerLabel={speakerLabel}
                    speakerState={source === "system" ? systemPartialSpeakerState : undefined}
                    t={t}
                  />
                )
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
