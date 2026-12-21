import React, { createContext, useContext, useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  useSettingsStore,
  initializeSettings,
  selectLocalServerPrefs,
  selectDictationSpeechPrefs,
} from "../stores/settingsStore";
import logger from "../utils/logger";
import { subscribeAgentNameChanges } from "../utils/agentName";
import { appendCleanupSuffixes, getCleanupSystemPrompt } from "../config/prompts";
import { getCleanupPromptProfile } from "../config/cleanupPromptProfiles";
import { getCleanupLanguageContext } from "../utils/chineseScript";
import { getLlmDictionaryWords, type Snippet } from "../utils/snippets";
import { useLocalStorage } from "./useLocalStorage";
import type {
  ChineseScriptPreference,
  EnglishVariantPreference,
  LocalTranscriptionProvider,
  InferenceMode,
  SelfHostedType,
} from "../types/electron";
import type { GeminiTranscriptionMode } from "../utils/gemini.js";
import type { SharedHintWords } from "../utils/sharedDictionaryHints";
import {
  effectiveAudioRetentionDays,
  effectiveLocalHistoryEnabled,
  isLocalHistoryPolicyResolved,
  isPolicySettled,
} from "../stores/policyRules";
import { useEnterpriseIdentityStore } from "../stores/enterpriseIdentityStore";
import { usePolicyStore } from "../stores/policyStore";
import { usePolicySnapshot } from "./usePolicy";

export interface TranscriptionSettings {
  uiLanguage: string;
  useLocalWhisper: boolean;
  whisperModel: string;
  localTranscriptionProvider: LocalTranscriptionProvider;
  parakeetModel: string;
  cohereModel: string;
  allowOpenAIFallback: boolean;
  allowLocalFallback: boolean;
  fallbackWhisperModel: string;
  preferredLanguage: string;
  /** When transcription language is Auto, force Chinese output script. See #975. */
  chineseScriptPreference: ChineseScriptPreference;
  /** When transcription language is Auto, prefer British or American English spelling. See #889. */
  englishVariantPreference: EnglishVariantPreference;
  cloudTranscriptionProvider: string;
  cloudTranscriptionModel: string;
  geminiTranscriptionMode?: GeminiTranscriptionMode;
  cloudTranscriptionBaseUrl?: string;
  cloudTranscriptionMode: string;
  transcriptionMode: InferenceMode;
  remoteTranscriptionType: SelfHostedType;
  remoteTranscriptionUrl: string;
  remoteTranscriptionModel: string;
  customDictionary: string[];
  snippets: Snippet[];
  // Teammates' words, already filtered to what may reach the prompt (see selectSharedHintWords).
  sharedDictionaryHints: SharedHintWords;
  assemblyAiStreaming: boolean;
  showTranscriptionPreview: boolean;
}

export interface CleanupSettings {
  autoGenerateNoteTitle: boolean;
  useCleanupModel: boolean;
  useDictationAgent: boolean;
  cleanupModel: string;
  cleanupProvider: string;
  cleanupCloudBaseUrl?: string;
  cleanupCloudMode: string;
  cleanupMode: InferenceMode;
  cleanupRemoteUrl: string;
}

export interface HotkeySettings {
  dictationKey: string;
  /** Hotkeys actually registered by the main process (may be a subset of
   * dictationKey, e.g. primary-only on GNOME/KDE/Hyprland). Display-only. */
  activeDictationKey: string | null;
  meetingKey: string;
  voiceAgentKey: string;
  meetingHotkeyLayoutMode: "side-panel" | "full-width";
  activationMode: "tap" | "push";
}

export interface OnboardingSettings {
  onboardingUseCases: string[];
  onboardingUseCaseNote: string;
  spokenLanguages: string[];
}

export interface MicrophoneSettings {
  microphoneSelectionMode: "system" | "built-in" | "specific";
  preferBuiltInMic: boolean;
  selectedMicDeviceId: string;
  selectedMicDeviceLabel: string;
  micWarmHoldSeconds: number;
}

