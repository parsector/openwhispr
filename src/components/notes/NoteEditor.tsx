import { parseTranscriptSegments } from "../../utils/parseTranscriptSegments";
import {
  prepareAutomaticSpeakerScope,
  resolveAutomaticSpeaker,
} from "../../helpers/automaticSpeakerAttribution";
import { restoreTranscriptSpeakerRows } from "../../utils/transcriptSpeakerState";
import { resolveSpeakerRoster } from "../../helpers/speakerRosterPolicy";
import {
  useState,
  useRef,
  useEffect,
  useMemo,
  useCallback,
  useContext,
  type ComponentProps,
} from "react";
import { useTranslation } from "react-i18next";
import { useUiLocale } from "../../hooks/useUiLocale";
import { usePolicySnapshot, useTranscriptionChoiceRefusal } from "../../hooks/usePolicy";
import { openProviderSettings } from "../../utils/describeProviderError";
import { meetingRecordingRefusal } from "../../stores/policyRules";
import {
  Loader2,
  Clock,
  FileText,
  Sparkles,
  AlignLeft,
  MessageSquareText,
  Link2,
  Lock,
  FolderOpen,
  Search,
  Plus,
  Check,
  ChevronDown,
  ShieldCheck,
  Users,
  AlertTriangle,
  X,
} from "../icons";
import ShareNoteDialog, { type NoteExportOption } from "./ShareNoteDialog";
import { reconcileLocalShareState } from "./shareNoteRules";
import {
  canOrganizeNote,
  noteCapabilities,
  resolveNotePermission,
  type NoteAclState,
} from "../../lib/notePermissions";
import { ownsNote } from "../../lib/spacePermissions";
import SpaceSettingsDialog from "./SpaceSettingsDialog";
import {
  markNoteEdited,
  useShareCacheEntry,
  useNoteConflict,
  useSpaces,
  clearNoteConflict,
  navigateToContainer,
  persistNoteShareState,
  updateNoteInStore,
  updateShareCache,
} from "../../stores/noteStore";
import { NoteSharingService } from "../../services/NoteSharingService";
import { acknowledgeNoteContentCommitted } from "../../stores/noteReadStore";
import { fetchSpaceRoster, useSpaceRoster } from "../../hooks/useSpaceRoster";
import { useAuth } from "../../hooks/useAuth";
import { RichTextEditor } from "../ui/RichTextEditor";
import { NoteBacklinks } from "../ui/editorBlocks/NoteBacklinks";
import type { Editor } from "@tiptap/react";
import { MeetingTranscriptChat, SelectionBar } from "./MeetingTranscriptChat";
import {
  dismissConnectionStartFailure,
  useMeetingRecordingStore,
  useIsNoteDiarizing,
  mergeCommittedSpeakerRows,
  restoreSpeakerIdentityCache,
  getActiveRecordingSessionId,
  persistLiveTranscript,
  setSpeakerCorrectionPending,
  watchConnectionStartStatus,
  type TranscriptSegment,
} from "../../stores/meetingRecordingStore";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "../ui/dropdown-menu";
import { cn } from "../lib/utils";
import { PAGE_CONTENT_WIDTH_CLASS } from "../ui/pageWidth";
import {
  SPLIT_BUTTON_DIVIDER_CLASS,
  SPLIT_BUTTON_GROUP_CLASS,
  SPLIT_BUTTON_SEGMENT_CLASS,
} from "../ui/splitButton";
import type { CalendarEvent } from "../../types/calendar";
import type { NoteItem, FolderItem, ActionItem, ActionKind } from "../../types/electron";
import type { ActionProcessingState } from "../../hooks/useActionProcessing";
import type { NoteActionProgress } from "../../stores/actionProcessingStore";
import ActionProcessingOverlay from "./ActionProcessingOverlay";
import NoteBottomBar from "./NoteBottomBar";
import NoteRecordControl, { RecordingWave } from "./NoteRecordControl";
import MicMuteButton from "./MicMuteButton";
import ThemedEmptyIllustration from "../ui/ThemedEmptyIllustration";
import transcriptsEmptyLight from "../../assets/empty-states/notes-transcripts-light.svg";
import transcriptsEmptyDark from "../../assets/empty-states/notes-transcripts-dark.svg";
import { Button } from "../ui/button";
import { ToastContext } from "../ui/useToast";
import EmbeddedChat, { type EmbeddedChatMode } from "./EmbeddedChat";
import { useEmbeddedChat } from "../../hooks/useEmbeddedChat";
import ActionChips from "./ActionChips";
import ActionPicker from "./ActionPicker";
import { getActionIcon } from "./actionIcons";
import TemplatePicker from "./TemplatePicker";
import PreSummaryTemplateCallout from "./PreSummaryTemplateCallout";
import {
  getActionCta,
  getActionDescription,
  getActionName,
  initializeActions,
  resolveTemplate,
  useActionsOfKind,
} from "../../stores/actionStore";
import { compileChatActionPrompt } from "../../helpers/templatePrompts";
import type { SlashCommand } from "../chat/slashCommands";
import { formatNoteDate, formatRelativeTime, formatShortDate } from "../../utils/dateFormatting";
import { collectKnownPeople, type MeetingIdentity } from "../../utils/llmTranscript";
import {
  isNoteRecorder,
  noteRecorderUserId,
  recorderTranscriptLabel,
  resolveNoteRecorder,
  resolveSpeakerAssignmentName,
} from "../../utils/noteRecorder";
import { noteChatTranscript } from "../../utils/transcriptEvidence";
import { parseTranscriptSegmentsWithMigration } from "../../utils/parseTranscriptSegments";

import {
  applyTranscriptSpeakerPatch,
  isYouSpeakerName,
  lockTranscriptSpeaker,
  serializeTranscriptSegments,
} from "../../utils/transcriptSpeakerState";
import NoteParticipants from "./NoteParticipants";
import { parseNoteParticipants } from "../../utils/noteAttendees";
import { observeFloatingChatLayout } from "./floatingChatLayout";
import {
  MEETING_RECORDING_REFUSAL_KEYS,
  NOTE_META_CHIP_CLASS,
  folderMatchesQuery,
  folderPathLabel,
  shouldOfferMeetingSummary,
} from "./shared";

const SEGMENT_BUTTON_CLASS =
  "relative z-1 flex h-[26px] items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors duration-150 @max-[400px]/note-editor:gap-1 @max-[400px]/note-editor:px-2 @max-[400px]/note-editor:text-[11px] @max-[330px]/note-editor:[&>svg]:hidden @max-[330px]/note-editor:[&>span[aria-hidden]]:hidden";

const TRANSCRIPT_EXPORT_LABEL_KEYS = {
  txt: "notes.editor.asTranscriptText",
  srt: "notes.editor.asSubtitles",
  md: "notes.editor.asTranscriptMarkdown",
  json: "notes.editor.asJson",
} as const;
const NOTE_EXPORT_LABEL_KEYS = {
  md: "notes.editor.asMarkdown",
  txt: "notes.editor.asPlainText",
} as const;

export interface Enhancement {
  content: string;
  isStale: boolean;
  onChange: (sourceNoteId: number, content: string) => void;
}

type MeetingViewMode = "raw" | "transcript" | "enhanced";

type SpeakerProfileOption = {
  id?: number;
  display_name: string;
  email: string | null;
  voice_usable?: number;
};

function buildKnownSpeakers(
  profiles: SpeakerProfileOption[],
  segments: TranscriptSegment[],
  mappings: Record<string, string>
): SpeakerProfileOption[] {
  const seen = new Set<string>();
  const list: SpeakerProfileOption[] = [];
  for (const p of profiles) {
    const key = p.display_name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(p);
  }
  for (const segment of segments) {
    if (!segment.speaker) continue;
    const name = mappings[segment.speaker] || segment.speakerName;
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ display_name: name, email: null });
  }
  return list;
}

type LiveMeetingTranscriptChatProps = Omit<
  ComponentProps<typeof MeetingTranscriptChat>,
  | "segments"
  | "micPartial"
  | "systemPartial"
  | "systemPartialSpeakerId"
  | "systemPartialSpeakerName"
  | "micMuted"
>;

// Subscribes to live transcript state at this leaf so per-update re-renders
// don't reach the editor/chat (which would drop text selection).
function LiveMeetingTranscriptChat({
  speakerProfiles,
  speakerMappings,
  ...props
}: LiveMeetingTranscriptChatProps) {
  const segments = useMeetingRecordingStore((s) => s.segments);
  const micPartial = useMeetingRecordingStore((s) => s.micPartial);
  const systemPartial = useMeetingRecordingStore((s) => s.systemPartial);
  const systemPartialSpeakerId = useMeetingRecordingStore((s) => s.systemPartialSpeakerId);
  const systemPartialSpeakerName = useMeetingRecordingStore((s) => s.systemPartialSpeakerName);
  const micMuted = useMeetingRecordingStore((s) => s.micMuted);

  const knownSpeakers = useMemo(
    () => buildKnownSpeakers(speakerProfiles ?? [], segments, speakerMappings ?? {}),
    [segments, speakerMappings, speakerProfiles]
  );

  return (
    <MeetingTranscriptChat
      {...props}
      segments={segments}
      micPartial={micPartial}
      systemPartial={systemPartial}
      systemPartialSpeakerId={systemPartialSpeakerId}
      systemPartialSpeakerName={systemPartialSpeakerName}
      micMuted={micMuted}
      speakerMappings={speakerMappings}
      speakerProfiles={knownSpeakers}
    />
  );
}

interface NoteEditorProps {
  note: NoteItem;
  /** Reports the note only after its editor commits, including standalone mounts. */
  onNoteContentCommitted?: (noteId: number) => void;
  onTitleChange: (sourceNoteId: number, title: string) => void;
  onContentChange: (sourceNoteId: number, content: string) => void;
  isSaving: boolean;
  isRecording: boolean;
  isProcessing: boolean;
  recordingAllowed?: boolean;
  onStartRecording: () => void;
  onStopRecording: () => void;
  onExportNote?: (format: "md" | "txt") => void;
  /** recorderLabel names the original recorder when someone else exports the note. */
  onExportTranscript?: (format: "txt" | "srt" | "json" | "md", recorderLabel?: string) => void;
  enhancement?: Enhancement;
  /** Runs a template, or an action that edits the summary, on this note. */
  pendingSummaryAction?: ActionItem | null;
  onQueuePendingSummary?: (noteId: number, action: ActionItem) => void;
  onClearPendingSummary?: (noteId: number) => void;
  sessionSharedMic?: boolean;
  onSetSessionSharedMic?: (sharedMic: boolean) => void;
  onRunNoteAction?: (action: ActionItem) => void;
  onManageActions?: (kind: ActionKind) => void;
  actionProcessingState?: ActionProcessingState;
  actionName?: string | null;
  actionProgress?: NoteActionProgress | null;
  onCancelAction?: () => void;
  diarizationSessionId?: string | null;
  onLiveSpeakerLock?: (speakerId: string, displayName: string, recorderName?: string) => void;
  sessionDiarizationEnabled?: boolean;
  sessionExpectedCount?: number;
  userTouchedStepper?: boolean;
  liveSpeakerDetectionActive?: boolean;
  onSetSessionDiarizationEnabled?: (enabled: boolean) => void;
  onSetSessionExpectedCount?: (count: number) => void;
  folderName?: string | null;
  /** The linked event's stored row; undefined while it is being looked up. */
  linkedEvent?: CalendarEvent | null;
  folders?: FolderItem[];
  onMoveToFolder?: (noteId: number, folderId: number) => void;
  onCreateFolderAndMove?: (noteId: number, folderName: string) => void;
  /** Cancels the owner's debounced autosaves before an external copy is applied. */
  onCancelPendingSaves?: (noteId: number) => void;
  /** Saves the owner's debounced autosaves now; rejects when a save fails. */
  onFlushPendingSaves?: (noteId: number) => Promise<void>;
}

