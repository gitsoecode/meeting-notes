import { contextBridge, ipcRenderer, webUtils } from "electron";
import type {
  GistlistApi,
  AppConfigDTO,
  AppActionEvent,
  AppLogEntry,
  AppLogQuery,
  ActivityProcess,
  AudioMonitorSnapshot,
  InitConfigRequest,
  ProcessRecordingRequest,
  StartRecordingRequest,
  StopRecordingRequest,
  StartRecordingForDraftRequest,
  ContinueRecordingRequest,
  CreateDraftRequest,
  UpdatePrepRequest,
  ReprocessRequest,
  BulkReprocessRequest,
  PromptRow,
  RecordingStatus,
  PipelineProgressEvent,
  JobSummary,
  LaunchChatRequest,
  MeetingIndexProgressDTO,
  InstallerProgressEvent,
  UpdaterStatus,
  UpdaterPreferences,
  UpdaterSimulatorAction,
  ParakeetFluidMigrationStatus,
  RecordingTranscriptChunk,
} from "../shared/ipc.js";

const api: GistlistApi = {
  config: {
    get: () => ipcRenderer.invoke("config:get"),
    save: (config: AppConfigDTO) => ipcRenderer.invoke("config:save", config),
    initProject: (req: InitConfigRequest) => ipcRenderer.invoke("config:init", req),
    setDataPath: (newPath) => ipcRenderer.invoke("config:set-data-path", newPath),
    setObsidianEnabled: (enabled) =>
      ipcRenderer.invoke("config:set-obsidian-enabled", enabled),
    setObsidianVault: (vaultPath) =>
      ipcRenderer.invoke("config:set-obsidian-vault", vaultPath),
    openDataDirectory: () => ipcRenderer.invoke("config:open-data-directory"),
    pickDirectory: (opts) => ipcRenderer.invoke("config:pick-directory", opts),
    pickMediaFile: () => ipcRenderer.invoke("config:pick-media-file"),
  },
  recording: {
    getStatus: () => ipcRenderer.invoke("recording:get-status"),
    start: (req: StartRecordingRequest) => ipcRenderer.invoke("recording:start", req),
    stop: (req?: StopRecordingRequest) => ipcRenderer.invoke("recording:stop", req),
    startForDraft: (req: StartRecordingForDraftRequest) =>
      ipcRenderer.invoke("recording:start-for-draft", req),
    pause: () => ipcRenderer.invoke("recording:pause"),
    resume: () => ipcRenderer.invoke("recording:resume"),
    continueRecording: (req: ContinueRecordingRequest) =>
      ipcRenderer.invoke("recording:continue", req),
    listAudioDevices: () => ipcRenderer.invoke("recording:list-audio-devices"),
    testAudio: () => ipcRenderer.invoke("recording:test-audio"),
    startAudioMonitor: (req?: { micDevice?: string }) =>
      ipcRenderer.invoke("audio-monitor:start", req),
    stopAudioMonitor: () => ipcRenderer.invoke("audio-monitor:stop"),
    switchAudioMonitorMic: (micDevice: string) =>
      ipcRenderer.invoke("audio-monitor:switch-mic", { micDevice }),
  },
  runs: {
    list: () => ipcRenderer.invoke("runs:list"),
    get: (runFolder) => ipcRenderer.invoke("runs:get", runFolder),
    readDocument: (runFolder, fileName) =>
      ipcRenderer.invoke("runs:read-document", runFolder, fileName),
    getMediaSource: async (runFolder, fileName) => {
      const result = await ipcRenderer.invoke("runs:get-media-source", runFolder, fileName);
      if (!result) return null;
      const blob = new Blob([result.buffer], { type: result.mime });
      return URL.createObjectURL(blob);
    },
    downloadMedia: (runFolder, fileName) =>
      ipcRenderer.invoke("runs:download-media", runFolder, fileName),
    deleteMedia: (runFolder, fileName) =>
      ipcRenderer.invoke("runs:delete-media", runFolder, fileName),
    writeNotes: (runFolder, content) =>
      ipcRenderer.invoke("runs:write-notes", runFolder, content),
    startProcessRecording: (req: ProcessRecordingRequest) =>
      ipcRenderer.invoke("runs:start-process-recording", req),
    processRecording: (req: ProcessRecordingRequest) =>
      ipcRenderer.invoke("runs:process-recording", req),
    startReprocess: (req: ReprocessRequest) =>
      ipcRenderer.invoke("runs:start-reprocess", req),
    reprocess: (req: ReprocessRequest) => ipcRenderer.invoke("runs:reprocess", req),
    bulkReprocess: (req: BulkReprocessRequest) =>
      ipcRenderer.invoke("runs:bulk-reprocess", req),
    processMedia: (mediaToken, title) =>
      ipcRenderer.invoke("runs:process-media", mediaToken, title),
    processDroppedMedia: (file, title) => {
      const mediaPath = webUtils.getPathForFile(file as any);
      if (!mediaPath) {
        throw new Error("Could not read the dropped file.");
      }
      return ipcRenderer.invoke("runs:process-dropped-media", mediaPath, title);
    },
    openInObsidian: (runFolder, fileName) =>
      ipcRenderer.invoke("runs:open-in-obsidian", runFolder, fileName),
    openInFinder: (runFolder) => ipcRenderer.invoke("runs:open-in-finder", runFolder),
    deleteRun: (runFolder) => ipcRenderer.invoke("runs:delete", runFolder),
    bulkDelete: (runFolders: string[]) => ipcRenderer.invoke("runs:bulk-delete", runFolders),
    updateMeta: (req) => ipcRenderer.invoke("runs:update-meta", req),
    createDraft: (req: CreateDraftRequest) => ipcRenderer.invoke("runs:create-draft", req),
    writePrep: (runFolder: string, content: string) =>
      ipcRenderer.invoke("runs:write-prep", runFolder, content),
    readPrep: (runFolder: string) => ipcRenderer.invoke("runs:read-prep", runFolder),
    addAttachment: (runFolder: string) =>
      ipcRenderer.invoke("runs:add-attachment", runFolder),
    removeAttachment: (runFolder: string, fileName: string) =>
      ipcRenderer.invoke("runs:remove-attachment", runFolder, fileName),
    listAttachments: (runFolder: string) =>
      ipcRenderer.invoke("runs:list-attachments", runFolder),
    updatePrep: (req: UpdatePrepRequest) => ipcRenderer.invoke("runs:update-prep", req),
    reopenAsDraft: (runFolder: string) => ipcRenderer.invoke("runs:reopen-as-draft", runFolder),
    markComplete: (runFolder: string) => ipcRenderer.invoke("runs:mark-complete", runFolder),
  },
  prompts: {
    list: () => ipcRenderer.invoke("prompts:list"),
    save: (id: string, body: string, patch: Partial<PromptRow>) =>
      ipcRenderer.invoke("prompts:save", id, body, patch),
    create: (id, label, filename, body) =>
      ipcRenderer.invoke("prompts:create", id, label, filename, body),
    delete: (id) => ipcRenderer.invoke("prompts:delete", id),
    enable: (id, enabled) => ipcRenderer.invoke("prompts:enable", id, enabled),
    setAuto: (id, auto) => ipcRenderer.invoke("prompts:set-auto", id, auto),
    resetToDefault: (id) => ipcRenderer.invoke("prompts:reset-to-default", id),
    getDir: () => ipcRenderer.invoke("prompts:get-dir"),
    openInFinder: (promptId?: string) => ipcRenderer.invoke("prompts:open-in-finder", promptId),
  },
  secrets: {
    has: (name) => ipcRenderer.invoke("secrets:has", name),
    set: (name, value) => ipcRenderer.invoke("secrets:set", name, value),
  },
  parakeetFluidEnsureModels: () => ipcRenderer.invoke("parakeet-fluid:ensure-models"),
  transcriptSidecar: {
    read: (runFolder) =>
      ipcRenderer.invoke("transcript-sidecar:read", runFolder),
    renameSpeaker: (runFolder, speakerId, newLabel) =>
      ipcRenderer.invoke(
        "transcript-sidecar:rename-speaker",
        runFolder,
        speakerId,
        newLabel
      ),
    setUserSpeaker: (runFolder, speakerId) =>
      ipcRenderer.invoke(
        "transcript-sidecar:set-user-speaker",
        runFolder,
        speakerId
      ),
    resolveExternalEdit: (runFolder, mode) =>
      ipcRenderer.invoke(
        "transcript-sidecar:resolve-external-edit",
        runFolder,
        mode
      ),
  },
  parakeetFluidGetMigrationStatus: () =>
    ipcRenderer.invoke("parakeet-fluid:get-migration-status"),
  cancelSetupAsr: () => ipcRenderer.send("setup-asr:abort"),
  llm: {
    check: () => ipcRenderer.invoke("llm:check"),
    setup: (opts) => ipcRenderer.invoke("llm:setup", opts),
    listInstalled: () => ipcRenderer.invoke("llm:list-installed"),
    remove: (model) => ipcRenderer.invoke("llm:remove", model),
    runtime: () => ipcRenderer.invoke("llm:runtime"),
  },
  jobs: {
    list: () => ipcRenderer.invoke("jobs:list"),
    cancel: (jobId) => ipcRenderer.invoke("jobs:cancel", jobId),
    tailLog: (jobId, lines) => ipcRenderer.invoke("jobs:tail-log", jobId, lines),
  },
  system: {
    detectHardware: () => ipcRenderer.invoke("system:detect-hardware"),
    openAudioPermissionPane: () =>
      ipcRenderer.invoke("system:open-audio-permission-pane"),
    openMicrophonePermissionPane: () =>
      ipcRenderer.invoke("system:open-microphone-permission-pane"),
    getAppIdentity: () => ipcRenderer.invoke("system:get-app-identity"),
    revealAppBundle: () => ipcRenderer.invoke("system:reveal-app-bundle"),
    requestMicrophonePermission: () =>
      ipcRenderer.invoke("system:request-microphone-permission"),
    getMicrophonePermission: () =>
      ipcRenderer.invoke("system:get-microphone-permission"),
    probeSystemAudioPermission: () =>
      ipcRenderer.invoke("system:probe-system-audio-permission"),
    getAudioPermissions: () =>
      ipcRenderer.invoke("system:get-audio-permissions"),
    capabilities: () => ipcRenderer.invoke("system:capabilities"),
  },
  logs: {
    tailApp: (lines) => ipcRenderer.invoke("logs:tail-app", lines),
    tailRun: (runFolder, lines) =>
      ipcRenderer.invoke("logs:tail-run", runFolder, lines),
    appPath: () => ipcRenderer.invoke("logs:app-path"),
    listAppEntries: (query?: AppLogQuery) =>
      ipcRenderer.invoke("logs:list-app-entries", query),
    listProcesses: () => ipcRenderer.invoke("logs:list-processes"),
    revealApp: () => ipcRenderer.invoke("logs:reveal-app"),
    revealOllama: () => ipcRenderer.invoke("logs:reveal-ollama"),
    reportRendererError: (payload) =>
      ipcRenderer.invoke("logs:renderer-error", payload),
  },
  depsCheck: () => ipcRenderer.invoke("deps:check"),
  deps: {
    install: (target) => ipcRenderer.invoke("deps:install", target),
    checkBrew: () => ipcRenderer.invoke("deps:check-brew"),
    restartAudio: () => ipcRenderer.invoke("deps:restart-audio"),
  },
  obsidian: {
    detectVaults: () => ipcRenderer.invoke("obsidian:detect-vaults"),
  },
  integrations: {
    getMcpStatus: () => ipcRenderer.invoke("integrations:get-mcp-status"),
    installMcpForClaude: () => ipcRenderer.invoke("integrations:install-mcp-claude"),
    uninstallMcpForClaude: () => ipcRenderer.invoke("integrations:uninstall-mcp-claude"),
  },
  support: {
    openFeedbackMail: () => ipcRenderer.invoke("support:open-feedback-mail"),
    revealLogsInFinder: () => ipcRenderer.invoke("support:reveal-logs"),
    openLicensesFile: () => ipcRenderer.invoke("support:open-licenses"),
  },
  updater: {
    getStatus: () => ipcRenderer.invoke("updater:get-status"),
    check: () => ipcRenderer.invoke("updater:check"),
    download: () => ipcRenderer.invoke("updater:download"),
    install: () => ipcRenderer.invoke("updater:install"),
    getPrefs: () => ipcRenderer.invoke("updater:get-prefs"),
    setPrefs: (prefs: UpdaterPreferences) =>
      ipcRenderer.invoke("updater:set-prefs", prefs),
    simulate: (action: UpdaterSimulatorAction, payload?) =>
      ipcRenderer.invoke("updater:simulate", action, payload),
  },
  deepLink: {
    // Signals the main process that the renderer's `appAction`
    // subscription is live. Main buffers gistlist:// URLs received during
    // cold launch and flushes them on this signal so no deep link is
    // dropped to an unattached listener.
    ready: () => ipcRenderer.send("deep-link:ready"),
  },
  chatLauncher: {
    detectApps: () => ipcRenderer.invoke("chatLauncher:detect-apps"),
    launch: (req: LaunchChatRequest) => ipcRenderer.invoke("chatLauncher:launch", req),
  },
  meetingIndex: {
    backfillStart: (arg?: { scope?: "missing-chunks" | "missing-embeddings" }) =>
      ipcRenderer.invoke("meeting-index:backfill-start", arg ?? {}),
    backfillStatus: () => ipcRenderer.invoke("meeting-index:backfill-status"),
    backfillCountPending: () => ipcRenderer.invoke("meeting-index:backfill-count-pending"),
    health: () => ipcRenderer.invoke("meeting-index:health"),
    embedModelStatus: (opts) =>
      ipcRenderer.invoke("meeting-index:embed-model-status", opts),
    installEmbedModel: (opts) =>
      ipcRenderer.invoke("meeting-index:install-embed-model", opts),
  },
  on: {
    recordingStatus: (cb: (s: RecordingStatus) => void) => {
      const handler = (_e: unknown, status: RecordingStatus) => cb(status);
      ipcRenderer.on("recording:status", handler);
      return () => ipcRenderer.removeListener("recording:status", handler);
    },
    pipelineProgress: (cb: (e: PipelineProgressEvent) => void) => {
      const handler = (_e: unknown, ev: PipelineProgressEvent) => cb(ev);
      ipcRenderer.on("pipeline:progress", handler);
      return () => ipcRenderer.removeListener("pipeline:progress", handler);
    },
    setupAsrLog: (cb: (line: string) => void) => {
      const handler = (_e: unknown, line: string) => cb(line);
      ipcRenderer.on("setup-asr:log", handler);
      return () => ipcRenderer.removeListener("setup-asr:log", handler);
    },
    parakeetFluidMigrationStatus: (
      cb: (status: ParakeetFluidMigrationStatus) => void
    ) => {
      const handler = (_e: unknown, status: ParakeetFluidMigrationStatus) =>
        cb(status);
      ipcRenderer.on("parakeet-fluid:migration-status", handler);
      return () =>
        ipcRenderer.removeListener("parakeet-fluid:migration-status", handler);
    },
    recordingTranscriptChunk: (
      cb: (event: RecordingTranscriptChunk) => void
    ) => {
      const handler = (_e: unknown, event: RecordingTranscriptChunk) =>
        cb(event);
      ipcRenderer.on("recording:transcript-chunk", handler);
      return () =>
        ipcRenderer.removeListener("recording:transcript-chunk", handler);
    },
    setupLlmLog: (cb: (line: string) => void) => {
      const handler = (_e: unknown, line: string) => cb(line);
      ipcRenderer.on("setup-llm:log", handler);
      return () => ipcRenderer.removeListener("setup-llm:log", handler);
    },
    setupLlmProgress: (cb: (progress: { pct: number; completed: number; total: number }) => void) => {
      const handler = (_e: unknown, progress: { pct: number; completed: number; total: number }) => cb(progress);
      ipcRenderer.on("setup-llm:progress", handler);
      return () => ipcRenderer.removeListener("setup-llm:progress", handler);
    },
    depsInstallLog: (cb: (line: string) => void) => {
      const handler = (_e: unknown, line: string) => cb(line);
      ipcRenderer.on("deps-install:log", handler);
      return () => ipcRenderer.removeListener("deps-install:log", handler);
    },
    appAction: (cb: (event: AppActionEvent) => void) => {
      const handler = (_e: unknown, event: AppActionEvent) => cb(event);
      ipcRenderer.on("app:action", handler);
      return () => {
        ipcRenderer.removeListener("app:action", handler);
      };
    },
    jobUpdate: (cb: (job: JobSummary) => void) => {
      const handler = (_e: unknown, job: JobSummary) => cb(job);
      ipcRenderer.on("jobs:update", handler);
      return () => ipcRenderer.removeListener("jobs:update", handler);
    },
    logEntry: (cb: (entry: AppLogEntry) => void) => {
      const handler = (_e: unknown, entry: AppLogEntry) => cb(entry);
      ipcRenderer.on("logs:entry", handler);
      return () => ipcRenderer.removeListener("logs:entry", handler);
    },
    processUpdate: (cb: (process: ActivityProcess) => void) => {
      const handler = (_e: unknown, process: ActivityProcess) => cb(process);
      ipcRenderer.on("logs:process-update", handler);
      return () => ipcRenderer.removeListener("logs:process-update", handler);
    },
    audioMonitorLevels: (cb: (snapshot: AudioMonitorSnapshot) => void) => {
      const handler = (_e: unknown, snapshot: AudioMonitorSnapshot) => cb(snapshot);
      ipcRenderer.on("audio-monitor:levels", handler);
      return () => ipcRenderer.removeListener("audio-monitor:levels", handler);
    },
    meetingIndexBackfillProgress: (cb: (progress: MeetingIndexProgressDTO) => void) => {
      const handler = (_e: unknown, progress: MeetingIndexProgressDTO) => cb(progress);
      ipcRenderer.on("meeting-index:backfill-progress", handler);
      return () => ipcRenderer.removeListener("meeting-index:backfill-progress", handler);
    },
    installerProgress: (cb: (event: InstallerProgressEvent) => void) => {
      const handler = (_e: unknown, event: InstallerProgressEvent) => cb(event);
      ipcRenderer.on("installer-progress", handler);
      return () => ipcRenderer.removeListener("installer-progress", handler);
    },
    updaterStatus: (cb: (status: UpdaterStatus) => void) => {
      const handler = (_e: unknown, status: UpdaterStatus) => cb(status);
      ipcRenderer.on("updater:status", handler);
      return () => ipcRenderer.removeListener("updater:status", handler);
    },
  },
};

contextBridge.exposeInMainWorld("api", api);