export interface ApiKeySettings {
  openaiApiKey: string;
  anthropicApiKey: string;
  geminiApiKey: string;
  groqApiKey: string;
  xaiApiKey: string;
  mistralApiKey: string;
  sarvamApiKey: string;
  openrouterApiKey: string;
  cortiClientId: string;
  cortiClientSecret: string;
  cortiApiKey: string;
  tinfoilApiKey: string;
  deepgramApiKey: string;
  assemblyaiApiKey: string;
  zoomScribeApiKey: string;
  elevenlabsApiKey: string;
  cohereApiKey: string;
  customTranscriptionApiKey: string;
  cleanupCustomApiKey: string;
}

export interface PrivacySettings {
  cloudBackupEnabled: boolean;
  insightsSyncEnabled: boolean;
  audioRetentionDays: number;
  transcriptRetentionDays: number;
  dataRetentionEnabled: boolean;
  saveDiscardedTranscriptions: boolean;
}

export interface ThemeSettings {
  theme: "light" | "dark" | "auto";
}

export interface ChatAgentSettings {
  chatAgentModel: string;
  chatAgentProvider: string;
  chatAgentCloudMode: string;
  chatAgentMode: InferenceMode;
  chatAgentCloudBaseUrl: string;
  chatAgentRemoteUrl: string;
  chatAgentCustomApiKey: string;
}

interface AutoLearnCorrectionsValue {
  autoLearnCorrections: boolean;
  setAutoLearnCorrections: (enabled: boolean) => void;
}

const AutoLearnCorrectionsContext = createContext<AutoLearnCorrectionsValue | null>(null);