export default function NoteEditor({
  note,
  onNoteContentCommitted = acknowledgeNoteContentCommitted,
  onTitleChange,
  onContentChange,
  isSaving,
  isRecording,
  isProcessing,
  recordingAllowed = true,
  onStartRecording,
  onStopRecording,
  onExportNote,
  onExportTranscript,
  enhancement,
  onRunNoteAction,
  onManageActions,
  actionProcessingState,
  actionName,
  actionProgress,
  onCancelAction,
  pendingSummaryAction,
  onQueuePendingSummary,
  onClearPendingSummary,
  sessionSharedMic,
  onSetSessionSharedMic,
  onLiveSpeakerLock,
  sessionDiarizationEnabled,
  sessionExpectedCount,
  userTouchedStepper,
  liveSpeakerDetectionActive,
  onSetSessionDiarizationEnabled,
  onSetSessionExpectedCount,
  folderName,
  linkedEvent,
  folders,
  onMoveToFolder,
  onCreateFolderAndMove,
  onCancelPendingSaves,
  onFlushPendingSaves,
}: NoteEditorProps) {
  // Effects run only after this editor commits. Onboarding, suspended renders
  // and abandoned note selections cannot acknowledge an unseen document.
  useEffect(() => {
    onNoteContentCommitted(note.id);
  }, [note.id, onNoteContentCommitted]);
  const { t } = useTranslation();
  const toast = useContext(ToastContext)?.toast;
  const [routineLinks, setRoutineLinks] =
    useState<Awaited<ReturnType<Window["electronAPI"]["routineNoteLinks"]>>>(null);
  useEffect(() => {
    let active = true;
    void window.electronAPI.routineNoteLinks?.(note.id).then((links) => {
      if (active) setRoutineLinks(links);
    });
    return () => {
      active = false;
    };
  }, [note.id]);
  const locale = useUiLocale();
  const connectionStartStatus = useMeetingRecordingStore((state) =>
    state.recordingNoteId === note.id ? state.connectionStartStatus : null
  );
  const handleStartRecording = (): void => {
    dismissConnectionStartFailure();
    markNoteEdited(note.id);
    onStartRecording();
  };
  const handleRetryConnection = (): void => {
    handleStartRecording();
  };
  const recordingRefusal = meetingRecordingRefusal(usePolicySnapshot());
  const recordingChoiceRefusal = useTranscriptionChoiceRefusal("meeting");
  // An upload's transcription lives in its transcript, so until the user writes
  // notes it opens there rather than on an empty "Your notes".
  const opensOnTranscript =
    note.note_type === "upload" && !!note.transcript && !note.content.trim();
  const defaultViewMode: MeetingViewMode = enhancement
    ? "enhanced"
    : opensOnTranscript
      ? "transcript"
      : "raw";
  const [selectedViewMode, setSelectedViewMode] = useState<MeetingViewMode>(defaultViewMode);
  const [selectedViewNoteId, setSelectedViewNoteId] = useState(note.id);
  // Reset with the note render. A deferred frame can otherwise overwrite a
  // tab the user has already selected in the newly opened note.
  if (selectedViewNoteId !== note.id) {
    setSelectedViewNoteId(note.id);
    setSelectedViewMode(defaultViewMode);
  }
  const [peopleFocusRowId, setPeopleFocusRowId] = useState<string | undefined>(() => {
    try {
      const target = JSON.parse(window.sessionStorage.getItem("peopleReviewTarget") || "null");
      if (target?.noteId !== note.id) return undefined;
      window.sessionStorage.removeItem("peopleReviewTarget");
      return target.rowId;
    } catch {
      return undefined;
    }
  });
  useEffect(() => {
    if (peopleFocusRowId) setSelectedViewMode("transcript");
  }, [peopleFocusRowId]);
  // Stored as chosen, clamped on read: AI Summary is the only tab that can stop
  // rendering, and a tab that no longer renders can never be the current one.
  const viewMode: MeetingViewMode =
    selectedViewMode === "enhanced" && !enhancement ? "raw" : selectedViewMode;
  const [chatMode, setChatMode] = useState<EmbeddedChatMode>("hidden");
  const [chatDraft, setChatDraft] = useState("");
  const closeChat = useCallback(() => {
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement.closest("[data-note-chat-panel]")
    ) {
      document.activeElement.blur();
    }
    setChatMode("hidden");
  }, []);
  const [folderSearch, setFolderSearch] = useState("");
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const isDiarizing = useIsNoteDiarizing(note.id);
  const [localPendingSummariesByNote, setLocalPendingSummariesByNote] = useState<
    Record<number, ActionItem>
  >({});
  const isPendingSummaryControlled =
    onQueuePendingSummary !== undefined || onClearPendingSummary !== undefined;
  const activePendingSummary = isPendingSummaryControlled
    ? (pendingSummaryAction ?? null)
    : (localPendingSummariesByNote[note.id] ?? null);
  const queuePendingSummaryForNote = useCallback(
    (targetNoteId: number, action: ActionItem) => {
      if (onQueuePendingSummary) {
        onQueuePendingSummary(targetNoteId, action);
        return;
      }
      setLocalPendingSummariesByNote((prev) => ({ ...prev, [targetNoteId]: action }));
    },
    [onQueuePendingSummary]
  );
  const clearPendingSummaryForNote = useCallback(
    (targetNoteId: number) => {
      if (onClearPendingSummary) {
        onClearPendingSummary(targetNoteId);
        return;
      }
      setLocalPendingSummariesByNote((prev) => {
        if (!(targetNoteId in prev)) return prev;
        const next = { ...prev };
        delete next[targetNoteId];
        return next;
      });
    },
    [onClearPendingSummary]
  );
  const isWaitingForSummaryDiarization = Boolean(activePendingSummary && isDiarizing);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [shareIntent, setShareIntent] = useState<"open" | "copy-link">("open");
  const [membersDialogOpen, setMembersDialogOpen] = useState(false);
  const [aclRetryVersion, setAclRetryVersion] = useState(0);
  const [aclRequest, setAclRequest] = useState<{
    cloudId: string;
    state: Extract<NoteAclState, "loading" | "unavailable">;
  } | null>(null);
  const { isSignedIn, user } = useAuth();
  const shareCache = useShareCacheEntry(note.cloud_id);
  const spaces = useSpaces();
  const space = useMemo(
    () => spaces.find((s) => s.id === note.space_id) ?? null,
    [spaces, note.space_id]
  );
  const isTeamNote = space?.kind === "team";
  // Persisted flag is the restart-safe truth; the live cache overlays it for
  // the current session (it reflects server state before the flag persists).
  const isShared = shareCache ? shareCache.share.visibility !== "private" : Boolean(note.is_shared);
  const aclState: NoteAclState = shareCache
    ? "loaded"
    : !note.cloud_id || !isSignedIn
      ? "unavailable"
      : aclRequest?.cloudId === note.cloud_id
        ? aclRequest.state
        : "loading";
  const ownedByUser = ownsNote(note, user?.id);
  const notePermission = resolveNotePermission({
    cachedPermission: shareCache?.access?.my_permission,
    aclState,
    isTeamNote,
    locallyOwned: ownedByUser,
  });
  const shareCapabilities = noteCapabilities(notePermission);
  const canEditNote = shareCapabilities.canEdit;
  // While this note shows its connection banner, a failed start is told there, not in a toast.
  const showsConnectionFailure = canEditNote && recordingAllowed;
  useEffect(
    () => (showsConnectionFailure ? watchConnectionStartStatus(note.id) : undefined),
    [note.id, showsConnectionFailure]
  );
  // Re-filing is owner-only on shared personal notes (a denied folder_id
  // PATCH would fork an unexpected Personal copy); team members keep
  // same-space folder moves.
  const canMoveToFolders = canOrganizeNote(notePermission, {
    isTeamNote,
    hasCloudCopy: Boolean(note.cloud_id),
  });
  useEffect(() => {
    if (!isSignedIn || !note.cloud_id || shareCache) return;
    const cloudId = note.cloud_id;
    let cancelled = false;
    setAclRequest({ cloudId, state: "loading" });
    NoteSharingService.getShareSettings(cloudId)
      .then((res) => {
        if (cancelled) return;
        updateShareCache(cloudId, (entry) => ({
          share: res.share,
          invitations: res.invitations,
          access: res.access ?? entry?.access,
          rawToken: entry?.rawToken ?? null,
        }));
        const update = reconcileLocalShareState(
          { isShared: Boolean(note.is_shared), shareToken: note.share_token ?? null },
          res.share
        );
        if (update) {
          void persistNoteShareState(note.id, update).catch((err) =>
            console.error("Share flag persist failed:", err)
          );
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setAclRequest({ cloudId, state: "unavailable" });
        console.error("Failed to load note permissions:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [
    aclRetryVersion,
    isSignedIn,
    isTeamNote,
    note.cloud_id,
    note.id,
    note.is_shared,
    note.share_token,
    shareCache,
  ]);
  useEffect(() => {
    if (
      !isSignedIn ||
      !note.cloud_id ||
      shareCache ||
      aclRequest?.cloudId !== note.cloud_id ||
      aclRequest.state !== "unavailable"
    ) {
      return;
    }
    const retryWhenOnline = () => setAclRetryVersion((version) => version + 1);
    window.addEventListener("online", retryWhenOnline);
    return () => window.removeEventListener("online", retryWhenOnline);
  }, [aclRequest, isSignedIn, note.cloud_id, shareCache]);
  // A newer cloud copy arrived while this note had unpushed edits (plan §7.3).
  const conflict = useNoteConflict(note.client_note_id);
  const [conflictEditorName, setConflictEditorName] = useState<string | null>(null);
  const conflictEditorId =
    conflict?.updated_by_user_id && user?.id && conflict.updated_by_user_id !== user.id
      ? conflict.updated_by_user_id
      : null;
  const conflictSpaceId = space?.cloud_space_id ?? null;
  useEffect(() => {
    if (!conflictEditorId || !conflictSpaceId) {
      setConflictEditorName(null);
      return;
    }
    let cancelled = false;
    fetchSpaceRoster(conflictSpaceId)
      .then((roster) => {
        if (cancelled) return;
        const member = roster.find((m) => m.user_id === conflictEditorId);
        setConflictEditorName(member ? (member.name ?? member.email) : null);
      })
      .catch(() => {
        if (!cancelled) setConflictEditorName(null);
      });
    return () => {
      cancelled = true;
    };
  }, [conflictEditorId, conflictSpaceId]);
  const overlayScope = JSON.stringify([
    note.id,
    note.participants,
    note.speaker_roster_revision ?? 0,
  ]);
  const overlayScopeRef = useRef({ scope: overlayScope, transcript: note.transcript });
  overlayScopeRef.current = { scope: overlayScope, transcript: note.transcript };
  const [diarizedOverlay, setDiarizedOverlay] = useState<{
    scope: string;
    transcript?: string | null;
    segments: TranscriptSegment[];
  } | null>(null);
  const diarizedSegments =
    diarizedOverlay?.scope === overlayScope && diarizedOverlay.transcript === note.transcript
      ? diarizedOverlay.segments
      : null;
  const setDiarizedSegments = useCallback((segments: TranscriptSegment[] | null) => {
    setDiarizedOverlay(segments ? { ...overlayScopeRef.current, segments } : null);
  }, []);
  const [reviewOnly, setReviewOnly] = useState(false);
  const [speakerMappings, setSpeakerMappings] = useState<Record<string, string>>({});
  const [speakerCorrectionError, setSpeakerCorrectionError] = useState<string | null>(null);
  const [speakerAnchorStatus, setSpeakerAnchorStatus] = useState<{
    state: "active" | "refused";
    reason: string | null;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    setSpeakerAnchorStatus(null);
    if (isRecording) {
      void window.electronAPI
        ?.getLiveSpeakerAnchorState?.(note.id, getActiveRecordingSessionId())
        .then((active) => {
          if (!cancelled && active) setSpeakerAnchorStatus({ state: "active", reason: null });
        });
    }
    return () => {
      cancelled = true;
    };
  }, [note.id, isRecording]);
  const [speakerSplitReport, setSpeakerSplitReport] = useState<string | null>(null);
  const [speakerHistoryQuarantined, setSpeakerHistoryQuarantined] = useState(false);
  useEffect(() => {
    let active = true;
    void window.electronAPI.speakerHistoryStatus?.(note.id).then((result) => {
      if (active) setSpeakerHistoryQuarantined(result.quarantined);
    });
    return () => {
      active = false;
    };
  }, [note.id, note.speaker_action_log, note.speaker_label_undo]);
  const correctionQueueRef = useRef<Promise<void>>(Promise.resolve());
  const [speakerProfiles, setSpeakerProfiles] = useState<
    Array<{ id: number; display_name: string; email: string | null; voice_usable: number }>
  >([]);
  const editorRef = useRef<Editor | null>(null);

  const parsedParticipants = useMemo(
    () => parseNoteParticipants(note.participants),
    [note.participants]
  );

  const titleRef = useRef<HTMLDivElement>(null);
  const prevNoteIdRef = useRef<number>(note.id);

  const segmentScrollRef = useRef<HTMLDivElement>(null);
  const segmentContainerRef = useRef<HTMLDivElement>(null);
  const summaryTabRef = useRef<HTMLDivElement>(null);
  const [indicatorStyle, setIndicatorStyle] = useState<React.CSSProperties>({ opacity: 0 });
  const scheduleUiUpdate = useCallback((callback: () => void) => {
    const frameId = window.requestAnimationFrame(callback);
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  const hasMeetingTranscript = !!note.transcript;

  const filteredFolders = useMemo(
    () =>
      folderSearch && folders
        ? folders.filter(
            (f) =>
              folderMatchesQuery(f, t, folderSearch) ||
              folderPathLabel(f, folders, t).toLowerCase().includes(folderSearch.toLowerCase())
          )
        : (folders ?? []),
    [folders, folderSearch, t]
  );

  const storedTranscript = useMemo(
    () => parseTranscriptSegmentsWithMigration(note.transcript || "", note.client_note_id),
    [note.client_note_id, note.transcript]
  );
  // Project the overlay against the current note on every roster generation.
  // An async correction/completion cannot outlive its declared roster.
  const displaySegments = useMemo(() => {
    const scope = prepareAutomaticSpeakerScope(note);
    return (diarizedSegments?.length ? diarizedSegments : storedTranscript.segments).map((row) =>
      resolveAutomaticSpeaker(row, row.speakerDecision, scope, row)
    );
  }, [diarizedSegments, storedTranscript.segments, note]);
  const reviewCount = displaySegments.filter(
    (segment) =>
      segment.uncertainty || segment.speakerReviewRequired || segment.quarantinedCorrections?.length
  ).length;
  const canUndoCloudLabels = (() => {
    if (!note.speaker_action_log) return !!note.speaker_label_undo;
    try {
      const actions = JSON.parse(note.speaker_action_log).actions;
      return Array.isArray(actions) && actions.at(-1)?.kind === "adoption";
    } catch {
      return false;
    }
  })();

  useEffect(() => {
    if (storedTranscript.migrated) {
      void window.electronAPI?.updateNote?.(
        note.id,
        {},
        { expectedTranscript: note.transcript, migrateTranscript: true }
      );
    }
  }, [note.id, note.transcript, storedTranscript]);

  const templates = useActionsOfKind("template");
  const noteActions = useActionsOfKind("action");
  // Regenerating keeps the note's template; a first summary uses the default.
  const noteTemplate = resolveTemplate(templates, note.enhancement_template_id);
  const isActionRunning = actionProcessingState === "processing";
  const hasNoteMaterial = !!note.content.trim() || hasMeetingTranscript;
  const isLiveTranscript = isRecording || isProcessing;
  const canRunTemplate =
    !!onRunNoteAction && !!noteTemplate && canEditNote && !isLiveTranscript && hasNoteMaterial;
  // The AI Summary tab names the template that wrote the summary, when it still exists.
  const summaryLabel =
    noteTemplate && noteTemplate.client_id === note.enhancement_template_id
      ? getActionName(noteTemplate, t)
      : t("notes.editor.aiSummary");

  useEffect(() => {
    initializeActions();
  }, []);

  const hasChatSegments = displaySegments.length > 0;
  const showSummaryCallout =
    canRunTemplate &&
    shouldOfferMeetingSummary({
      isRecording,
      hasTranscriptSegments: hasNoteMaterial,
      hasSummary: !!enhancement,
      canEdit: canEditNote,
      isProcessingAction: isProcessing || actionProcessingState === "processing",
    });

  const knownSpeakers = useMemo(
    () => buildKnownSpeakers(speakerProfiles, displaySegments, speakerMappings),
    [displaySegments, speakerMappings, speakerProfiles]
  );

  const recordedByUser = isNoteRecorder(note, user?.id);
  const recorderId = noteRecorderUserId(note);
  const recorderRoster = useSpaceRoster(
    !recordedByUser && recorderId && isTeamNote ? (space?.cloud_space_id ?? null) : null
  );
  const noteRecorder = recorderId ? recorderRoster?.get(recorderId) : undefined;
  const meetingIdentity = useMemo<MeetingIdentity>(
    () =>
      resolveNoteRecorder({
        recordedByUser,
        user: { name: user?.name, email: user?.email },
        recorder: noteRecorder,
        participants: parsedParticipants,
      }),
    [recordedByUser, user?.name, user?.email, noteRecorder, parsedParticipants]
  );
  const recorderLabel = recorderTranscriptLabel(meetingIdentity, recordedByUser, t);
  const correctionDisplayName = useCallback(
    (name: string | null) =>
      name && !!note.cloud_id && isYouSpeakerName(name, t("notes.speaker.you"))
        ? user?.name || user?.email || name
        : name,
    [note.cloud_id, t, user?.name, user?.email]
  );
  // Exports name the recorder only on a note known to be someone else's.
  const knownRecorderId = recorderId ?? note.owner_user_id;
  const exportRecorderLabel =
    !recordedByUser && user?.id && knownRecorderId && knownRecorderId !== user.id
      ? recorderLabel
      : undefined;

  const mentionPeople = useMemo(
    () => collectKnownPeople(meetingIdentity, speakerMappings, displaySegments),
    [meetingIdentity, speakerMappings, displaySegments]
  );

  // The chat labels speakers as get_note does, so a name it sees can be searched
  // for, and says whether the note taker is the user.
  const chatTranscript = useMemo(
    () =>
      noteChatTranscript(
        displaySegments,
        speakerMappings,
        recordedByUser ? meetingIdentity : null
      ) ??
      note.transcript ??
      undefined,
    [displaySegments, meetingIdentity, note.transcript, recordedByUser, speakerMappings]
  );

  const embeddedChat = useEmbeddedChat({
    noteId: note.id,
    folderId: note.folder_id,
    noteTitle: note.title,
    noteContent: note.content,
    noteTranscript: chatTranscript,
    noteSummary: enhancement?.content,
    noteParticipants: parsedParticipants,
    noteOwnedByUser: recordedByUser,
    selfEmail: user?.email ?? null,
    noteCalendarEventId: note.calendar_event_id,
    onNewChatUnsent: setChatDraft,
  });

  const speakerScopeNoteRef = useRef(note);
  useEffect(() => {
    speakerScopeNoteRef.current = note;
  }, [note]);
  const speakerProfileRequestRef = useRef(0);
  const speakerMappingRequestRef = useRef(0);
  const refreshSpeakerProfiles = useCallback(() => {
    const request = ++speakerProfileRequestRef.current;
    window.electronAPI?.getSpeakerProfiles?.().then((profiles) => {
      if (request !== speakerProfileRequestRef.current) return;
      setSpeakerProfiles(
        (profiles || []).map((profile) => ({
          id: profile.id,
          display_name: profile.display_name,
          email: profile.email,
          voice_usable: profile.voice_usable,
        }))
      );
    });
  }, []);
  const refreshSpeakerMappings = useCallback((noteId: number) => {
    const request = ++speakerMappingRequestRef.current;
    void window.electronAPI?.getSpeakerMappings?.(noteId).then((mappings) => {
      if (request !== speakerMappingRequestRef.current) return;
      const map: Record<string, string> = {};
      for (const mapping of mappings || []) map[mapping.speaker_id] = mapping.display_name;
      setSpeakerMappings(map);
    });
  }, []);

  const syncSelectedSegment = useCallback(() => {
    const container = segmentContainerRef.current;
    if (!container) return;

    const buttons = container.querySelectorAll<HTMLElement>("[data-segment-button]");
    const activeBtn = Array.from(buttons).find((btn) => btn.dataset.segmentValue === viewMode);
    if (!activeBtn) {
      setIndicatorStyle((style) => ({ ...style, opacity: 0 }));
      return;
    }

    const cr = container.getBoundingClientRect();
    const br = activeBtn.getBoundingClientRect();
    setIndicatorStyle({
      width: br.width,
      height: br.height,
      transform: `translateX(${br.left - cr.left}px)`,
      opacity: 1,
    });

    // Long translations can make the tab strip scroll; keep the selected tab in view.
    const scroller = segmentScrollRef.current;
    if (!scroller) return;
    const sr = scroller.getBoundingClientRect();
    if (br.left < sr.left) scroller.scrollLeft -= sr.left - br.left;
    else if (br.right > sr.right) scroller.scrollLeft += br.right - sr.right;
  }, [viewMode]);

  useEffect(() => {
    syncSelectedSegment();
  }, [syncSelectedSegment]);

  useEffect(() => {
    const observer = new ResizeObserver(() => syncSelectedSegment());
    if (segmentContainerRef.current) observer.observe(segmentContainerRef.current);
    if (segmentScrollRef.current) observer.observe(segmentScrollRef.current);
    return () => observer.disconnect();
  }, [syncSelectedSegment]);

  const prevProcessingStateRef = useRef(actionProcessingState);
  useEffect(() => {
    let cancelScheduledUpdate: (() => void) | undefined;

    if (prevProcessingStateRef.current === "processing" && actionProcessingState === "success") {
      cancelScheduledUpdate = scheduleUiUpdate(() => setSelectedViewMode("enhanced"));
    }
    prevProcessingStateRef.current = actionProcessingState;

    return cancelScheduledUpdate;
  }, [actionProcessingState, scheduleUiUpdate]);

  useEffect(() => {
    if (note.id !== prevNoteIdRef.current) {
      prevNoteIdRef.current = note.id;
      return scheduleUiUpdate(() => {
        setChatMode("hidden");
        setChatDraft("");
        setDiarizedSegments(null);
        setSpeakerMappings({});
        let reviewTarget: { noteId?: number; rowId?: string } | null = null;
        try {
          reviewTarget = JSON.parse(window.sessionStorage.getItem("peopleReviewTarget") || "null");
        } catch {
          /* Ignore stale navigation data. */
        }
        if (reviewTarget?.noteId === note.id && reviewTarget.rowId) {
          window.sessionStorage.removeItem("peopleReviewTarget");
          setPeopleFocusRowId(reviewTarget.rowId);
          setSelectedViewMode("transcript");
        } else {
          setPeopleFocusRowId(undefined);
        }
        if (titleRef.current && titleRef.current.textContent !== note.title) {
          titleRef.current.textContent = note.title || "";
        }
        editorRef.current?.commands.focus();
      });
    }
  }, [note.id, note.title, defaultViewMode, scheduleUiUpdate, setDiarizedSegments]);

  useEffect(() => {
    refreshSpeakerMappings(note.id);
    refreshSpeakerProfiles();
  }, [note.id, refreshSpeakerProfiles, refreshSpeakerMappings]);

  useEffect(() => {
    const refresh = () => {
      refreshSpeakerMappings(note.id);
      refreshSpeakerProfiles();
      if (isRecording && speakerAnchorStatus?.state === "active") {
        void window.electronAPI
          ?.getLiveSpeakerAnchorState?.(note.id, getActiveRecordingSessionId())
          .then((active) => {
            if (!active)
              setSpeakerAnchorStatus((current) => (current?.state === "active" ? null : current));
          });
      }
    };
    return window.electronAPI?.onPeopleChanged?.(refresh);
  }, [note.id, isRecording, speakerAnchorStatus, refreshSpeakerProfiles, refreshSpeakerMappings]);

  useEffect(() => {
    if (!isRecording) return;
    return window.electronAPI?.onMeetingSpeakersMerged?.(() => {
      void window.electronAPI
        ?.getLiveSpeakerAnchorState?.(note.id, getActiveRecordingSessionId())
        .then((active) => {
          if (!active)
            setSpeakerAnchorStatus((current) => (current?.state === "active" ? null : current));
        });
    });
  }, [note.id, isRecording]);

  useEffect(() => {
    let timer: number | undefined;
    const navigate = (event: Event) => {
      const target = (event as CustomEvent<{ noteId: number; rowId: string }>).detail;
      if (target?.noteId !== note.id || !target.rowId) return;
      window.sessionStorage.removeItem("peopleReviewTarget");
      setSelectedViewMode("transcript");
      setPeopleFocusRowId(undefined);
      timer = window.setTimeout(() => setPeopleFocusRowId(target.rowId), 0);
    };
    window.addEventListener("people-review-navigate", navigate);
    return () => {
      window.removeEventListener("people-review-navigate", navigate);
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [note.id]);

  useEffect(() => {
    if (titleRef.current && titleRef.current.textContent !== note.title) {
      titleRef.current.textContent = note.title || "";
    }
  }, [note.title]);

  // Persistence happens in meetingRecordingStore's module-level listener
  // (#1495); this only mirrors a published result into the rendered note's UI.
  const completedDiarization = useMeetingRecordingStore((s) => s.completedDiarization);
  useEffect(() => {
    if (!completedDiarization || completedDiarization.noteId !== note.id) return;
    // Consume so a remount can't repaint this overlay over newer edits; the
    // transcript itself is already persisted.
    useMeetingRecordingStore.setState({ completedDiarization: null });

    const enriched = completedDiarization.segments;
    if (enriched.length === 0) return;
    setDiarizedSegments(enriched);
  }, [completedDiarization, note.id, setDiarizedSegments]);
  // If the user requested a summary while diarization was in flight, run it once
  // speaker labels finish finalizing so placeholder names aren't baked into the summary.
  useEffect(() => {
    if (
      !activePendingSummary ||
      isDiarizing ||
      completedDiarization?.noteId === note.id ||
      isRecording ||
      isProcessing ||
      isActionRunning ||
      !canEditNote
    ) {
      return;
    }
    clearPendingSummaryForNote(note.id);
    onRunNoteAction?.(activePendingSummary);
  }, [
    activePendingSummary,
    canEditNote,
    clearPendingSummaryForNote,
    completedDiarization?.noteId,
    isActionRunning,
    isDiarizing,
    isProcessing,
    isRecording,
    note.id,
    onRunNoteAction,
  ]);

  const requestNoteAction = useCallback(
    (action: ActionItem) => {
      const isSummaryAction = action.kind === "template" || action.output === "summary";
      if (isDiarizing && isSummaryAction) {
        queuePendingSummaryForNote(note.id, action);
        return;
      }
      onRunNoteAction?.(action);
    },
    [isDiarizing, note.id, onRunNoteAction, queuePendingSummaryForNote]
  );

  const persistDisplaySegments = useCallback(
    async (nextSegments: TranscriptSegment[], updateOverlay = true) => {
      const result = await window.electronAPI?.updateNote(
        note.id,
        {
          transcript: serializeTranscriptSegments(nextSegments),
        },
        { expectedTranscript: note.transcript }
      );
      if (!result?.success) {
        setSpeakerCorrectionError(t("notes.speaker.correctionSaveFailed"));
        return;
      }
      if (updateOverlay) setDiarizedSegments(nextSegments);
    },
    [note.id, note.transcript, t, setDiarizedSegments]
  );

  const commitSpeakerCorrection = useCallback(
    async (request: {
      type: "apply" | "split" | "splitTurn" | "undo";
      splitIndex?: number;
      expectedText?: string;
      newSpeaker?: string;
      id: string;
      scope?: "row" | "selected" | "cluster";
      rowIds?: string[];
      target?: { runId?: string; clusterId?: string };
      name?: string | null;
      profileId?: number | null;
      email?: string | null;
    }) => {
      const previousCorrection = correctionQueueRef.current;
      let releaseCorrection!: () => void;
      correctionQueueRef.current = new Promise<void>((resolve) => {
        releaseCorrection = resolve;
      });
      await previousCorrection;
      const before = isRecording ? useMeetingRecordingStore.getState().segments : displaySegments;
      setSpeakerCorrectionError(null);
      setSpeakerSplitReport(null);
      if (isRecording) setSpeakerCorrectionPending(true);
      try {
        const result = await window.electronAPI?.applySpeakerCorrection?.({
          ...request,
          noteId: note.id,
          rows: before,
          afterFinalAnalysis:
            !isRecording &&
            !isDiarizing &&
            note.note_type === "meeting" &&
            before.length > 0 &&
            before.every((row) => row.finalAnalysisCompleted === true),
        });
        if (!result?.success || !result.rows) {
          if (isRecording && setSpeakerCorrectionPending(false)) void persistLiveTranscript();
          setSpeakerCorrectionError(
            t(
              result?.error === "history_quarantined"
                ? "notes.speaker.historyQuarantined"
                : result?.error === "later_change"
                  ? "notes.speaker.laterChangeReplaced"
                  : result?.error === "history_full"
                    ? "notes.speaker.historyFull"
                    : "notes.speaker.correctionSaveFailed"
            )
          );
          return false;
        }
        const committed = result.rows;
        if (isRecording) {
          if (result.anchor) setSpeakerAnchorStatus(result.anchor);
          else if (request.type === "undo" || request.type === "split" || result.anchorInvalidated)
            setSpeakerAnchorStatus(null);
        }
        if (result.report)
          setSpeakerSplitReport(
            t("notes.speaker.splitReport", {
              moved: result.report.movedRows,
              retained: result.report.retainedRows,
              acoustic: result.report.acousticRows,
            })
          );
        if (isRecording) {
          // Merge after the await: a transcription row may have arrived during IPC.
          const liveNow = useMeetingRecordingStore.getState().segments;
          const committedById = new Map(committed.map((row) => [row.id, row]));
          mergeCommittedSpeakerRows(committed, {
            affectedRowIds: result.affectedRowIds || [],
            noteScope: speakerScopeNoteRef.current,
          });
          const saveDeferred = setSpeakerCorrectionPending(false);
          if (saveDeferred || liveNow.some((row) => !committedById.has(row.id))) {
            await persistLiveTranscript();
          }
        } else {
          const changesStructure =
            request.type === "splitTurn" ||
            (request.type === "undo" &&
              result.affectedRowIds?.some((id) => !committed.some((r) => r.id === id)));
          setDiarizedSegments(
            changesStructure
              ? committed
              : restoreTranscriptSpeakerRows(
                  before,
                  committed,
                  speakerScopeNoteRef.current,
                  result.affectedRowIds || []
                )
          );
        }
        if (
          result.mapping &&
          (!isRecording || result.mapping.runId === getActiveRecordingSessionId())
        ) {
          const { clusterId, value } = result.mapping;
          const name = value?.display_name || value?.displayName || null;
          if (isRecording) restoreSpeakerIdentityCache(clusterId, name);
          setSpeakerMappings((current) => {
            const next = { ...current };
            if (name) next[clusterId] = name;
            else delete next[clusterId];
            return next;
          });
        }
        refreshSpeakerProfiles();
        return true;
      } catch {
        if (isRecording && setSpeakerCorrectionPending(false)) void persistLiveTranscript();
        setSpeakerCorrectionError(t("notes.speaker.correctionSaveFailed"));
        return false;
      } finally {
        releaseCorrection();
      }
    },
    [
      displaySegments,
      isRecording,
      isDiarizing,
      note.id,
      note.note_type,
      refreshSpeakerProfiles,
      t,
      setDiarizedSegments,
    ]
  );

  const handleMapSpeaker = useCallback(
    async (
      speakerId: string,
      displayName: string,
      email?: string | null,
      profileId?: number | null,
      recorderName?: string,
      profileName = displayName
    ) => {
      if (isProcessing && !isRecording && onLiveSpeakerLock) {
        // Stop still owns persistence: synchronously lock the draining live
        // rows so its final write carries the correction, without a stale edit.
        onLiveSpeakerLock(speakerId, correctionDisplayName(displayName), recorderName);
        return;
      }
      const rows = isRecording ? useMeetingRecordingStore.getState().segments : displaySegments;
      const anchor = rows.find(
        (row) => row.speaker === speakerId && (!recorderName || row.recorderName === recorderName)
      );
      if (!anchor) return;
      const cluster = rows.filter(
        (row) =>
          row.speaker === speakerId &&
          row.diarizationRunId === anchor.diarizationRunId &&
          (!recorderName || row.recorderName === recorderName)
      );
      const hasUnlocked = cluster.some((row) => !row.speakerLocked);
      const mixed = new Set(cluster.map((row) => row.speakerName)).size > 1;
      const rowIds = cluster
        .filter((row) => {
          if (hasUnlocked) return !row.speakerLocked;
          if (!mixed) return true;
          return profileId != null && row.suggestedProfileId === profileId;
        })
        .map((row) => row.id);
      if (!rowIds.length) return;
      const separateRecorderSession =
        rowIds.length !==
        rows.filter(
          (row) => row.speaker === speakerId && row.diarizationRunId === anchor.diarizationRunId
        ).length;
      await commitSpeakerCorrection({
        type: "apply",
        id: crypto.randomUUID(),
        scope: separateRecorderSession ? "selected" : "cluster",
        rowIds,
        target: separateRecorderSession
          ? undefined
          : { runId: anchor.diarizationRunId, clusterId: speakerId },
        name: correctionDisplayName(displayName),
        profileId,
        email,
      });
    },
    [
      commitSpeakerCorrection,
      correctionDisplayName,
      displaySegments,
      isRecording,
      isProcessing,
      onLiveSpeakerLock,
    ]
  );

  const handleConfirmSuggestion = useCallback(
    async (speakerId: string, suggestedName: string, profileId: number, recorderName?: string) => {
      const displayName = isYouSpeakerName(suggestedName, t("notes.speaker.you"))
        ? recorderName || recorderLabel
        : suggestedName;
      await handleMapSpeaker(speakerId, displayName, null, profileId, recorderName, suggestedName);
    },
    [handleMapSpeaker, recorderLabel, t]
  );

  const handleAttachSpeakerEmail = useCallback(
    async (profileId: number, email: string | null) => {
      const result = await window.electronAPI?.attachSpeakerEmail?.(profileId, email);
      if (result?.success) {
        refreshSpeakerProfiles();
      }
    },
    [refreshSpeakerProfiles]
  );

  const handleDismissSuggestion = useCallback(
    async (speakerId: string): Promise<void> => {
      if (isLiveTranscript) return;
      markNoteEdited(note.id);
      const currentSegments = displaySegments.map((s) =>
        s.speaker === speakerId
          ? applyTranscriptSpeakerPatch(s, {
              suggestedName: undefined,
              suggestedProfileId: undefined,
            })
          : s
      );
      await persistDisplaySegments(currentSegments);
    },
    [note.id, displaySegments, isLiveTranscript, persistDisplaySegments]
  );

  const [selectedSegmentIds, setSelectedSegmentIds] = useState<Set<string>>(new Set());
  const [selectionNoteId, setSelectionNoteId] = useState(note.id);
  if (selectionNoteId !== note.id) {
    setSelectionNoteId(note.id);
    setSelectedSegmentIds(new Set());
  } else if (isLiveTranscript && selectedSegmentIds.size > 0) {
    setSelectedSegmentIds(new Set());
  }

  const handleToggleSelect = useCallback((segmentId: string) => {
    setSelectedSegmentIds((prev) => {
      const next = new Set(prev);
      if (next.has(segmentId)) next.delete(segmentId);
      else next.add(segmentId);
      return next;
    });
  }, []);

  const handleClearSelection = useCallback(() => {
    setSelectedSegmentIds(new Set());
  }, []);

  useEffect(() => {
    if (selectedSegmentIds.size === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleClearSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedSegmentIds.size, handleClearSelection]);

  const handleAssignSpeakerScope = useCallback(
    async (
      scope: "row" | "selected" | "cluster",
      rowId: string,
      displayName: string | null,
      profileId?: number,
      email?: string | null
    ) => {
      const rows = isRecording ? useMeetingRecordingStore.getState().segments : displaySegments;
      const row = rows.find((segment) => segment.id === rowId);
      if (!row) return;
      const rowIds =
        scope === "selected"
          ? [...selectedSegmentIds]
          : scope === "cluster"
            ? rows
                .filter(
                  (segment) =>
                    segment.speaker === row.speaker &&
                    segment.diarizationRunId === row.diarizationRunId
                )
                .map((segment) => segment.id)
            : [rowId];
      const ok = await commitSpeakerCorrection({
        type: "apply",
        id: crypto.randomUUID(),
        scope,
        rowIds,
        target:
          scope === "cluster" ? { runId: row.diarizationRunId, clusterId: row.speaker } : undefined,
        name: correctionDisplayName(displayName),
        profileId,
        email,
      });
      if (ok && scope === "selected") handleClearSelection();
    },
    [
      commitSpeakerCorrection,
      correctionDisplayName,
      displaySegments,
      handleClearSelection,
      isRecording,
      selectedSegmentIds,
    ]
  );

  // Every roster gesture uses the same transaction, admission checks and
  // action log as the row correction menu.
  const rosterActions: Partial<React.ComponentProps<typeof MeetingTranscriptChat>> = canEditNote
    ? {
        onAssignSegment: (id, name, email, profileId) =>
          handleAssignSpeakerScope("row", id, name, profileId, email),
        onAssignSegmentCluster: (id, target) =>
          void commitSpeakerCorrection({
            type: "apply",
            id: crypto.randomUUID(),
            scope: "row",
            rowIds: [id],
            newSpeaker: target.speakerId,
            name: target.isMapped ? correctionDisplayName(target.displayName) : null,
          }),
        onRenameRosterEntry: (entry, name, email, profileId) =>
          void commitSpeakerCorrection({
            type: "apply",
            id: crypto.randomUUID(),
            scope: "selected",
            rowIds: entry.segmentIds,
            name: correctionDisplayName(name),
            email,
            profileId,
          }),
        onMergeSpeakers: (speakerId, target) => {
          const rowIds = displaySegments
            .filter((r) => r.speaker === speakerId && !r.speakerLocked)
            .map((r) => r.id);
          if (rowIds.length)
            void commitSpeakerCorrection({
              type: "apply",
              id: crypto.randomUUID(),
              scope: "selected",
              rowIds,
              name: target.isMapped ? correctionDisplayName(target.displayName) : null,
              newSpeaker: target.speakerId,
            });
        },
        onMergeRosterEntry: (entry, target) => {
          const rowIds = displaySegments
            .filter((r) => entry.segmentIds.includes(r.id) && !r.speakerLocked)
            .map((r) => r.id);
          if (rowIds.length)
            void commitSpeakerCorrection({
              type: "apply",
              id: crypto.randomUUID(),
              scope: "selected",
              rowIds,
              name: target.isMapped ? correctionDisplayName(target.displayName) : null,
              newSpeaker: target.speakerId,
            });
        },
        onSplitSegment:
          isRecording || isDiarizing
            ? undefined
            : (rowId, splitIndex, second) => {
                const original = displaySegments.find((row) => row.id === rowId);
                if (!original) return;
                void commitSpeakerCorrection({
                  type: "splitTurn",
                  id: crypto.randomUUID(),
                  rowIds: [rowId],
                  expectedText: original.text,
                  splitIndex,
                  newSpeaker: second.speakerId,
                  name: second.isMapped ? correctionDisplayName(second.speakerName) : null,
                });
              },
      }
    : {};

  const handleUndoSpeakerCorrection = useCallback(
    async (correctionId: string) => {
      await commitSpeakerCorrection({ type: "undo", id: correctionId });
    },
    [commitSpeakerCorrection]
  );

  const handleSplitCluster = useCallback(
    async (rowId: string) => {
      const rows = isRecording ? useMeetingRecordingStore.getState().segments : displaySegments;
      const row = rows.find((segment) => segment.id === rowId);
      if (!row?.speaker) return;
      const cluster = rows.filter(
        (segment) =>
          segment.speaker === row.speaker && segment.diarizationRunId === row.diarizationRunId
      );
      const selected = cluster.filter((segment) => selectedSegmentIds.has(segment.id));
      const seeds = selected.length > 0 && selected.length < cluster.length ? selected : [row];
      const ok = await commitSpeakerCorrection({
        type: "split",
        id: crypto.randomUUID(),
        target: { runId: row.diarizationRunId, clusterId: row.speaker },
        rowIds: seeds.map((segment) => segment.id),
      });
      if (ok) handleClearSelection();
    },
    [
      commitSpeakerCorrection,
      displaySegments,
      handleClearSelection,
      isRecording,
      selectedSegmentIds,
    ]
  );

  const handleBulkAssignName = useCallback(
    async (displayName: string, _email?: string | null, profileId?: number) => {
      if (!selectedSegmentIds.size) return;
      const ok = await commitSpeakerCorrection({
        type: "apply",
        id: crypto.randomUUID(),
        scope: "selected",
        rowIds: [...selectedSegmentIds],
        name: correctionDisplayName(displayName),
        profileId,
      });
      if (ok) handleClearSelection();
    },
    [commitSpeakerCorrection, correctionDisplayName, selectedSegmentIds, handleClearSelection]
  );

  const handleTitleInput = useCallback(() => {
    if (titleRef.current) {
      const text = titleRef.current.textContent || "";
      onTitleChange(note.id, text);
    }
  }, [note.id, onTitleChange]);

  const handleTitleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      editorRef.current?.commands.focus();
    }
  }, []);

  const handleTitlePaste = useCallback((e: React.ClipboardEvent) => {
    e.preventDefault();
    const text = e.clipboardData.getData("text/plain").replace(/\n/g, " ");
    document.execCommand("insertText", false, text);
  }, []);

  const contentScrollRef = useRef<HTMLDivElement>(null);

  const getActiveScroller = useCallback((root: HTMLDivElement): HTMLElement | null => {
    const candidates = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))].filter(
      (el) => el.scrollHeight - el.clientHeight > 2
    );
    if (!candidates.length) return null;
    return candidates.reduce((a, b) =>
      b.scrollHeight - b.clientHeight > a.scrollHeight - a.clientHeight ? b : a
    );
  }, []);

  const floatingChatPanelRef = useCallback(
    (panel: HTMLDivElement, container: HTMLElement): (() => void) | undefined => {
      const contentRoot = contentScrollRef.current;
      if (!contentRoot) return undefined;

      return observeFloatingChatLayout({
        panel,
        container,
        contentRoot,
        getActiveScroller: (): HTMLElement | null => getActiveScroller(contentRoot),
      });
    },
    [getActiveScroller]
  );

  const handleContentChange = useCallback(
    (newValue: string) => {
      onContentChange(note.id, newValue);
    },
    [note.id, onContentChange]
  );

  const handleEnhancedChange = useCallback(
    (value: string) => {
      enhancement?.onChange(note.id, value);
    },
    [enhancement, note.id]
  );

  // Whatever the ask bar sends starts a new conversation, which carries on in the docked chat.
  const handleAskSubmit = useCallback(
    (text: string) => {
      setChatMode("sidebar");
      // The chat is still replying: keep the question as the draft instead of dropping it.
      if (embeddedChat.agentState !== "idle") {
        setChatDraft(text);
        return;
      }
      embeddedChat.sendInNewChat(text);
    },
    [embeddedChat]
  );

  // The chat shows the action's name while the model gets its prompt. Run from the docked
  // chat, it continues the open conversation; from the ask bar, it starts a new one.
  const handleChatAction = useCallback(
    (action: ActionItem) => {
      if (embeddedChat.agentState !== "idle") return;
      const cta = getActionCta(action, t);
      const options = {
        requestText: compileChatActionPrompt(action, { fromSummary: !!enhancement }),
        // Its result belongs in the chat: the editor promises the note stays as it is.
        keepNotesUnchanged: true,
      };
      if (chatMode === "sidebar") {
        void embeddedChat.sendMessage(cta, options);
        return;
      }
      setChatMode("sidebar");
      embeddedChat.sendInNewChat(cta, options);
    },
    [chatMode, embeddedChat, enhancement, t]
  );

  const runAction = useCallback(
    (action: ActionItem) => {
      if (action.translation_key === "notes.actions.builtin.makeTodos") {
        void Promise.resolve(onFlushPendingSaves?.(note.id))
          .then(() => window.electronAPI.commitmentsExtractSummaryNote(note.id))
          .then((result) => {
            const reasonKey: Record<string, string> = {
              note_missing: "extractTodosFailed",
              no_model: "extractTodosNoConfiguredModel",
              no_summary_actions: "extractTodosNoSummaryActions",
              no_new_todos: "extractTodosAlreadyPresent",
            };
            toast?.({
              title: result.created
                ? t("notes.context.extractTodosComplete")
                : t("notes.context.extractTodosNothing", {
                    reason: t(
                      `notes.context.${reasonKey[result.reason || ""] || "extractTodosFailed"}`
                    ),
                  }),
              ...(result.created
                ? {
                    description: t("notes.context.extractTodosResult", {
                      created: result.created,
                      proposals: 0,
                    }),
                  }
                : {}),
            });
          })
          .catch(() =>
            toast?.({ title: t("notes.context.extractTodosFailed"), variant: "destructive" })
          );
        return;
      }
      if (action.output === "chat") {
        handleChatAction(action);
        return;
      }
      // Uncover the summary the action rewrites; a docked chat already sits beside it.
      if (chatMode === "floating") closeChat();
      requestNoteAction(action);
    },
    [
      chatMode,
      closeChat,
      handleChatAction,
      note.id,
      onFlushPendingSaves,
      requestNoteAction,
      t,
      toast,
    ]
  );
  const offersActions =
    !isLiveTranscript &&
    canEditNote &&
    !(viewMode === "transcript" && !hasMeetingTranscript && !hasChatSegments);
  // A summary action waits for a run already writing the summary; a chat action
  // for the reply the chat is still writing.
  const canRunAction = (action: ActionItem) =>
    hasNoteMaterial &&
    (action.output === "summary" ? !isActionRunning : embeddedChat.agentState === "idle");
  const actionCommands: SlashCommand[] | undefined = offersActions
    ? noteActions.map((action) => ({
        id: action.client_id,
        label: getActionName(action, t),
        icon: getActionIcon(action),
        hint: t(
          action.output === "summary" ? "notes.actions.output.summary" : "notes.actions.output.chat"
        ),
        description: getActionDescription(action, t),
        disabled: !canRunAction(action),
        run: () => runAction(action),
      }))
    : undefined;
  const chipProps = {
    actions: noteActions,
    canRun: canRunAction,
    onRunAction: runAction,
    onManageActions: () => onManageActions?.("action"),
  };

  const handleChatInputFocus = useCallback(() => {
    if (chatMode === "hidden") {
      setChatMode("floating");
    }
  }, [chatMode]);

  // Apply the newer cloud copy over the local edits, keeping the note's
  // current local placement.
  const handleConflictRefresh = useCallback(async () => {
    if (!conflict) return;
    // Cancel any queued autosave FIRST: a pending debounced save holds the
    // pre-refresh buffer and would both block the editor resync and clobber
    // the cloud copy in SQLite a second later.
    onCancelPendingSaves?.(note.id);
    const fresh = await window.electronAPI.upsertNoteFromCloud?.(
      conflict as unknown as Record<string, unknown>,
      note.folder_id,
      note.space_id
    );
    clearNoteConflict(note.client_note_id);
    // With no save pending, the owner's external-update resync applies the
    // fresh copy to the visible editor buffer.
    if (fresh) {
      // The row may have adopted the cloud copy's key; nothing may wait under it.
      clearNoteConflict(fresh.client_note_id);
      updateNoteInStore(fresh);
    }
  }, [conflict, note.client_note_id, note.folder_id, note.id, note.space_id, onCancelPendingSaves]);

  const handleCloudLabels = useCallback(
    async (undo = false) => {
      try {
        await onFlushPendingSaves?.(note.id);
        const result = await window.electronAPI.takeCloudSpeakerLabels?.(note.id, undo);
        if (!result?.success || !result.note) {
          setSpeakerCorrectionError(
            t(
              result?.error === "history_quarantined"
                ? "notes.speaker.historyQuarantined"
                : "notes.speaker.correctionSaveFailed"
            )
          );
          return;
        }
        updateNoteInStore(result.note);
        setDiarizedSegments(null);
        const mappings = await window.electronAPI.getSpeakerMappings?.(note.id);
        setSpeakerMappings(
          Object.fromEntries(
            (mappings || []).map((mapping) => [mapping.speaker_id, mapping.display_name])
          )
        );
      } catch {
        setSpeakerCorrectionError(t("notes.speaker.correctionSaveFailed"));
      }
    },
    [note.id, onFlushPendingSaves, t, setDiarizedSegments]
  );

  // Keep the local edits, overwriting the cloud revision the user just saw.
  // Advancing the base first is what lets the next push succeed instead of
  // 409ing against the same conflict and re-raising the banner. A field this
  // device never edited takes the cloud copy's value, a clear included, rather
  // than resurrecting the old text.
  const handleConflictKeep = useCallback(async () => {
    try {
      if (conflict) {
        // Unsaved edits are part of what the user keeps. Saving them first also
        // means no debounced save lands after Keep, writing the draft back over
        // a clear Keep took; with none pending, the store copy resyncs the editor.
        await onFlushPendingSaves?.(note.id);
        const result = await window.electronAPI.setNoteCloudBase?.(
          note.id,
          conflict.updated_at,
          conflict.revision,
          { keepLocal: true, cloudNote: conflict }
        );
        if (result?.note) updateNoteInStore(result.note);
      }
      clearNoteConflict(note.client_note_id);
    } catch (err) {
      // The banner stays, so Keep can be retried.
      console.error("Failed to keep local note edits:", err);
    }
  }, [conflict, note.id, note.client_note_id, onFlushPendingSaves]);

  const noteDate = formatNoteDate(note.created_at, locale);
  const shortDate = formatShortDate(note.created_at, locale);

  const openShare = useCallback((intent: "open" | "copy-link") => {
    setShareIntent(intent);
    setShareDialogOpen(true);
  }, []);

  const exportOptions = useMemo<NoteExportOption[]>(() => {
    if (viewMode === "transcript" && onExportTranscript) {
      return (["txt", "srt", "md", "json"] as const).map((format) => ({
        id: format,
        label: t(TRANSCRIPT_EXPORT_LABEL_KEYS[format]),
        onSelect: () => onExportTranscript(format, exportRecorderLabel),
      }));
    }
    if (!onExportNote) return [];
    return (["md", "txt"] as const).map((format) => ({
      id: format,
      label: t(NOTE_EXPORT_LABEL_KEYS[format]),
      onSelect: () => onExportNote(format),
    }));
  }, [viewMode, onExportTranscript, onExportNote, exportRecorderLabel, t]);

  return (
    <div className="flex h-full min-h-0">
      <div className="@container/note-editor flex-1 min-w-0 flex flex-col">
        <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-5 pt-5 pb-0")}>
          <div
            dir="auto"
            ref={titleRef}
            contentEditable={canEditNote}
            suppressContentEditableWarning
            onInput={handleTitleInput}
            onKeyDown={handleTitleKeyDown}
            onPaste={handleTitlePaste}
            data-placeholder={t("notes.editor.untitled")}
            className="text-3xl font-medium leading-tight text-primary bg-transparent outline-none tracking-[-0.01em] [overflow-wrap:anywhere] @max-[400px]/note-editor:text-[26px] empty:before:content-[attr(data-placeholder)] empty:before:text-primary/45 empty:before:pointer-events-none"
            role="textbox"
            aria-label={t("notes.editor.noteTitle")}
          />
          <div className="mt-3 flex flex-wrap items-center gap-2 [&>*]:max-w-full">
            {routineLinks?.routineName && (
              <span className={NOTE_META_CHIP_CLASS} title={routineLinks.routineName}>
                <Clock size={12} className="shrink-0" />
                <span className="truncate">{routineLinks.routineName}</span>
              </span>
            )}
            {routineLinks?.source && (
              <button
                type="button"
                className={NOTE_META_CHIP_CLASS}
                onClick={() =>
                  void window.electronAPI.routineOpenLinkedNote(routineLinks.source!.id)
                }
              >
                {routineLinks.source.title}
              </button>
            )}
            {routineLinks?.event &&
              (routineLinks.event.url ? (
                <button
                  type="button"
                  className={NOTE_META_CHIP_CLASS}
                  onClick={() => void window.electronAPI.openExternal(routineLinks.event!.url!)}
                >
                  {routineLinks.event.title}
                </button>
              ) : (
                <span className={NOTE_META_CHIP_CLASS}>{routineLinks.event.title}</span>
              ))}
            <NoteParticipants
              noteId={note.id}
              participants={parsedParticipants}
              automaticNamingScope={resolveSpeakerRoster(note, linkedEvent)}
              dateLabel={shortDate || undefined}
              dateTitle={noteDate}
              noteCreatedAt={note.created_at}
              linkedEventId={note.calendar_event_id || null}
              linkedEvent={linkedEvent}
              canEdit={canEditNote}
              ownedByUser={ownedByUser}
            />
            {isTeamNote && space && (
              <>
                <button
                  type="button"
                  onClick={() => navigateToContainer(space.id, null)}
                  className={NOTE_META_CHIP_CLASS}
                >
                  {space.emoji ? (
                    <span className="text-[11px] leading-none shrink-0" aria-hidden="true">
                      {space.emoji}
                    </span>
                  ) : (
                    <Users size={14} className="shrink-0 text-primary/60" />
                  )}
                  <span dir="auto" className="truncate max-w-32">
                    {space.name}
                  </span>
                </button>
                {folders && onMoveToFolder && (canMoveToFolders || folderName) && (
                  <span aria-hidden="true" className="text-xs text-primary/45">
                    /
                  </span>
                )}
              </>
            )}
            {folders && onMoveToFolder && !canMoveToFolders && folderName && (
              <span className={cn(NOTE_META_CHIP_CLASS, "cursor-default")}>
                <FolderOpen size={14} className="shrink-0 text-primary/60" />
                <span dir="auto" className="truncate">
                  {folderName}
                </span>
              </span>
            )}
            {folders && onMoveToFolder && canMoveToFolders && (
              <DropdownMenu
                onOpenChange={(open) => {
                  if (!open) {
                    setFolderSearch("");
                    setIsCreatingFolder(false);
                    setNewFolderName("");
                  }
                }}
              >
                <DropdownMenuTrigger asChild>
                  <button className={NOTE_META_CHIP_CLASS}>
                    <FolderOpen size={14} className="shrink-0 text-primary/60" />
                    {folderName ? (
                      <span dir="auto" className="truncate">
                        {folderName}
                      </span>
                    ) : (
                      t("notes.editor.noFolder")
                    )}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" sideOffset={6} className="min-w-44 p-1">
                  {folders.length > 5 && (
                    <>
                      <div className="relative px-1.5 py-0.5">
                        <Search
                          size={9}
                          className="absolute start-3.5 top-1/2 -translate-y-1/2 text-primary/45 pointer-events-none"
                        />
                        <input
                          dir="auto"
                          value={folderSearch}
                          onChange={(e) => setFolderSearch(e.target.value)}
                          onKeyDown={(e) => e.stopPropagation()}
                          placeholder={t("notes.context.searchFolders")}
                          className="input-inline w-full ps-4.5 pe-1 py-0.5 text-xs text-primary placeholder:text-primary/45 outline-none border-none appearance-none"
                        />
                      </div>
                      <DropdownMenuSeparator />
                    </>
                  )}
                  <div className="overflow-y-auto max-h-48">
                    {filteredFolders.map((folder) => {
                      const isCurrent = folder.id === note.folder_id;
                      return (
                        <DropdownMenuItem
                          key={folder.id}
                          disabled={isCurrent}
                          onClick={() => onMoveToFolder(note.id, folder.id)}
                          className="text-xs gap-2 rounded-md px-2 py-1.5"
                        >
                          <FolderOpen size={11} className="text-primary/45 shrink-0" />
                          <span dir="auto" className="truncate flex-1">
                            {folderPathLabel(folder, folders, t)}
                          </span>
                          {isCurrent && <Check size={9} className="text-brand-solid shrink-0" />}
                        </DropdownMenuItem>
                      );
                    })}
                    {folderSearch && filteredFolders.length === 0 && (
                      <p className="text-xs text-primary/45 text-center py-1.5">
                        {t("notes.context.noResults")}
                      </p>
                    )}
                  </div>
                  {onCreateFolderAndMove && (
                    <>
                      <DropdownMenuSeparator />
                      {isCreatingFolder ? (
                        <div className="px-1">
                          <input
                            dir="auto"
                            autoFocus
                            value={newFolderName}
                            onChange={(e) => setNewFolderName(e.target.value)}
                            onKeyDown={(e) => {
                              e.stopPropagation();
                              if (e.key === "Enter" && newFolderName.trim()) {
                                onCreateFolderAndMove(note.id, newFolderName.trim());
                                setNewFolderName("");
                                setIsCreatingFolder(false);
                              }
                              if (e.key === "Escape") {
                                setIsCreatingFolder(false);
                                setNewFolderName("");
                              }
                            }}
                            placeholder={t("notes.folders.folderName")}
                            className="input-inline w-full px-2 py-1.5 rounded-md bg-transparent text-xs text-primary placeholder:text-primary/45 outline-none border-none appearance-none"
                          />
                        </div>
                      ) : (
                        <DropdownMenuItem
                          onSelect={(e) => {
                            e.preventDefault();
                            setIsCreatingFolder(true);
                          }}
                          className="text-xs gap-2 rounded-md px-2 py-1.5 text-primary/45"
                        >
                          <Plus size={10} />
                          {t("notes.context.newFolder")}
                        </DropdownMenuItem>
                      )}
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {isTeamNote && space?.cloud_space_id && (
              <button
                type="button"
                onClick={() => setMembersDialogOpen(true)}
                aria-label={t("notes.spaces.teamsMembers.title", { space: space.name })}
                className={NOTE_META_CHIP_CLASS}
              >
                <Users size={14} className="shrink-0 text-primary/60" />
                {/* member_count tracks explicit rosters only — the audience always includes the viewer */}
                {Math.max(1, space.member_count ?? 1)}
              </button>
            )}
            {isSaving && (
              <span className="inline-flex items-center gap-1 text-xs text-primary/45 tabular-nums">
                <Loader2 size={10} className="animate-spin" />
                {t("notes.editor.saving")}
              </span>
            )}
          </div>
          <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
            <div
              ref={segmentScrollRef}
              className="scrollbar-hidden flex min-w-0 max-w-full items-center overflow-x-auto"
            >
              <div
                ref={segmentContainerRef}
                className="relative flex shrink-0 items-center rounded-full bg-surface-tertiary p-0.5 dark:bg-surface-secondary"
              >
                <div
                  className="pointer-events-none absolute top-0.5 left-0 rounded-full bg-surface-primary shadow-sm transition-[width,height,transform,opacity] duration-200 ease-out dark:bg-surface-tertiary"
                  style={indicatorStyle}
                />
                <button
                  data-segment-button
                  data-segment-value="transcript"
                  onClick={() => setSelectedViewMode("transcript")}
                  className={cn(
                    SEGMENT_BUTTON_CLASS,
                    viewMode === "transcript"
                      ? "text-primary"
                      : "text-primary/60 hover:text-primary/80"
                  )}
                >
                  {isRecording ? <RecordingWave /> : <MessageSquareText size={12} />}
                  {t("notes.editor.transcript")}
                </button>
                <button
                  data-segment-button
                  data-segment-value="raw"
                  onClick={() => setSelectedViewMode("raw")}
                  className={cn(
                    SEGMENT_BUTTON_CLASS,
                    viewMode === "raw" ? "text-primary" : "text-primary/60 hover:text-primary/80"
                  )}
                >
                  <AlignLeft size={12} />
                  {t("notes.editor.notes")}
                </button>
                {enhancement && (
                  <div
                    ref={summaryTabRef}
                    data-segment-button
                    data-segment-value="enhanced"
                    className={cn(
                      "relative z-1 flex items-center",
                      viewMode === "enhanced"
                        ? "text-primary"
                        : "text-primary/60 hover:text-primary/80"
                    )}
                  >
                    <button
                      onClick={() => setSelectedViewMode("enhanced")}
                      className={cn(SEGMENT_BUTTON_CLASS, canRunTemplate && "pe-1")}
                    >
                      <Sparkles size={12} />
                      <span className="max-w-32 truncate">{summaryLabel}</span>
                      {enhancement.isStale && (
                        <span
                          className="h-1 w-1 rounded-full bg-amber-solid/60"
                          title={t("notes.editor.staleIndicator")}
                        />
                      )}
                    </button>
                    {canRunTemplate && noteTemplate && (
                      <TemplatePicker
                        templates={templates}
                        current={noteTemplate}
                        onRun={(template) => requestNoteAction(template)}
                        onManage={() => onManageActions?.("template")}
                        disabled={isActionRunning}
                        alignTo={summaryTabRef}
                      >
                        <button
                          type="button"
                          aria-label={t("notes.templates.select")}
                          className={cn(SEGMENT_BUTTON_CLASS, "ps-1 pe-2")}
                        >
                          <ChevronDown size={12} />
                        </button>
                      </TemplatePicker>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="flex w-full shrink-0 flex-wrap items-center gap-2 @[650px]/note-editor:w-auto">
              {viewMode === "transcript" && !isRecording && note.cloud_transcript && (
                <button
                  type="button"
                  onClick={() => void handleCloudLabels(false)}
                  className="rounded-md border border-default/70 px-2.5 py-1.5 text-xs font-medium hover:bg-text-primary/5"
                >
                  {t("notes.speaker.useCloudLabels")}
                </button>
              )}
              {viewMode === "transcript" && !isRecording && canUndoCloudLabels && (
                <button
                  type="button"
                  onClick={() => void handleCloudLabels(true)}
                  className="rounded-md border border-default/70 px-2.5 py-1.5 text-xs font-medium hover:bg-text-primary/5"
                >
                  {t("notes.speaker.undoCloudLabels")}
                </button>
              )}
              {reviewCount > 0 && !isRecording && (
                <button
                  type="button"
                  aria-pressed={reviewOnly}
                  onClick={() => {
                    setSelectedViewMode("transcript");
                    setReviewOnly((current) => !current);
                  }}
                  className="rounded-md border border-default/70 bg-surface-primary/40 px-2.5 py-1.5 text-xs font-medium hover:bg-text-primary/5 focus-visible:ring-1 focus-visible:ring-focus"
                >
                  {reviewOnly
                    ? t("notes.speaker.showAll")
                    : t("notes.speaker.reviewStretches", { n: reviewCount })}
                </button>
              )}
              {canEditNote && (
                <NoteRecordControl
                  isRecording={isRecording}
                  isProcessing={isProcessing}
                  disabled={!recordingAllowed}
                  disabledReason={t(
                    recordingChoiceRefusal?.messageKey ??
                      MEETING_RECORDING_REFUSAL_KEYS[recordingRefusal]
                  )}
                  onStart={handleStartRecording}
                  onStop={onStopRecording}
                />
              )}
              {canEditNote && isRecording && <MicMuteButton />}
              <div className={cn(SPLIT_BUTTON_GROUP_CLASS, "h-[30px] shrink-0")}>
                <button
                  type="button"
                  onClick={() => openShare("open")}
                  className={cn(SPLIT_BUTTON_SEGMENT_CLASS, "gap-1.5 ps-2.5 pe-3")}
                >
                  <Lock size={13} className={isShared ? "text-brand-solid" : "text-primary/60"} />
                  {t("noteEditor.share.button")}
                </button>
                <span aria-hidden="true" className={SPLIT_BUTTON_DIVIDER_CLASS} />
                <button
                  type="button"
                  onClick={() => openShare("copy-link")}
                  aria-label={t("noteEditor.share.dialog.copyLink")}
                  className={cn(SPLIT_BUTTON_SEGMENT_CLASS, "w-[30px] justify-center")}
                >
                  <Link2 size={13} className="text-primary/60" />
                </button>
              </div>
            </div>
          </div>
        </div>

        {conflict && (
          <div
            className={cn(
              "h-8 mt-2 shrink-0",
              "bg-amber-surface",
              "border-y border-amber",
              "animate-in slide-in-from-top-2 duration-300"
            )}
          >
            <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex h-full items-center gap-2 px-5")}>
              <span className="w-1 h-1 rounded-full bg-amber-solid/60 shrink-0" />
              <p className="text-[11px] text-primary/50 flex-1 truncate">
                {t("notes.spaces.conflictBanner")}
                {conflictEditorName && (
                  <span className="text-primary/45">
                    {" "}
                    {t("notes.spaces.editedBy", {
                      name: conflictEditorName,
                      time: formatRelativeTime(conflict.updated_at, t, locale),
                    })}
                  </span>
                )}
              </p>
              <button
                onClick={handleConflictRefresh}
                className="text-[11px] font-medium text-primary/50 hover:text-primary/70 transition-colors shrink-0 px-1 -mx-1 rounded outline-none focus-visible:ring-1 focus-visible:ring-focus/30"
              >
                {t("notes.spaces.conflictRefresh")}
              </button>
              <button
                onClick={handleConflictKeep}
                className="text-[11px] font-medium text-primary/45 hover:text-primary/55 transition-colors shrink-0 px-1 -mx-1 rounded outline-none focus-visible:ring-1 focus-visible:ring-focus/30"
              >
                {t("notes.spaces.conflictKeep")}
              </button>
            </div>
          </div>
        )}

        {speakerHistoryQuarantined && (
          <p role="status" className="px-4 py-2 text-sm text-red-solid">
            {t("notes.speaker.historyQuarantined")}
          </p>
        )}
        {speakerCorrectionError && (
          <p role="alert" className="px-4 py-2 text-sm text-red-solid">
            {speakerCorrectionError}
          </p>
        )}
        {isRecording && speakerAnchorStatus && (
          <p role="status" className="px-4 py-2 text-xs text-secondary">
            {speakerAnchorStatus.state === "active"
              ? t("notes.speaker.anchorActive")
              : t(
                  `notes.speaker.anchorReason.${speakerAnchorStatus.reason || "not_current_meeting"}`
                )}
          </p>
        )}
        {speakerSplitReport && (
          <p role="status" className="px-4 py-2 text-sm text-secondary">
            {speakerSplitReport}
          </p>
        )}
        {/* Explain managed meeting and model restrictions beside their settings action. */}
        {connectionStartStatus === "retrying" && (
          <div className="h-8 mt-2 shrink-0 border-y border-default/50 bg-surface-secondary/40">
            <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex h-full items-center gap-2 px-5")}>
              <Loader2
                aria-hidden="true"
                className="w-3 h-3 shrink-0 animate-spin text-primary/50"
              />
              <p
                role="status"
                title={t("notes.editor.retryingConnection")}
                className="text-[11px] text-primary/60 flex-1 truncate"
              >
                {t("notes.editor.retryingConnection")}
              </p>
            </div>
          </div>
        )}

        {/* Without permission to record, the policy banner below explains instead. */}
        {connectionStartStatus === "failed" && showsConnectionFailure && (
          <div className="h-8 mt-2 shrink-0 border-y border-amber-solid/20 bg-amber-solid/8 dark:bg-amber-solid/10">
            <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex h-full items-center gap-2 px-5")}>
              <AlertTriangle aria-hidden="true" className="w-3 h-3 shrink-0 text-amber-solid" />
              <p
                role="alert"
                title={t("notes.editor.connectionStartFailed")}
                className="text-[11px] text-amber flex-1 truncate"
              >
                {t("notes.editor.connectionStartFailed")}
              </p>
              <button
                type="button"
                onClick={handleRetryConnection}
                disabled={isProcessing}
                className="shrink-0 rounded-sm text-[11px] font-medium text-amber hover:underline disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
              >
                {t("notes.editor.retryConnection")}
              </button>
              <button
                type="button"
                onClick={dismissConnectionStartFailure}
                aria-label={t("common.dismiss")}
                className="shrink-0 rounded-sm p-0.5 text-amber/70 hover:text-amber focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
              >
                <X aria-hidden="true" className="w-3 h-3" />
              </button>
            </div>
          </div>
        )}

        {/* The org's meeting switch and a refused local model earn a banner; other restrictions just disable recording. */}
        {canEditNote &&
          !recordingAllowed &&
          (recordingRefusal === "disabled" || recordingChoiceRefusal) && (
            <div className="h-8 mt-2 shrink-0 border-y border-amber-solid/20 bg-amber-solid/8 dark:bg-amber-solid/10">
              <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex h-full items-center gap-2 px-5")}>
                <AlertTriangle aria-hidden="true" className="w-3 h-3 shrink-0 text-amber-solid" />
                <p role="status" className="text-[11px] text-amber flex-1 truncate">
                  {t(recordingChoiceRefusal?.messageKey ?? MEETING_RECORDING_REFUSAL_KEYS.disabled)}
                </p>
                {recordingChoiceRefusal && (
                  <button
                    type="button"
                    onClick={() => openProviderSettings("noteRecording")}
                    className="shrink-0 rounded-sm text-[11px] font-medium text-amber hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
                  >
                    {t("providerErrors.openSettings")}
                  </button>
                )}
              </div>
            </div>
          )}

        {/* notes that link here with [[title]]. */}
        <NoteBacklinks
          noteId={note.id}
          title={note.title || ""}
          className={cn(PAGE_CONTENT_WIDTH_CLASS, "shrink-0 px-5")}
        />
        <div className="flex-1 relative min-h-0">
          <div ref={contentScrollRef} className="h-full overflow-y-auto">
            {viewMode === "transcript" && (hasChatSegments || isLiveTranscript) ? (
              isLiveTranscript ? (
                <LiveMeetingTranscriptChat
                  noteId={note.id}
                  speakerActionLog={note.speaker_action_log}
                  readOnly={!canEditNote}
                  focusRowId={peopleFocusRowId}
                  isRecording={isRecording}
                  recorderLabel={recorderLabel}
                  contentClassName={PAGE_CONTENT_WIDTH_CLASS}
                  speakerMappings={speakerMappings}
                  speakerProfiles={speakerProfiles}
                  participants={parsedParticipants}
                  isDiarizing={isDiarizing}
                  sessionDiarizationEnabled={sessionDiarizationEnabled}
                  sessionExpectedCount={sessionExpectedCount}
                  userTouchedStepper={userTouchedStepper}
                  sessionSharedMic={sessionSharedMic}
                  onSetSessionSharedMic={canEditNote ? onSetSessionSharedMic : undefined}
                  onSetSessionDiarizationEnabled={
                    canEditNote ? onSetSessionDiarizationEnabled : undefined
                  }
                  onSetSessionExpectedCount={canEditNote ? onSetSessionExpectedCount : undefined}
                  {...rosterActions}
                  onMapSpeaker={canEditNote ? handleMapSpeaker : undefined}
                  onAssignSpeakerScope={canEditNote ? handleAssignSpeakerScope : undefined}
                  onSplitCluster={canEditNote && !isRecording ? handleSplitCluster : undefined}
                  onUndoCorrection={canEditNote ? handleUndoSpeakerCorrection : undefined}
                  onConfirmSuggestion={canEditNote ? handleConfirmSuggestion : undefined}
                  onDismissSuggestion={canEditNote ? handleDismissSuggestion : undefined}
                  onAttachSpeakerEmail={canEditNote ? handleAttachSpeakerEmail : undefined}
                />
              ) : (
                <MeetingTranscriptChat
                  focusRowId={peopleFocusRowId}
                  contentClassName={PAGE_CONTENT_WIDTH_CLASS}
                  noteId={note.id}
                  speakerActionLog={note.speaker_action_log}
                  readOnly={!canEditNote}
                  recorderLabel={recorderLabel}
                  segments={displaySegments}
                  speakerMappings={speakerMappings}
                  speakerProfiles={knownSpeakers}
                  participants={parsedParticipants}
                  isDiarizing={isDiarizing}
                  sessionDiarizationEnabled={sessionDiarizationEnabled}
                  sessionExpectedCount={sessionExpectedCount}
                  userTouchedStepper={userTouchedStepper}
                  sessionSharedMic={sessionSharedMic}
                  onSetSessionSharedMic={canEditNote ? onSetSessionSharedMic : undefined}
                  onSetSessionDiarizationEnabled={
                    canEditNote ? onSetSessionDiarizationEnabled : undefined
                  }
                  onSetSessionExpectedCount={canEditNote ? onSetSessionExpectedCount : undefined}
                  {...rosterActions}
                  onMapSpeaker={canEditNote ? handleMapSpeaker : undefined}
                  onAssignSpeakerScope={canEditNote ? handleAssignSpeakerScope : undefined}
                  onSplitCluster={canEditNote && !isRecording ? handleSplitCluster : undefined}
                  onUndoCorrection={canEditNote ? handleUndoSpeakerCorrection : undefined}
                  onConfirmSuggestion={canEditNote ? handleConfirmSuggestion : undefined}
                  onDismissSuggestion={canEditNote ? handleDismissSuggestion : undefined}
                  onAttachSpeakerEmail={canEditNote ? handleAttachSpeakerEmail : undefined}
                  selectedSegmentIds={selectedSegmentIds}
                  onToggleSelect={canEditNote ? handleToggleSelect : undefined}
                  reviewOnly={reviewOnly && reviewCount > 0}
                />
              )
            ) : viewMode === "transcript" && hasMeetingTranscript ? (
              // Each tab keys its own editor, so undo never crosses tabs: an
              // undo step from one tab would replay over the other and save it.
              <RichTextEditor key="transcript" value={note.transcript || ""} disabled />
            ) : viewMode === "transcript" ? (
              <div
                className={cn(
                  PAGE_CONTENT_WIDTH_CLASS,
                  "flex min-h-80 flex-col items-center px-4 pt-16 text-center"
                )}
              >
                <ThemedEmptyIllustration
                  light={transcriptsEmptyLight}
                  dark={transcriptsEmptyDark}
                  width={590}
                  height={77}
                />
                <h2 className="mt-12 text-xl font-semibold text-primary">
                  {t("notes.editor.transcriptEmptyTitle")}
                </h2>
                <p className="mt-2 max-w-xs text-base leading-6 text-secondary">
                  {t("notes.editor.transcriptEmptyDescription")}
                </p>
                {canEditNote && recordingAllowed && connectionStartStatus !== "failed" && (
                  <Button
                    className="mt-6 rounded-full px-5 font-medium"
                    onClick={handleStartRecording}
                    disabled={isProcessing}
                  >
                    {t("notes.editor.startRecording")}
                  </Button>
                )}
              </div>
            ) : viewMode === "enhanced" && enhancement ? (
              <RichTextEditor
                key="enhanced"
                value={enhancement.content}
                onChange={handleEnhancedChange}
                disabled={!canEditNote}
                mentionPeople={mentionPeople}
              />
            ) : (
              <RichTextEditor
                key="raw"
                value={note.content}
                onChange={handleContentChange}
                editorRef={editorRef}
                placeholder={t("notes.editor.startWriting")}
                disabled={!canEditNote || actionProcessingState === "processing"}
                mentionPeople={mentionPeople}
              />
            )}
          </div>
          <ActionProcessingOverlay
            state={
              isWaitingForSummaryDiarization ? "processing" : (actionProcessingState ?? "idle")
            }
            actionName={
              isWaitingForSummaryDiarization && activePendingSummary
                ? (getActionName(activePendingSummary, t) ?? actionName ?? null)
                : (actionName ?? null)
            }
            statusLabel={
              isWaitingForSummaryDiarization
                ? t("notes.speaker.waitingForSpeakersBeforeSummary")
                : null
            }
            progress={actionProgress ?? null}
            onRunNow={
              isWaitingForSummaryDiarization && activePendingSummary && canEditNote
                ? () => {
                    clearPendingSummaryForNote(note.id);
                    onRunNoteAction?.(activePendingSummary);
                  }
                : undefined
            }
            onCancel={
              isWaitingForSummaryDiarization
                ? () => clearPendingSummaryForNote(note.id)
                : onCancelAction
            }
          />
          <div
            className="absolute bottom-0 left-0 right-0 h-20 pointer-events-none"
            style={{
              background: "linear-gradient(to bottom, transparent, var(--color-surface-primary))",
            }}
          />
          {canEditNote && !isRecording && selectedSegmentIds.size > 0 && (
            <div className="absolute bottom-20 left-1/2 -translate-x-1/2 z-20 pointer-events-auto">
              <SelectionBar
                onClear={handleClearSelection}
                speakerProfiles={knownSpeakers}
                participants={parsedParticipants}
                onAssignName={handleBulkAssignName}
                selectedSegments={displaySegments.filter((segment) =>
                  selectedSegmentIds.has(segment.id)
                )}
                speakerMappings={speakerMappings}
                t={t}
              />
            </div>
          )}
          <NoteBottomBar
            isRecording={isLiveTranscript}
            draftText={chatDraft}
            onDraftChange={setChatDraft}
            onAskSubmit={handleAskSubmit}
            onInputFocus={handleChatInputFocus}
            onInputEscape={closeChat}
            onClickOutside={closeChat}
            chatOpen={chatMode === "floating"}
            floatingPanelRef={floatingChatPanelRef}
            actionPicker={
              offersActions &&
              noteActions.length > 0 && (
                <ActionPicker
                  actions={noteActions}
                  canRun={canRunAction}
                  onRunAction={runAction}
                  onManageActions={() => onManageActions?.("action")}
                />
              )
            }
            actionChips={offersActions && <ActionChips {...chipProps} />}
            slashCommands={actionCommands}
            callout={
              showSummaryCallout &&
              selectedSegmentIds.size === 0 && (
                <PreSummaryTemplateCallout
                  visible
                  noteId={note.id}
                  savedTemplateId={note.enhancement_template_id}
                  templates={templates}
                  disabled={isActionRunning}
                  onRun={(template) => requestNoteAction(template)}
                  onManage={() => onManageActions?.("template")}
                />
              )
            }
            footnote={
              viewMode === "transcript" &&
              (hasChatSegments || isLiveTranscript) && (
                <>
                  <ShieldCheck size={10} className="shrink-0" />
                  <span>{t("notes.speaker.consentNotice")}</span>
                </>
              )
            }
            hideInput={chatMode === "sidebar"}
          />
        </div>
      </div>
      {chatMode === "sidebar" && (
        <EmbeddedChat
          onClose={closeChat}
          messages={embeddedChat.messages}
          agentState={embeddedChat.agentState}
          draftText={chatDraft}
          onDraftChange={setChatDraft}
          onTextSubmit={embeddedChat.sendMessage}
          onCancel={embeddedChat.cancelStream}
          noteConversations={embeddedChat.noteConversations}
          activeConversationId={embeddedChat.activeConversationId}
          onSwitchConversation={embeddedChat.switchConversation}
          onNewChat={embeddedChat.startNewChat}
          actionChips={offersActions && <ActionChips {...chipProps} docked />}
          slashCommands={actionCommands}
        />
      )}
      <ShareNoteDialog
        open={shareDialogOpen}
        onOpenChange={setShareDialogOpen}
        note={note}
        exportOptions={exportOptions}
        copyLinkOnOpen={shareIntent === "copy-link"}
      />
      {isTeamNote && space?.cloud_space_id && (
        <SpaceSettingsDialog
          space={space}
          open={membersDialogOpen}
          onOpenChange={setMembersDialogOpen}
          initialTab="members"
        />
      )}
    </div>
  );
}