function useSettingsLifecycle(): AutoLearnCorrectionsValue {
  const applyCustomDictionaryFromExternal = useSettingsStore(
    (settings) => settings.applyCustomDictionaryFromExternal
  );
  const applySnippetsFromExternal = useSettingsStore(
    (settings) => settings.applySnippetsFromExternal
  );

  // One-time initialization: sync API keys, dictation key, activation mode,
  // and dictionary from the main process / SQLite.
  useEffect(() => {
    initializeSettings().catch((err) => {
      logger.warn(
        "Failed to initialize settings store",
        { error: (err as Error).message },
        "settings"
      );
    });
  }, []);

  useEffect(subscribeAgentNameChanges, []);

  // Refresh the in-memory store from main-process broadcasts (auto-learn, sync
  // pulls) without re-triggering a sync — that would loop, since pulls emit the
  // broadcast. Writes that must sync go through setCustomDictionary instead.
  useEffect(() => {
    if (typeof window === "undefined" || !window.electronAPI?.onDictionaryUpdated) return;
    return window.electronAPI.onDictionaryUpdated((words: string[]) => {
      if (Array.isArray(words)) applyCustomDictionaryFromExternal(words);
    });
  }, [applyCustomDictionaryFromExternal]);

  useEffect(() => {
    if (typeof window === "undefined" || !window.electronAPI?.onSnippetsUpdated) return;
    return window.electronAPI.onSnippetsUpdated((snippets: Snippet[]) => {
      if (Array.isArray(snippets)) applySnippetsFromExternal(snippets);
    });
  }, [applySnippetsFromExternal]);

  // Auto-learn corrections from user edits in external apps
  const [autoLearnCorrections, setAutoLearnCorrectionsRaw] = useLocalStorage(
    "autoLearnCorrections",
    true,
    {
      serialize: String,
      deserialize: (value: string) => value !== "false",
    }
  );
  useEffect(() => {
    window.electronAPI?.setAutoLearnEnabled?.(autoLearnCorrections);
  }, [autoLearnCorrections]);

  // Retention periods are enforced by the main process cleanup sweep
  const audioRetentionDays = useSettingsStore((settings) => settings.audioRetentionDays);
  const transcriptRetentionDays = useSettingsStore((settings) => settings.transcriptRetentionDays);
  const dataRetentionEnabled = useSettingsStore((settings) => settings.dataRetentionEnabled);
  const enforcedAudioRetentionDays = usePolicyStore((policyState) =>
    effectiveAudioRetentionDays(policyState, audioRetentionDays)
  );
  // Sent alongside the periods because the main process reconstructs Insights
  // history from stored transcripts, and that must answer to the same switch.
  const enforcedDataRetentionEnabled = usePolicyStore((policyState) =>
    effectiveLocalHistoryEnabled(policyState, dataRetentionEnabled)
  );
  // Reported alongside the value because history reconstruction reads that
  // switch as consent, and until the policy settles it is only a default.
  const localHistoryPolicyResolved = usePolicyStore(isLocalHistoryPolicyResolved);
  useEffect(() => {
    window.electronAPI?.syncRetentionSettings?.({
      audioRetentionDays: enforcedAudioRetentionDays,
      transcriptRetentionDays,
      dataRetentionEnabled: enforcedDataRetentionEnabled,
      localHistoryPolicyResolved,
    });
  }, [
    enforcedAudioRetentionDays,
    transcriptRetentionDays,
    enforcedDataRetentionEnabled,
    localHistoryPolicyResolved,
  ]);

  // Sync startup pre-warming preferences to main process. Every window sends
  // policy-effective local models for all scopes before main decides to stop the shared server.
  const preferredLanguage = useSettingsStore((settings) => settings.preferredLanguage);
  const keepLocalModelLoaded = useSettingsStore((settings) => settings.keepLocalModelLoaded);
  const unloadTranscriptionModelWhenIdle = useSettingsStore(
    (settings) => settings.unloadTranscriptionModelWhenIdle
  );
  const policySnapshot = usePolicySnapshot();
  const dictationSpeechPrefs = useSettingsStore(
    useShallow((state) => selectDictationSpeechPrefs(state, policySnapshot))
  );
  const localServerPrefs = useSettingsStore(
    useShallow((state) => selectLocalServerPrefs(state, policySnapshot))
  );
  // Also observe managed route changes, which change these prefs without a settings
  // write, so assigning or removing a managed provider updates the main process.
  useEnterpriseIdentityStore(
    useShallow(() => ({
      ...selectLocalServerPrefs(useSettingsStore.getState(), policySnapshot),
      ...selectDictationSpeechPrefs(useSettingsStore.getState(), policySnapshot),
    }))
  );
  const localCleanupPrompt = useSettingsStore((state) => {
    if (
      !localServerPrefs.useCleanupModel ||
      localServerPrefs.cleanupMode !== "local" ||
      !localServerPrefs.cleanupModel
    ) {
      return undefined;
    }
    const sourceLanguage =
      state.useDictationTranslation && state.translationTargetLanguage?.trim()
        ? state.translationSourceLanguage
        : state.preferredLanguage;
    const { language, cleanupScript, cleanupEnglishVariant } = getCleanupLanguageContext(
      sourceLanguage,
      state.chineseScriptPreference,
      state.englishVariantPreference
    );
    const dictionaryWords = getLlmDictionaryWords(state, { includeTriggers: true });
    const uiLanguage = state.uiLanguage || "en";
    const profile = getCleanupPromptProfile(localServerPrefs.cleanupModel, {
      inferenceScope: "dictationCleanup",
      hasCustomCleanupPrompt: !!state.customPrompts.cleanup,
    });
    if (profile) {
      return profile.appendsCleanupSuffixes
        ? appendCleanupSuffixes(profile.systemPrompt, {
            customDictionary: dictionaryWords,
            language,
            uiLanguage,
            toneStyle: null,
            cleanupScript,
            cleanupEnglishVariant,
          })
        : profile.systemPrompt;
    }
    return getCleanupSystemPrompt(
      state.agentName,
      dictionaryWords,
      language,
      uiLanguage,
      null,
      cleanupScript,
      undefined,
      cleanupEnglishVariant
    );
  });
  const policySettled = isPolicySettled(policySnapshot);
  // A sign-out before the policy fetch starts leaves the policy idle, so only
  // the cleared account scope says this window's deferred sync can now apply.
  const [signOuts, setSignOuts] = useState(0);
  useEffect(
    () =>
      window.electronAPI?.onActiveAccountScopeChanged?.((scope) => {
        if (!scope) setSignOuts((count) => count + 1);
      }),
    []
  );

  useEffect(() => {
    if (typeof window === "undefined" || !window.electronAPI?.syncStartupPreferences) return;

    window.electronAPI
      .syncStartupPreferences({
        ...dictationSpeechPrefs,
        language: preferredLanguage || undefined,
        ...localServerPrefs,
        localCleanupPrompt,
        keepLocalModelLoaded,
        unloadTranscriptionModelWhenIdle,
        policySettled,
      })
      .catch((err) =>
        logger.warn(
          "Failed to sync startup preferences",
          { error: (err as Error).message },
          "settings"
        )
      );
  }, [
    dictationSpeechPrefs,
    preferredLanguage,
    localServerPrefs,
    localCleanupPrompt,
    keepLocalModelLoaded,
    unloadTranscriptionModelWhenIdle,
    policySettled,
    signOuts,
  ]);

  return useMemo(
    () => ({ autoLearnCorrections, setAutoLearnCorrections: setAutoLearnCorrectionsRaw }),
    [autoLearnCorrections, setAutoLearnCorrectionsRaw]
  );
}

// Fork surfaces retain the settings API while upstream consumers use selectors.
export function useSettings() {
  const store = useSettingsStore();
  const { autoLearnCorrections, setAutoLearnCorrections } = useAutoLearnCorrections();
  return {
    useLocalWhisper: store.useLocalWhisper,
    whisperModel: store.whisperModel,
    uiLanguage: store.uiLanguage,
    localTranscriptionProvider: store.localTranscriptionProvider,
    parakeetModel: store.parakeetModel,
    cohereModel: store.cohereModel,
    allowOpenAIFallback: store.allowOpenAIFallback,
    allowLocalFallback: store.allowLocalFallback,
    fallbackWhisperModel: store.fallbackWhisperModel,
    preferredLanguage: store.preferredLanguage,
    chineseScriptPreference: store.chineseScriptPreference,
    cloudTranscriptionProvider: store.cloudTranscriptionProvider,
    cloudTranscriptionModel: store.cloudTranscriptionModel,
    cloudTranscriptionBaseUrl: store.cloudTranscriptionBaseUrl,
    cleanupCloudBaseUrl: store.cleanupCloudBaseUrl,
    cloudTranscriptionMode: store.cloudTranscriptionMode,
    cleanupCloudMode: store.cleanupCloudMode,
    transcriptionMode: store.transcriptionMode,
    remoteTranscriptionType: store.remoteTranscriptionType,
    remoteTranscriptionUrl: store.remoteTranscriptionUrl,
    remoteTranscriptionModel: store.remoteTranscriptionModel,
    cleanupMode: store.cleanupMode,
    cleanupRemoteUrl: store.cleanupRemoteUrl,
    customDictionary: store.customDictionary,
    snippets: store.snippets,
    sharedDictionaryHints: store.sharedDictionaryHints,
    setSnippets: store.setSnippets,
    assemblyAiStreaming: store.assemblyAiStreaming,
    setAssemblyAiStreaming: store.setAssemblyAiStreaming,
    autoGenerateNoteTitle: store.autoGenerateNoteTitle,
    setAutoGenerateNoteTitle: store.setAutoGenerateNoteTitle,
    useCleanupModel: store.useCleanupModel,
    useDictationAgent: store.useDictationAgent,
    cleanupModel: store.cleanupModel,
    cleanupProvider: store.cleanupProvider,
    openaiApiKey: store.openaiApiKey,
    anthropicApiKey: store.anthropicApiKey,
    geminiApiKey: store.geminiApiKey,
    groqApiKey: store.groqApiKey,
    xaiApiKey: store.xaiApiKey,
    mistralApiKey: store.mistralApiKey,
    openrouterApiKey: store.openrouterApiKey,
    tinfoilApiKey: store.tinfoilApiKey,
    deepgramApiKey: store.deepgramApiKey,
    assemblyaiApiKey: store.assemblyaiApiKey,
    dictationKey: store.dictationKey,
    meetingKey: store.meetingKey,
    voiceAgentKey: store.voiceAgentKey,
    meetingHotkeyLayoutMode: store.meetingHotkeyLayoutMode,
    setMeetingHotkeyLayoutMode: store.setMeetingHotkeyLayoutMode,
    theme: store.theme,
    setUseLocalWhisper: store.setUseLocalWhisper,
    setWhisperModel: store.setWhisperModel,
    setUiLanguage: store.setUiLanguage,
    setLocalTranscriptionProvider: store.setLocalTranscriptionProvider,
    setParakeetModel: store.setParakeetModel,
    setCohereModel: store.setCohereModel,
    setAllowOpenAIFallback: store.setAllowOpenAIFallback,
    setAllowLocalFallback: store.setAllowLocalFallback,
    setFallbackWhisperModel: store.setFallbackWhisperModel,
    setPreferredLanguage: store.setPreferredLanguage,
    setChineseScriptPreference: store.setChineseScriptPreference,
    setCloudTranscriptionProvider: store.setCloudTranscriptionProvider,
    setCloudTranscriptionModel: store.setCloudTranscriptionModel,
    setCloudTranscriptionBaseUrl: store.setCloudTranscriptionBaseUrl,
    setCloudTranscriptionMode: store.setCloudTranscriptionMode,
    setCleanupCloudBaseUrl: store.setCleanupCloudBaseUrl,
    setCleanupCloudMode: store.setCleanupCloudMode,
    setTranscriptionMode: store.setTranscriptionMode,
    setRemoteTranscriptionType: store.setRemoteTranscriptionType,
    setRemoteTranscriptionUrl: store.setRemoteTranscriptionUrl,
    setRemoteTranscriptionModel: store.setRemoteTranscriptionModel,
    setCleanupMode: store.setCleanupMode,
    setCleanupRemoteUrl: store.setCleanupRemoteUrl,
    setCustomDictionary: store.setCustomDictionary,
    updateCustomDictionary: store.updateCustomDictionary,
    setUseCleanupModel: store.setUseCleanupModel,
    setUseDictationAgent: store.setUseDictationAgent,
    setCleanupModel: store.setCleanupModel,
    setCleanupProvider: store.setCleanupProvider,
    setOpenaiApiKey: store.setOpenaiApiKey,
    setAnthropicApiKey: store.setAnthropicApiKey,
    setGeminiApiKey: store.setGeminiApiKey,
    setGroqApiKey: store.setGroqApiKey,
    setMistralApiKey: store.setMistralApiKey,
    customTranscriptionApiKey: store.customTranscriptionApiKey,
    setCustomTranscriptionApiKey: store.setCustomTranscriptionApiKey,
    cleanupCustomApiKey: store.cleanupCustomApiKey,
    setCleanupCustomApiKey: store.setCleanupCustomApiKey,
    setDictationKey: store.setDictationKey,
    setMeetingKey: store.setMeetingKey,
    setVoiceAgentKey: store.setVoiceAgentKey,
    onboardingUseCases: store.onboardingUseCases,
    setOnboardingUseCases: store.setOnboardingUseCases,
    onboardingUseCaseNote: store.onboardingUseCaseNote,
    setOnboardingUseCaseNote: store.setOnboardingUseCaseNote,
    spokenLanguages: store.spokenLanguages,
    setSpokenLanguages: store.setSpokenLanguages,
    setTheme: store.setTheme,
    activationMode: store.activationMode,
    setActivationMode: store.setActivationMode,
    notificationsEnabled: store.notificationsEnabled,
    setNotificationsEnabled: store.setNotificationsEnabled,
    notifyMeetingDetection: store.notifyMeetingDetection,
    setNotifyMeetingDetection: store.setNotifyMeetingDetection,
    notifyCalendarReminders: store.notifyCalendarReminders,
    setNotifyCalendarReminders: store.setNotifyCalendarReminders,
    autoUpdatesEnabled: store.autoUpdatesEnabled,
    setAutoUpdatesEnabled: store.setAutoUpdatesEnabled,
    audioCuesEnabled: store.audioCuesEnabled,
    setAudioCuesEnabled: store.setAudioCuesEnabled,
    pauseMediaOnDictation: store.pauseMediaOnDictation,
    setPauseMediaOnDictation: store.setPauseMediaOnDictation,
    floatingIconAutoHide: store.floatingIconAutoHide,
    setFloatingIconAutoHide: store.setFloatingIconAutoHide,
    startMinimized: store.startMinimized,
    setStartMinimized: store.setStartMinimized,
    panelStartPosition: store.panelStartPosition,
    setPanelStartPosition: store.setPanelStartPosition,
    microphoneSelectionMode: store.microphoneSelectionMode,
    preferBuiltInMic: store.preferBuiltInMic,
    selectedMicDeviceId: store.selectedMicDeviceId,
    selectedMicDeviceLabel: store.selectedMicDeviceLabel,
    micWarmHoldSeconds: store.micWarmHoldSeconds,
    setMicrophoneSelectionMode: store.setMicrophoneSelectionMode,
    setPreferBuiltInMic: store.setPreferBuiltInMic,
    setSelectedMicDevice: store.setSelectedMicDevice,
    setMicWarmHoldSeconds: store.setMicWarmHoldSeconds,
    autoLearnCorrections,
    setAutoLearnCorrections,
    showTranscriptionPreview: store.showTranscriptionPreview,
    setShowTranscriptionPreview: store.setShowTranscriptionPreview,
    autoPasteEnabled: store.autoPasteEnabled,
    setAutoPasteEnabled: store.setAutoPasteEnabled,
    keepTranscriptionInClipboard: store.keepTranscriptionInClipboard,
    setKeepTranscriptionInClipboard: store.setKeepTranscriptionInClipboard,
    noteFilesEnabled: store.noteFilesEnabled,
    setNoteFilesEnabled: store.setNoteFilesEnabled,
    noteFilesPath: store.noteFilesPath,
    setNoteFilesPath: store.setNoteFilesPath,
    dictationSileroEnabled: store.dictationSileroEnabled,
    setDictationSileroEnabled: store.setDictationSileroEnabled,
    noteRecordingSileroEnabled: store.noteRecordingSileroEnabled,
    setNoteRecordingSileroEnabled: store.setNoteRecordingSileroEnabled,
    meetingSileroEnabled: store.meetingSileroEnabled,
    setMeetingSileroEnabled: store.setMeetingSileroEnabled,
    whisperVadThreshold: store.whisperVadThreshold,
    setWhisperVadThreshold: store.setWhisperVadThreshold,
    whisperVadMinSpeechDurationMs: store.whisperVadMinSpeechDurationMs,
    setWhisperVadMinSpeechDurationMs: store.setWhisperVadMinSpeechDurationMs,
    whisperVadMinSilenceDurationMs: store.whisperVadMinSilenceDurationMs,
    setWhisperVadMinSilenceDurationMs: store.setWhisperVadMinSilenceDurationMs,
    whisperVadMaxSpeechDurationS: store.whisperVadMaxSpeechDurationS,
    setWhisperVadMaxSpeechDurationS: store.setWhisperVadMaxSpeechDurationS,
    whisperVadSpeechPadMs: store.whisperVadSpeechPadMs,
    setWhisperVadSpeechPadMs: store.setWhisperVadSpeechPadMs,
    whisperVadSamplesOverlap: store.whisperVadSamplesOverlap,
    setWhisperVadSamplesOverlap: store.setWhisperVadSamplesOverlap,
    cloudBackupEnabled: store.cloudBackupEnabled,
    setCloudBackupEnabled: store.setCloudBackupEnabled,
    insightsSyncEnabled: store.insightsSyncEnabled,
    setInsightsSyncEnabled: store.setInsightsSyncEnabled,
    audioRetentionDays: store.audioRetentionDays,
    setAudioRetentionDays: store.setAudioRetentionDays,
    transcriptRetentionDays: store.transcriptRetentionDays,
    setTranscriptRetentionDays: store.setTranscriptRetentionDays,
    dataRetentionEnabled: store.dataRetentionEnabled,
    setDataRetentionEnabled: store.setDataRetentionEnabled,
    saveDiscardedTranscriptions: store.saveDiscardedTranscriptions,
    setSaveDiscardedTranscriptions: store.setSaveDiscardedTranscriptions,
    updateTranscriptionSettings: store.updateTranscriptionSettings,
    updateCleanupSettings: store.updateCleanupSettings,
    updateApiKeys: store.updateApiKeys,
  };
}

export type SettingsValue = ReturnType<typeof useSettings>;

export function SettingsProvider({ children }: { children: React.ReactNode }) {
  const autoLearnCorrections = useSettingsLifecycle();
  return React.createElement(
    AutoLearnCorrectionsContext.Provider,
    { value: autoLearnCorrections },
    children
  );
}

export function useAutoLearnCorrections(): AutoLearnCorrectionsValue {
  const value = useContext(AutoLearnCorrectionsContext);
  if (!value) throw new Error("useAutoLearnCorrections must be used within SettingsProvider");
  return value;
}
