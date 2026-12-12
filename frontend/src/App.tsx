import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { generateCode } from "./generateCode";
import {
  AppState,
  AppTheme,
  DesignSourceAsset,
  EditorTheme,
  MultiScreenshotMode,
  Settings,
} from "./types";
import { NEW_DESIGN_SYSTEM_CONTENT } from "./lib/design-systems";
import ProviderStatusCallout from "./components/messages/ProviderStatusCallout";
import { usePersistedState } from "./hooks/usePersistedState";
import { useMediaQuery, XL_MEDIA_QUERY } from "./hooks/useMediaQuery";
import { useViewportWidth } from "./hooks/useViewportWidth";
import PaneResizer from "./components/workspace/PaneResizer";
import {
  CHAT_PANE_WIDTH,
  CHAT_PANE_WIDTH_STORAGE_KEY,
  clampChatPaneWidth,
  getChatPaneBounds,
  PANE_RESIZER_HIT_WIDTH,
  resolvePaneWidth,
  WORKSPACE_RAIL_WIDTH,
} from "./lib/pane-sizing";
import { USER_CLOSE_WEB_SOCKET_CODE } from "./constants";
import toast from "react-hot-toast";
import { nanoid } from "nanoid";
import { Stack } from "./lib/stacks";
import { CodeGenerationModel } from "./lib/models";
import { withMigratedModelSelection } from "./lib/model-selection";
import { DEFAULT_COPILOT_SDK_BYOK_SETTINGS } from "./lib/copilot-sdk-byok";
import { DEFAULT_WEB_SEARCH_SETTINGS } from "./lib/web-search";
import {
  DEFAULT_FREE_IMAGE_SEARCH_SETTINGS,
  toFreeImageSearchWirePayload,
  normalizeFreeImageSearchSettings,
} from "./lib/free-image-search";
import {
  DEFAULT_ICON_SEARCH_SETTINGS,
  normalizeIconSearchSettings,
  toIconSearchWirePayload,
} from "./lib/icon-search";
import {
  DEFAULT_IMAGE_GENERATION_SETTINGS,
  normalizeImageGenerationSettings,
  toImageGenerationWirePayload,
} from "./lib/image-providers";
import {
  buildGenerationIntegrationPayload,
  buildModelSelections,
  needsIntegrationNormalization,
  withIntegrationDefaults,
} from "./lib/integrations";
import { buildGenerationContext } from "./lib/project-context-summary";
import useBrowserTabIndicator from "./hooks/useBrowserTabIndicator";
import { LuChevronLeft, LuHistory, LuPanelLeftClose } from "react-icons/lu";
import {
  buildAssistantHistoryMessage,
  buildUpdateGenerationRequest,
  buildUserHistoryMessage,
  cloneVariantHistory,
  GenerationRequest,
  registerAssetIds,
} from "./lib/prompt-history";
// import TipLink from "./components/messages/TipLink";
import { useAppStore } from "./store/app-store";
import { useProjectStore } from "./store/project-store";
import { useDesignSystems } from "./hooks/useDesignSystems";
import { useProjectHistoryPersistence } from "./hooks/useProjectHistoryPersistence";
import { buildSelectedElementInstruction } from "./components/select-and-edit/utils";
import { useEscapeToExitSelectMode } from "./components/select-and-edit/useEscapeToExitSelectMode";
import Sidebar from "./components/sidebar/Sidebar";
import IconStrip from "./components/sidebar/IconStrip";
import HistoryDisplay from "./components/history/HistoryDisplay";
import FullHistoryDialog from "./components/history/FullHistoryDialog";
import PreviewPane, {
  type PreviewTab,
} from "./components/preview/PreviewPane";
import {
  normalizePreviewTab,
  PREVIEW_TAB_STORAGE_KEY,
} from "./components/preview/preview-preferences";
import StartPane from "./components/start-pane/StartPane";
import SettingsTab from "./components/settings/SettingsTab";
import DesignSystemsModal from "./components/settings/DesignSystemsModal";
import HelpCenterDialog, {
  type HelpTabId,
} from "./components/help/HelpCenterDialog";
import type { InputTab } from "./components/unified-input/UnifiedInputPane";
import {
  Commit,
  CommitGenerationContext,
} from "./components/commits/types";
import { createCommit } from "./components/commits/utils";
import {
  getCompletedVariantIndex,
  getSelectedVariantState,
  getVariantUpdateUnavailableMessage,
} from "./components/commits/selectors";
import {
  createProjectStateFromImport,
  type EditableProjectImportSelection,
} from "./lib/project-import";
import {
  normalizeDesignProject,
  type DesignProjectImport,
} from "./lib/design-project-import";
import type { ReviewBinding } from "./lib/review";
import {
  DEFAULT_PROJECT_ENTRY_POINT,
  getProjectGenerationContent,
  normalizeProjectState,
  setActiveProjectFile,
  updateProjectFileContent,
} from "./lib/project-files";
import {
  deriveProjectTitle,
  isGenericProjectTitle,
} from "./lib/project-history";
import {
  buildRetryGenerationPlan,
  shouldRetainGenerationAttempt,
} from "./lib/retry-generation";
import {
  getAppShortcutCommand,
  isEditableShortcutTarget,
  type AppCommand,
} from "./lib/app-shortcuts";
import { useDesktopMenu } from "./hooks/useDesktopMenu";
import { toGenerationSettings } from "./lib/generation-settings";

interface GenerationCommitOptions {
  generationBaseHash?: string | null;
  generationBaseVariantIndex?: number | null;
  commitParentHash?: string | null;
  retryOfHash?: string | null;
  generationContext?: CommitGenerationContext;
  initialVariantModels?: Array<string | undefined>;
  selectedVariantIndex?: number;
}

function App() {
  const {
    // Inputs
    inputMode,
    setInputMode,
    setReferenceImages,
    setInitialPrompt,
    setMultiScreenshotMode,
    upsertPromptAssets,
    projectStack,

    head,
    commits,
    addCommit,
    removeCommit,
    setHead,
    appendCommitCode,
    setCommitCode,
    updateSelectedVariantIndex,
    updateVariantStatus,
    finalizeGeneratingVariants,
    resizeVariants,
    setVariantModels,
    appendVariantHistoryMessage,
    startAgentEvent,
    appendAgentEventContent,
    finishAgentEvent,

    // Outputs
    appendExecutionConsole,
    resetExecutionConsoles,
  } = useProjectStore();

  const {
    setUpdateInstruction,
    updateImages,
    setUpdateImages,
    appState,
    setAppState,
    selectedElement,
    setSelectedElement,
  } = useAppStore();

  // Settings
  const [settings, setSettings] = usePersistedState<Settings>(
    {
      openAiApiKey: null,
      openAiBaseURL: null,
      replicateApiKey: null,
      anthropicApiKey: null,
      geminiApiKey: null,
      screenshotOneApiKey: null,
      figmaAccessToken: null,
      stitchApiKey: null,
      githubRepositoryToken: null,
      copilotGithubToken: null,
      copilotUseLoggedInUser: true,
      copilotModels: [],
      selectedModels: [],
      isImageGenerationEnabled: true,
      copilotWebSearchEnabled: false,
      agentBuiltinToolsEnabled: false,
      agentBuiltinWebFetchEnabled: false,
      editorTheme: EditorTheme.COBALT,
      generatedCodeConfig: Stack.HTML_TAILWIND,
      codeGenerationModel: CodeGenerationModel.GEMINI_3_FLASH_PREVIEW_MINIMAL,
      selectedDesignSystemId: null,
      projectContext: null,
      copilotSdkByok: DEFAULT_COPILOT_SDK_BYOK_SETTINGS,
      mcpServers: [],
      webSearch: DEFAULT_WEB_SEARCH_SETTINGS,
      imageGeneration: DEFAULT_IMAGE_GENERATION_SETTINGS,
      freeImageSearch: DEFAULT_FREE_IMAGE_SEARCH_SETTINGS,
      iconSearch: DEFAULT_ICON_SEARCH_SETTINGS,
    },
    "setting"
  );
  // Settings saved before the picker covered every provider keep their model
  // choice under an older field; move it across once, on load.
  useEffect(() => {
    setSettings((current) => withMigratedModelSelection(current));
  }, [setSettings]);

  // The BYOK profile, the MCP list and the web-search block are nested
  // objects, which `usePersistedState` only fills in at the top level.
  // Normalising them on load keeps a blob saved by an older build (or
  // hand-edited) on the current shape. Nothing else is read or rewritten:
  // absent means "off", "no servers" and "no web search".
  useEffect(() => {
    setSettings((current) =>
      needsIntegrationNormalization(current)
        ? withIntegrationDefaults(current)
        : current
    );
  }, [setSettings]);

  const [appTheme, setAppTheme] = usePersistedState<AppTheme>(
    AppTheme.SYSTEM,
    "app-theme"
  );

  const wsRef = useRef<WebSocket>(null);
  const lastThinkingEventIdRef = useRef<Record<number, string>>({});
  const lastAssistantEventIdRef = useRef<Record<number, string>>({});
  const lastToolEventIdRef = useRef<Record<number, string>>({});
  const cancelCodeGeneration = useCallback(() => {
    wsRef.current?.close?.(USER_CLOSE_WEB_SOCKET_CODE);
  }, []);

  const [isHistoryOpen, setIsHistoryOpen] = useState(false);
  const [isFullHistoryOpen, setIsFullHistoryOpen] = useState(false);
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [mobilePane, setMobilePane] = useState<"preview" | "chat">("preview");
  // Deliberately not persisted: opening a project always lands on "preview"
  // (see `onProjectOpened` below), so a stored "chat" would be overwritten on
  // every restore and would hide the restored project behind the conversation.
  // Desktop-only: the conversation is a fixed column next to the 64px rail, so
  // collapsing it is what gives a single-file project the full width back.
  // Mobile keeps the Preview/Chat switcher and ignores this flag entirely.
  const [isConversationCollapsed, setIsConversationCollapsed] =
    usePersistedState<boolean>(false, "workspace-conversation-collapsed");
  // The width is stored on its own, never inside the project, so dragging the
  // divider cannot touch commits, variants, or history, and re-opening a
  // collapsed panel brings back the last width the user chose.
  const [storedChatPaneWidth, setStoredChatPaneWidth] =
    usePersistedState<number>(
      CHAT_PANE_WIDTH.default,
      CHAT_PANE_WIDTH_STORAGE_KEY
    );
  const isDesktopLayout = useMediaQuery(XL_MEDIA_QUERY);
  const viewportWidth = useViewportWidth();
  const chatPaneBounds = useMemo(
    () => getChatPaneBounds(viewportWidth),
    [viewportWidth]
  );
  // A window too narrow for the stored width shows a clamped one without
  // overwriting the preference, so the chosen width returns when it fits again.
  const chatPaneWidth = clampChatPaneWidth(
    resolvePaneWidth(storedChatPaneWidth, CHAT_PANE_WIDTH.default),
    viewportWidth
  );
  const isConversationCollapsedOnDesktop =
    isDesktopLayout && isConversationCollapsed;
  const [activeInputTab, setActiveInputTab] = useState<InputTab>("upload");
  // The workspace view survives a restart, validated on read so an unknown tab
  // from another build lands on Desktop instead of rendering nothing.
  const [storedPreviewTab, setActivePreviewTab] = usePersistedState<PreviewTab>(
    "desktop",
    PREVIEW_TAB_STORAGE_KEY
  );
  const activePreviewTab = normalizePreviewTab(storedPreviewTab);
  const [isExportRequested, setIsExportRequested] = useState(false);
  const [isHelpOpen, setIsHelpOpen] = useState(false);
  const [helpTab, setHelpTab] = useState<HelpTabId>("get-started");
  /** Help is one dialog; the caller chooses which tab it lands on. */
  const openHelp = useCallback((tab: HelpTabId = "get-started") => {
    setHelpTab(tab);
    setIsHelpOpen(true);
  }, []);
  const handleExportRequestHandled = useCallback(
    () => setIsExportRequested(false),
    []
  );
  const [isDesignSystemsModalOpen, setIsDesignSystemsModalOpen] =
    useState(false);
  const [designSystemsModalInitialId, setDesignSystemsModalInitialId] =
    useState<string | null>(null);
  const {
    designSystems,
    isLoading: areDesignSystemsLoading,
    createDesignSystem,
    updateDesignSystem,
    deleteDesignSystem,
  } = useDesignSystems();

  const projectHistory = useProjectHistoryPersistence({
    setSettings,
    cancelCodeGeneration,
    onProjectOpened: () => {
      setIsHistoryOpen(false);
      setIsSettingsOpen(false);
      setMobilePane("preview");
    },
  });

  const setSelectedDesignSystemId = useCallback(
    (id: string | null) => {
      setSettings((prev) => ({ ...prev, selectedDesignSystemId: id }));
    },
    [setSettings]
  );

  const openDesignSystemsManager = useCallback((focusedId?: string | null) => {
    setDesignSystemsModalInitialId(focusedId ?? null);
    setIsDesignSystemsModalOpen(true);
  }, []);

  const handleAddNewDesignSystem = useCallback(async () => {
    try {
      const isFirst = designSystems.length === 0;
      const created = await createDesignSystem({
        name: `Design system ${designSystems.length + 1}`,
        content: NEW_DESIGN_SYSTEM_CONTENT,
      });
      if (isFirst) {
        setSelectedDesignSystemId(created.id);
      }
      openDesignSystemsManager(created.id);
    } catch (error) {
      console.error("Failed to create design system", error);
      toast.error("Could not create design system.");
    }
  }, [
    createDesignSystem,
    designSystems.length,
    openDesignSystemsManager,
    setSelectedDesignSystemId,
  ]);
  // Indicate coding state using the browser tab's favicon and title
  useBrowserTabIndicator(appState === AppState.CODING);

  useEscapeToExitSelectMode();

  // When the user already has the settings in local storage, newly added keys
  // do not get added to the settings so if it's falsy, we populate it with the default
  // value
  useEffect(() => {
    if (!settings.generatedCodeConfig) {
      setSettings((prev) => ({
        ...prev,
        generatedCodeConfig: Stack.HTML_TAILWIND,
      }));
    }
  }, [settings.generatedCodeConfig, setSettings]);

  useEffect(() => {
    if (!("selectedDesignSystemId" in settings)) {
      setSettings((prev) => ({
        ...prev,
        selectedDesignSystemId: null,
      }));
    }
  }, [settings, setSettings]);


  useEffect(() => {
    if (
      settings.selectedDesignSystemId &&
      !areDesignSystemsLoading &&
      !designSystems.some(
        (designSystem) => designSystem.id === settings.selectedDesignSystemId
      )
    ) {
      setSettings((prev) => ({
        ...prev,
        selectedDesignSystemId: null,
      }));
    }
  }, [
    areDesignSystemsLoading,
    designSystems,
    settings.selectedDesignSystemId,
    setSettings,
  ]);

  useEffect(() => {
    const mediaQuery = window.matchMedia("(prefers-color-scheme: dark)");
    const applyTheme = () => {
      const isDark =
        appTheme === AppTheme.DARK ||
        (appTheme === AppTheme.SYSTEM && mediaQuery.matches);
      document.documentElement.classList.toggle("dark", isDark);
      document.body.classList.toggle("dark", isDark);
    };

    applyTheme();

    if (appTheme !== AppTheme.SYSTEM) {
      return;
    }

    const onChange = () => applyTheme();
    mediaQuery.addEventListener("change", onChange);

    return () => {
      mediaQuery.removeEventListener("change", onChange);
    };
  }, [appTheme]);

  const getAssetsById = () => useProjectStore.getState().assetsById;

  // Functions
  const reset = () => {
    projectHistory.clearForNewProject();
  };

  const regenerate = () => {
    if (head === null) {
      toast.error(
        "No current version set. Please contact support via chat or Github."
      );
      throw new Error("Regenerate called with no head");
    }

    const currentCommit = commits[head];
    if (!currentCommit) {
      toast.error("The selected version could not be found.");
      return;
    }

    const selectedDesignSystem = designSystems.find(
      (designSystem) => designSystem.id === settings.selectedDesignSystemId
    );

    try {
      const retryPlan = buildRetryGenerationPlan({
        sourceCommit: currentCommit,
        commits: useProjectStore.getState().commits,
        fallbackInputMode: inputMode,
        fallbackStack: projectStack,
        fallbackDesignSystem: buildGenerationContext(
          selectedDesignSystem?.content,
          settings.projectContext
        ),
        registerAssets: (type, dataUrls) =>
          registerAssetIds(
            type,
            dataUrls,
            getAssetsById,
            upsertPromptAssets,
            nanoid
          ),
        getAssetsById,
      });
      doGenerateCode(retryPlan.request, {
        generationBaseHash: retryPlan.generationBaseHash,
        generationBaseVariantIndex: retryPlan.generationBaseVariantIndex,
        commitParentHash: retryPlan.commitParentHash,
        retryOfHash: retryPlan.retryOfHash,
        generationContext: retryPlan.generationContext,
        initialVariantModels: retryPlan.initialVariantModels,
        selectedVariantIndex: retryPlan.selectedVariantIndex,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "This version could not be retried.";
      toast.error(message);
    }
  };

  // Used for user-initiated cancellation and failed edit rollbacks
  const cancelCodeGenerationAndReset = (commit: Commit) => {
    // When the current commit is the first version, reset the entire app state
    if (commit.type === "ai_create") {
      reset();
    } else {
      // Otherwise, remove current commit from commits
      removeCommit(commit.hash);

      // Revert to parent commit
      const parentCommitHash = commit.parentHash;
      if (parentCommitHash) {
        setHead(parentCommitHash);
      } else {
        throw new Error("Parent commit not found");
      }

      setAppState(AppState.CODE_READY);
    }
  };

  function doGenerateCode(
    params: GenerationRequest,
    options: GenerationCommitOptions = {}
  ) {
    // Reset the execution console
    resetExecutionConsoles();

    // Set the app state to coding during generation
    setAppState(AppState.CODING);

    const { variantHistory, ...requestParams } = params;

    const generationBaseHash =
      options.generationBaseHash !== undefined
        ? options.generationBaseHash
        : head;
    const generationParent = generationBaseHash
      ? useProjectStore.getState().commits[generationBaseHash]
      : undefined;
    const generationBaseVariantIndex = generationParent
      ? options.generationBaseVariantIndex ?? generationParent.selectedVariantIndex
      : null;
    const parentVariant =
      generationParent && generationBaseVariantIndex !== null
        ? generationParent.variants[generationBaseVariantIndex]
        : undefined;
    const selectedDesignSystem = designSystems.find(
      (designSystem) => designSystem.id === settings.selectedDesignSystemId
    );
    const defaultDesignContext = buildGenerationContext(
      selectedDesignSystem?.content,
      settings.projectContext
    );
    const generationContext: CommitGenerationContext = options.generationContext
      ? {
          ...options.generationContext,
          selectedModels: [...options.generationContext.selectedModels],
        }
      : {
          inputMode: requestParams.inputMode,
          stack: settings.generatedCodeConfig,
          selectedModels: [...(settings.selectedModels ?? [])],
          ...(requestParams.isAssetExtractionEnabled === undefined
            ? {}
            : {
                isAssetExtractionEnabled:
                  requestParams.isAssetExtractionEnabled,
              }),
          designSystem: defaultDesignContext ?? null,
          baseCommitHash:
            requestParams.generationType === "update"
              ? generationBaseHash
              : null,
          baseVariantIndex:
            requestParams.generationType === "update"
              ? generationBaseVariantIndex
              : null,
        };

    // Each pick carries its own run identity and runtime. A native id runs on
    // its native provider and a `sdk-byok/<provider>/<model>` id runs on the
    // SDK, so the same base model can appear twice in one run as two variants
    // and a native pick is never re-routed. `modelSelections` is authoritative;
    // `selectedModels` goes along for an older backend. A retry replays the
    // identities it recorded, with the *current* integration settings, and
    // neither block is ever written into the commit.
    const integrations = buildGenerationIntegrationPayload(
      {
        copilotSdkByok:
          settings.copilotSdkByok ?? DEFAULT_COPILOT_SDK_BYOK_SETTINGS,
        mcpServers: settings.mcpServers ?? [],
        webSearch: settings.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS,
      },
      generationContext.selectedModels
    );

    const generationSettings = toGenerationSettings(settings);
    const updatedParams = {
      ...generationSettings,
      ...requestParams,
      inputMode: generationContext.inputMode,
      generatedCodeConfig: generationContext.stack,
      modelSelections: integrations.modelSelections,
      copilotModels: [...integrations.selectedModels],
      selectedModels: [...integrations.selectedModels],
      ...(requestParams.retryModels
        ? {
            retryModelSelections: buildModelSelections(
              requestParams.retryModels
            ),
          }
        : {}),
      copilotSdkByok: integrations.copilotSdkByok,
      mcpServers: integrations.mcpServers,
      webSearch: integrations.webSearch,
      // Rebuilt rather than spread: this is the one place that decides which
      // image credential travels, so only the chosen provider's is sent.
      imageGeneration: toImageGenerationWirePayload(
        normalizeImageGenerationSettings(settings.imageGeneration)
      ),
      // No credential in this one, so there is nothing to strip from it.
      freeImageSearch: toFreeImageSearchWirePayload(
        normalizeFreeImageSearchSettings(settings.freeImageSearch)
      ),
      iconSearch: toIconSearchWirePayload(
        normalizeIconSearchSettings(settings.iconSearch)
      ),
      ...(generationContext.isAssetExtractionEnabled === undefined
        ? {}
        : {
            isAssetExtractionEnabled:
              generationContext.isAssetExtractionEnabled,
          }),
      designSystem: generationContext.designSystem ?? undefined,
    };

    // Seed the same option count/models on retries until the backend confirms
    // its selection, avoiding a transient reshuffle of the source options.
    const initialVariantModels = options.initialVariantModels ?? [];
    const initialVariantCount =
      initialVariantModels.length > 0
        ? initialVariantModels.length
        : requestParams.generationType === "create"
          ? 4
          : 2;
    const generationTargetPath =
      requestParams.fileState?.path ?? DEFAULT_PROJECT_ENTRY_POINT;

    const createGenerationVariant = (index: number) => {
      const history = cloneVariantHistory(variantHistory);
      if (requestParams.generationType !== "update" || !parentVariant) {
        return {
          code: "",
          generationTargetPath,
          history,
          stack: generationContext.stack,
          ...(initialVariantModels[index]
            ? { model: initialVariantModels[index] }
            : {}),
        };
      }

      const parentProject = normalizeProjectState(parentVariant);
      const clearedProject = updateProjectFileContent(
        parentProject,
        generationTargetPath,
        "",
        { force: true }
      );
      const activeProject = setActiveProjectFile(
        clearedProject,
        generationTargetPath
      );
      return {
        code: activeProject.code,
        files: activeProject.files,
        entryPoint: activeProject.entryPoint,
        activeFilePath: activeProject.activeFilePath,
        generationTargetPath,
        history,
        stack: parentVariant.stack ?? generationContext.stack,
        ...(initialVariantModels[index]
          ? { model: initialVariantModels[index] }
          : {}),
      };
    };

    const baseCommitObject = {
      variants: Array(initialVariantCount)
        .fill(null)
        .map((_, index) => createGenerationVariant(index)),
    };

    const commitParentHash =
      options.commitParentHash !== undefined
        ? options.commitParentHash
        : requestParams.generationType === "create"
          ? null
          : generationBaseHash;
    const commitInputObject = {
      ...baseCommitObject,
      parentHash: commitParentHash,
      retryOfHash: options.retryOfHash ?? null,
      generationContext,
      selectedVariantIndex: Math.min(
        options.selectedVariantIndex ?? 0,
        Math.max(0, initialVariantCount - 1)
      ),
      inputs: {
        ...requestParams.prompt,
        images: [...requestParams.prompt.images],
        videos: [...(requestParams.prompt.videos ?? [])],
      },
    };

    const commit = createCommit(
      requestParams.generationType === "create"
        ? { ...commitInputObject, type: "ai_create" as const }
        : { ...commitInputObject, type: "ai_edit" as const }
    );
    addCommit(commit);
    void projectHistory.persistMilestone("generation-start");

    lastThinkingEventIdRef.current = {};
    lastAssistantEventIdRef.current = {};
    lastToolEventIdRef.current = {};

    const finishThinkingEvent = (variantIndex: number, status: "complete" | "error") => {
      const eventId = lastThinkingEventIdRef.current[variantIndex];
      if (!eventId) return;
      finishAgentEvent(commit.hash, variantIndex, eventId, {
        status,
        endedAt: Date.now(),
      });
      delete lastThinkingEventIdRef.current[variantIndex];
    };

    const finishAssistantEvent = (variantIndex: number, status: "complete" | "error") => {
      const eventId = lastAssistantEventIdRef.current[variantIndex];
      if (!eventId) return;
      finishAgentEvent(commit.hash, variantIndex, eventId, {
        status,
        endedAt: Date.now(),
      });
      delete lastAssistantEventIdRef.current[variantIndex];
    };

    const finishToolEvent = (variantIndex: number, status: "complete" | "error") => {
      const eventId = lastToolEventIdRef.current[variantIndex];
      if (!eventId) return;
      finishAgentEvent(commit.hash, variantIndex, eventId, {
        status,
        endedAt: Date.now(),
      });
      delete lastToolEventIdRef.current[variantIndex];
    };

    const finishInFlightEvents = (status: "complete" | "error") => {
      Object.keys(lastThinkingEventIdRef.current).forEach((key) => {
        finishThinkingEvent(Number(key), status);
      });
      Object.keys(lastAssistantEventIdRef.current).forEach((key) => {
        finishAssistantEvent(Number(key), status);
      });
      Object.keys(lastToolEventIdRef.current).forEach((key) => {
        finishToolEvent(Number(key), status);
      });
    };

    generateCode(wsRef, updatedParams, {
      onChange: (token, variantIndex) => {
        appendCommitCode(commit.hash, variantIndex, token);
      },
      onSetCode: (code, variantIndex) => {
        setCommitCode(commit.hash, variantIndex, code);
      },
      onStatusUpdate: (line, variantIndex) =>
        appendExecutionConsole(variantIndex, line),
      onVariantComplete: (variantIndex) => {
        console.log(`Variant ${variantIndex} complete event received`);
        updateVariantStatus(commit.hash, variantIndex, "complete");
        const completedVariant =
          useProjectStore.getState().commits[commit.hash]?.variants[variantIndex];
        const currentCode = completedVariant
          ? getProjectGenerationContent(completedVariant)
          : "";
        const currentProject = useProjectStore.getState();
        if (
          currentCode.trim() &&
          isGenericProjectTitle(currentProject.projectTitle)
        ) {
          const improvedTitle = deriveProjectTitle({
            inputMode: currentProject.inputMode,
            referenceCount: currentProject.referenceImages.length,
            sourceCode: currentCode,
            stack: currentProject.projectStack,
          });
          if (improvedTitle !== currentProject.projectTitle) {
            currentProject.setProjectTitle(improvedTitle);
          }
        }
        if (currentCode.trim().length > 0) {
          appendVariantHistoryMessage(
            commit.hash,
            variantIndex,
            buildAssistantHistoryMessage(currentCode)
          );
        }
        finishThinkingEvent(variantIndex, "complete");
        finishAssistantEvent(variantIndex, "complete");
        finishToolEvent(variantIndex, "complete");
        if (commit.type === "ai_edit") {
          const {
            updateInstruction: currentInstruction,
            updateImages: currentImages,
          } = useAppStore.getState();
          const instructionUnchanged =
            currentInstruction === commit.inputs.text;
          const imagesUnchanged =
            currentImages.length === commit.inputs.images.length &&
            currentImages.every(
              (image, index) => image === commit.inputs.images[index]
            );

          // This conditional clear handles three UX scenarios:
          // 1) All variants fail: no completion event, so keep prompt/images for retry.
          // 2) A variant completes and user has typed/changed images: do not clear.
          // 3) A variant completes and user has not changed draft: clear for next edit.
          if (instructionUnchanged && imagesUnchanged) {
            setUpdateInstruction("");
            setUpdateImages([]);
          }
        }
        void projectHistory.persistMilestone("status");
      },
      onVariantError: (variantIndex, error) => {
        console.error(`Error in variant ${variantIndex}:`, error);
        updateVariantStatus(commit.hash, variantIndex, "error", error);
        finishThinkingEvent(variantIndex, "error");
        finishAssistantEvent(variantIndex, "error");
        finishToolEvent(variantIndex, "error");
        void projectHistory.persistMilestone("status");
      },
      onVariantCount: (count) => {
        console.log(`Backend is using ${count} variants`);
        resizeVariants(commit.hash, count);
      },
      onVariantModels: (models) => {
        setVariantModels(commit.hash, models);
      },
      onThinking: (content, variantIndex, eventId) => {
        if (!eventId) return;
        lastThinkingEventIdRef.current[variantIndex] = eventId;
        startAgentEvent(commit.hash, variantIndex, {
          id: eventId,
          type: "thinking",
          status: "running",
          startedAt: Date.now(),
        });
        appendAgentEventContent(commit.hash, variantIndex, eventId, content);
      },
      onAssistant: (content, variantIndex, eventId) => {
        if (!eventId) return;
        lastAssistantEventIdRef.current[variantIndex] = eventId;
        startAgentEvent(commit.hash, variantIndex, {
          id: eventId,
          type: "assistant",
          status: "running",
          startedAt: Date.now(),
        });
        appendAgentEventContent(commit.hash, variantIndex, eventId, content);
      },
      onToolStart: (data, variantIndex, eventId) => {
        if (!eventId) return;
        const lastThinking = lastThinkingEventIdRef.current[variantIndex];
        if (lastThinking && lastThinking !== eventId) {
          finishThinkingEvent(variantIndex, "complete");
        }
        const lastAssistant = lastAssistantEventIdRef.current[variantIndex];
        if (lastAssistant && lastAssistant !== eventId) {
          finishAssistantEvent(variantIndex, "complete");
        }
        startAgentEvent(commit.hash, variantIndex, {
          id: eventId,
          type: "tool",
          status: "running",
          toolName: data?.name,
          input: data?.input,
          startedAt: Date.now(),
        });
        lastToolEventIdRef.current[variantIndex] = eventId;
      },
      onToolResult: (data, variantIndex, eventId) => {
        if (!eventId) return;
        finishAgentEvent(commit.hash, variantIndex, eventId, {
          status: data?.ok === false ? "error" : "complete",
          output: data?.output,
          endedAt: Date.now(),
        });
        if (lastToolEventIdRef.current[variantIndex] === eventId) {
          delete lastToolEventIdRef.current[variantIndex];
        }
      },
      onCancel: (reason, errorMessage) => {
        // The project may have been reset while this generation was still in
        // flight — a stale cancellation must not mutate app state.
        if (!useProjectStore.getState().commits[commit.hash]) return;

        // Close any running agent events when the socket ends without per-event
        // terminal messages, otherwise they remain stuck in "running" state.
        finishInFlightEvents(
          reason === "user_cancelled" ? "complete" : "error"
        );

        if (shouldRetainGenerationAttempt(commit, reason)) {
          finalizeGeneratingVariants(
            commit.hash,
            reason === "user_cancelled" ? "cancelled" : "error",
            reason === "user_cancelled"
              ? undefined
              : errorMessage || "Generation failed. Please retry."
          );
          const retainedCommit =
            useProjectStore.getState().commits[commit.hash];
          const completedIndex = getCompletedVariantIndex(retainedCommit);
          if (
            completedIndex !== null &&
            retainedCommit.selectedVariantIndex !== completedIndex
          ) {
            updateSelectedVariantIndex(commit.hash, completedIndex);
          }
          setAppState(AppState.CODE_READY);
          void projectHistory.persistMilestone("final");
          return;
        }

        cancelCodeGenerationAndReset(commit);
      },
      onComplete: () => {
        // Same guard as onCancel: a generation finishing after its project
        // was reset must not pull the app back into the editor.
        if (!useProjectStore.getState().commits[commit.hash]) return;
        finishInFlightEvents("complete");
        setAppState(AppState.CODE_READY);
        void projectHistory.persistMilestone("final");
      },
    });
  }

  // Initial version creation
  function doCreate(
    referenceImages: string[],
    inputMode: "image" | "video",
    textPrompt: string = "",
    isAssetExtractionEnabled = true,
    multiScreenshotMode?: MultiScreenshotMode,
    sourceAssets: DesignSourceAsset[] = []
  ) {
    // Reset any existing state
    reset();

    // Set the input states
    setReferenceImages(referenceImages);
    setInputMode(inputMode);
    setInitialPrompt(textPrompt);
    setMultiScreenshotMode(multiScreenshotMode ?? "pages");

    // Kick off the code generation
    if (referenceImages.length > 0) {
      const media =
        inputMode === "video" ? [referenceImages[0]] : referenceImages;
      projectHistory.startProject({
        title: deriveProjectTitle({
          prompt: textPrompt,
          inputMode,
          referenceCount: media.length,
        }),
        stack: settings.generatedCodeConfig,
      });
      const imageAssetIds =
        inputMode === "image"
          ? registerAssetIds(
              "image",
              media,
              getAssetsById,
              upsertPromptAssets,
              nanoid
            )
          : [];
      const videoAssetIds =
        inputMode === "video"
          ? registerAssetIds(
              "video",
              media,
              getAssetsById,
              upsertPromptAssets,
              nanoid
            )
          : [];
      const effectiveMultiScreenshotMode =
        inputMode === "image" && media.length > 1
          ? multiScreenshotMode ?? "pages"
          : undefined;
      const variantHistory = [
        buildUserHistoryMessage(
          textPrompt,
          imageAssetIds,
          videoAssetIds,
          effectiveMultiScreenshotMode
        ),
      ];
      doGenerateCode({
        generationType: "create",
        inputMode,
        prompt: {
          text: textPrompt,
          images: inputMode === "image" ? media : [],
          videos: inputMode === "video" ? media : [],
          ...(sourceAssets.length > 0
            ? { sourceAssets: sourceAssets.map((asset) => ({ ...asset })) }
            : {}),
          multiImageMode: effectiveMultiScreenshotMode,
        },
        // Asset extraction operates on still screenshots. Video data uses the
        // same transport shape for Gemini, so explicitly disable extraction
        // instead of letting the agent try to crop a video payload.
        isAssetExtractionEnabled:
          inputMode === "image" && isAssetExtractionEnabled,
        variantHistory,
      });
    }
  }

  function doCreateFromText(text: string) {
    // Reset any existing state
    reset();

    setInputMode("text");
    setInitialPrompt(text);
    projectHistory.startProject({
      title: deriveProjectTitle({ prompt: text, inputMode: "text" }),
      stack: settings.generatedCodeConfig,
    });
    doGenerateCode({
      generationType: "create",
      inputMode: "text",
      prompt: { text, images: [], videos: [] },
      variantHistory: [buildUserHistoryMessage(text)],
    });
  }

  // Subsequent updates
  async function doUpdate(updateInstruction: string) {
    if (updateInstruction.trim() === "") {
      toast.error("Please include some instructions for AI on what to update.");
      return;
    }

    const activeHead = useProjectStore.getState().head;
    if (activeHead === null) {
      toast.error(
        "No current version set. Contact support or open a Github issue."
      );
      throw new Error("Update called with no head");
    }

    const currentCommit = useProjectStore.getState().commits[activeHead];
    if (!currentCommit) {
      toast.error("The selected version could not be found.");
      return;
    }
    const activeInputMode =
      currentCommit.type === "code_create"
        ? "text"
        : currentCommit.generationContext?.inputMode ?? inputMode;

    const selectedVariantState = getSelectedVariantState(currentCommit);
    if (!selectedVariantState.variant) {
      toast.error("The selected option could not be found.");
      return;
    }
    if (!selectedVariantState.canUpdate) {
      toast.error(
        getVariantUpdateUnavailableMessage(selectedVariantState.status)
      );
      return;
    }

    let modifiedUpdateInstruction = updateInstruction;
    let selectedElementHtml: string | undefined;

    // Send in a reference to the selected element if it exists. Selection
    // visuals are overlays, so the element's outerHTML is already clean.
    if (selectedElement) {
      selectedElementHtml = selectedElement.outerHTML;
      modifiedUpdateInstruction = buildSelectedElementInstruction(
        updateInstruction,
        selectedElement.outerHTML,
        selectedElement.context || undefined
      );
      setSelectedElement(null);
    }

    const updateImageAssetIds = registerAssetIds(
      "image",
      updateImages,
      getAssetsById,
      upsertPromptAssets,
      nanoid
    );

    doGenerateCode(
      buildUpdateGenerationRequest({
        inputMode: activeInputMode,
        prompt: {
          text: updateInstruction,
          fullText: modifiedUpdateInstruction,
          images: updateImages,
          videos: [],
          selectedElementHtml,
        },
        parentCommit: currentCommit,
        imageAssetIds: updateImageAssetIds,
        getAssetsById,
        generationTargetPath: selectedVariantState.variant.activeFilePath,
      })
    );
  }

  function setStack(stack: Stack) {
    setSettings((prev) => ({
      ...prev,
      generatedCodeConfig: stack,
    }));
  }

  function applyInitialImportInstruction(instruction: string) {
    const nextInstruction = instruction.trim();
    if (!nextInstruction) return;
    setUpdateInstruction(nextInstruction);
    window.setTimeout(() => void doUpdate(nextInstruction), 0);
  }

  function importFromCode(
    code: string,
    stack: Stack,
    instruction: string = "",
    titleHint: string = ""
  ) {
    reset();
    setStack(stack);
    setInputMode("text");
    projectHistory.startProject({
      title: deriveProjectTitle({
        inputMode: "import",
        prompt: titleHint,
        sourceCode: code,
        stack,
      }),
      stack,
    });

    const commit = createCommit({
      type: "code_create",
      parentHash: null,
      variants: [
        {
          code,
          history: [],
          status: "complete",
          completedAt: Date.now(),
          stack,
        },
      ],
      inputs: null,
    });
    addCommit(commit);
    setAppState(AppState.CODE_READY);
    applyInitialImportInstruction(instruction);
  }

  function importProject({
    project,
    stack,
  }: EditableProjectImportSelection, instruction: string = "") {
    reset();
    setStack(stack);
    setInputMode("text");
    projectHistory.startProject({
      title: deriveProjectTitle({
        inputMode: "import",
        importedName: project.name,
        sourceCode:
          project.files.find((file) => file.path === project.entry_path)
            ?.content ?? "",
        stack,
      }),
      stack,
    });

    const normalizedProject = createProjectStateFromImport(project);
    const commit = createCommit({
      type: "code_create",
      parentHash: null,
      variants: [
        {
          ...normalizedProject,
          history: [],
          status: "complete",
          completedAt: Date.now(),
          stack,
        },
      ],
      inputs: null,
    });

    addCommit(commit);
    setAppState(AppState.CODE_READY);
    toast.success(
      `Opened ${project.name} with ${project.files.length} editable files.`
    );
    applyInitialImportInstruction(instruction);
  }

  function importDesignProject(
    project: DesignProjectImport,
    stack: Stack,
    instruction: string = ""
  ) {
    reset();
    setStack(stack);
    setInputMode("text");
    projectHistory.startProject({
      title: deriveProjectTitle({
        inputMode: "import",
        importedName: project.name,
        sourceCode: project.files[project.entryPoint]?.content ?? "",
        stack,
      }),
      stack,
    });

    const normalizedProject = normalizeDesignProject(project);
    const commit = createCommit({
      type: "code_create",
      parentHash: null,
      variants: [
        {
          ...normalizedProject,
          history: [],
          status: "complete",
          completedAt: Date.now(),
          stack,
        },
      ],
      inputs: null,
    });
    addCommit(commit);
    setAppState(AppState.CODE_READY);
    toast.success(
      `Opened ${project.name} with ${Object.keys(project.files).length} files.`
    );
    applyInitialImportInstruction(instruction);
  }

  const openStartPane = (tab: InputTab) => {
    setActiveInputTab(tab);
    reset();
    setIsHistoryOpen(false);
    setIsSettingsOpen(false);
    setMobilePane("preview");
  };
  const openStartPaneRef = useRef(openStartPane);
  const regenerateRef = useRef(regenerate);
  openStartPaneRef.current = openStartPane;
  regenerateRef.current = regenerate;

  const isCodingOrReady =
    appState === AppState.CODING || appState === AppState.CODE_READY;

  const openConversation = useCallback(() => {
    setIsHistoryOpen(false);
    setIsSettingsOpen(false);
    setIsConversationCollapsed(false);
    setMobilePane("chat");
  }, [setIsConversationCollapsed]);
  const handleFixReviewFindings = (
    instruction: string,
    binding: ReviewBinding
  ) => {
    if (!binding.commitHash) {
      toast.error("The reviewed version could not be found.");
      return;
    }
    const reviewedCommit =
      useProjectStore.getState().commits[binding.commitHash];
    const reviewedVariant = reviewedCommit?.variants[binding.variantIndex];
    if (!reviewedCommit || reviewedVariant?.status !== "complete") {
      toast.error(
        "The reviewed option is no longer available. Run Review again."
      );
      return;
    }

    setHead(binding.commitHash);
    updateSelectedVariantIndex(binding.commitHash, binding.variantIndex);
    setUpdateInstruction(instruction);
    openConversation();
    void doUpdate(instruction);
  };

  /**
   * The one place a command runs.
   *
   * A keyboard shortcut and the native desktop menu both land here, so the
   * menu can never drift from the keyboard, and a rule such as "wait for an
   * option to finish before exporting" is written once.
   */
  const runAppCommand = useCallback(
    (command: AppCommand) => {
      const requireProject = () => {
        if (isCodingOrReady) return true;
        toast("Open or create a project to use this shortcut.");
        return false;
      };

      switch (command) {
        case "new-project":
          openStartPaneRef.current("upload");
          break;
        case "open-import":
          openStartPaneRef.current("import");
          break;
        case "open-upload":
          openStartPaneRef.current("upload");
          break;
        case "show-preview":
          if (!requireProject()) break;
          setIsSettingsOpen(false);
          setIsHistoryOpen(false);
          setMobilePane("preview");
          setActivePreviewTab("desktop");
          break;
        case "show-code":
          if (!requireProject()) break;
          setIsSettingsOpen(false);
          setIsHistoryOpen(false);
          setMobilePane("preview");
          setActivePreviewTab("code");
          break;
        case "show-chat":
          if (!requireProject()) break;
          setIsSettingsOpen(false);
          setIsHistoryOpen(false);
          setIsConversationCollapsed(false);
          setMobilePane("chat");
          window.setTimeout(() => {
            document
              .querySelector<HTMLTextAreaElement>(
                '[data-testid="update-input"]'
              )
              ?.focus();
          }, 0);
          break;
        case "show-history":
          if (!requireProject()) break;
          setIsSettingsOpen(false);
          setIsHistoryOpen(true);
          setIsConversationCollapsed(false);
          setMobilePane("chat");
          break;
        case "toggle-chat-panel":
          if (!requireProject()) break;
          // Matches the rail button: coming back from History or Settings
          // always reveals the conversation, and only a second press on an
          // already-visible panel collapses it.
          if (isHistoryOpen || isSettingsOpen) {
            openConversation();
            break;
          }
          if (isDesktopLayout) {
            setIsConversationCollapsed((previous) => !previous);
            break;
          }
          setMobilePane((previous) =>
            previous === "chat" ? "preview" : "chat"
          );
          break;
        case "show-settings":
          setIsSettingsOpen(true);
          setIsHistoryOpen(false);
          break;
        case "export-project":
          if (!requireProject()) break;
          if (
            appState !== AppState.CODE_READY &&
            (!head ||
              getSelectedVariantState(commits[head]).status !== "complete")
          ) {
            toast("Wait for an option to finish before exporting.");
            break;
          }
          setIsSettingsOpen(false);
          setIsExportRequested(true);
          break;
        case "retry-generation": {
          if (!requireProject()) break;
          if (appState !== AppState.CODE_READY) {
            toast("Wait for generation to finish before retrying.");
            break;
          }
          const commit = head ? commits[head] : undefined;
          if (commit?.type !== "ai_create" && commit?.type !== "ai_edit") {
            toast("Retry is available for AI-generated versions.");
            break;
          }
          regenerateRef.current();
          break;
        }
        case "show-help":
          openHelp("get-started");
          break;
        case "show-feedback":
          openHelp("feedback");
          break;
        case "show-keyboard-shortcuts":
          openHelp("shortcuts");
          break;
      }
    },
    [
      appState,
      commits,
      head,
      isCodingOrReady,
      isDesktopLayout,
      isHistoryOpen,
      isSettingsOpen,
      openConversation,
      openHelp,
      setActivePreviewTab,
      setIsConversationCollapsed,
    ]
  );

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const command = getAppShortcutCommand(event);
      if (!command) return;

      const openDialog = document.querySelector(
        '[role="dialog"][data-state="open"]'
      );
      if (
        openDialog ||
        (isEditableShortcutTarget(event.target) &&
          command !== "export-project")
      ) {
        return;
      }

      event.preventDefault();
      runAppCommand(command);
    };

    window.addEventListener("keydown", handleShortcut);
    return () => window.removeEventListener("keydown", handleShortcut);
  }, [runAppCommand]);

  // The Chat panel is a column on the desktop layout and a switchable pane on
  // a narrow window, so "visible" means something different in each.
  const isChatPanelVisible = isDesktopLayout
    ? !isConversationCollapsed
    : mobilePane === "chat";
  const canExportProject =
    isCodingOrReady &&
    (appState === AppState.CODE_READY ||
      (!!head && getSelectedVariantState(commits[head]).status === "complete"));

  // The native desktop menu runs the same commands, and disables the
  // project-only items rather than offering something that cannot work.
  useDesktopMenu({
    onCommand: runAppCommand,
    state: {
      hasProject: isCodingOrReady,
      canExport: canExportProject,
      isChatPanelVisible,
    },
  });

  const showContentPanel =
    appState === AppState.CODING ||
    appState === AppState.CODE_READY ||
    isHistoryOpen;
  const showMobileChatPane = showContentPanel && mobilePane === "chat";
  // The divider exists only where the panel is a real column: at xl, visible,
  // and not replaced by Settings.
  const isChatPaneResizable =
    isDesktopLayout &&
    showContentPanel &&
    !isSettingsOpen &&
    !isConversationCollapsed;

  return (
    <div
      className={`dark:bg-black dark:text-white ${
        isSettingsOpen ||
        appState === AppState.CODING ||
        appState === AppState.CODE_READY
          ? "flex h-dvh flex-col overflow-hidden xl:block xl:h-screen"
          : "min-h-screen"
      }`}
    >
      {/* Icon strip - always visible */}
      <div
        className="sticky top-0 z-50 xl:fixed xl:inset-y-0 xl:z-50 xl:flex xl:w-16 xl:flex-col"
      >
        <IconStrip
          isHistoryOpen={isHistoryOpen}
          isConversationOpen={
            !isHistoryOpen &&
            !isSettingsOpen &&
            !isConversationCollapsedOnDesktop
          }
          isSettingsOpen={isSettingsOpen}
          showHistory={isCodingOrReady}
          showConversation={isCodingOrReady}
          canCollapseConversation={isDesktopLayout}
          onToggleHistory={() => {
            setIsHistoryOpen((prev) => !prev);
            setIsSettingsOpen(false);
            setIsConversationCollapsed(false);
            setMobilePane("chat");
          }}
          onToggleConversation={() => {
            // Coming back from History or Settings always reveals the
            // conversation; only a second press on an already-visible panel
            // collapses it.
            if (isHistoryOpen || isSettingsOpen) {
              openConversation();
              return;
            }
            if (isDesktopLayout) {
              setIsConversationCollapsed((previous) => !previous);
              return;
            }
            setMobilePane("chat");
          }}
          onLogoClick={() => {
            setIsHistoryOpen(false);
            setIsSettingsOpen(false);
            setMobilePane("preview");
          }}
          onNewProject={() => {
            openStartPane("upload");
          }}
          onOpenHelp={() => openHelp("get-started")}
          onOpenSettings={() => {
            setIsSettingsOpen(true);
            setIsHistoryOpen(false);
          }}
        />
      </div>

      {isCodingOrReady && !isSettingsOpen && (
        <div className="border-b border-gray-200 bg-white px-4 py-2 dark:border-zinc-800 dark:bg-zinc-950 xl:hidden">
          <div className="flex items-center gap-2">
            <div className="grid min-w-0 flex-1 grid-cols-2 rounded-xl bg-gray-100 p-1 dark:bg-zinc-800">
              <button
                type="button"
                onClick={() => {
                  setIsHistoryOpen(false);
                  setMobilePane("preview");
                }}
                aria-pressed={mobilePane === "preview" && !isHistoryOpen}
                className={`min-h-11 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 ${
                  mobilePane === "preview" && !isHistoryOpen
                    ? "bg-white text-gray-900 shadow-sm dark:bg-zinc-700 dark:text-white"
                    : "text-gray-600 dark:text-zinc-300"
                }`}
              >
                Preview
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsHistoryOpen(false);
                  setMobilePane("chat");
                }}
                aria-pressed={mobilePane === "chat" && !isHistoryOpen}
                className={`min-h-11 rounded-lg px-3 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 ${
                  mobilePane === "chat" && !isHistoryOpen
                    ? "bg-white text-gray-900 shadow-sm dark:bg-zinc-700 dark:text-white"
                    : "text-gray-600 dark:text-zinc-300"
                }`}
              >
                Chat
              </button>
            </div>
            {/* History is a third destination rather than a third tab, so the
                Preview/Chat pair keeps its full width. */}
            <button
              type="button"
              onClick={() => {
                setIsHistoryOpen(true);
                setIsSettingsOpen(false);
                setIsConversationCollapsed(false);
                setMobilePane("chat");
              }}
              aria-pressed={isHistoryOpen}
              title="History (Ctrl+4)"
              data-testid="mobile-open-history"
              className={`flex min-h-11 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 ${
                isHistoryOpen
                  ? "border-violet-300 bg-violet-100 text-violet-900 dark:border-violet-700 dark:bg-violet-900/40 dark:text-violet-100"
                  : "border-gray-200 text-gray-700 hover:bg-gray-100 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
              }`}
            >
              <LuHistory className="h-4 w-4 shrink-0" aria-hidden="true" />
              History
            </button>
          </div>
        </div>
      )}

      {/* Conversation panel - shows the chat, project history, or neither */}
      {showContentPanel && !isSettingsOpen && (
        <div
          id="conversation-panel"
          style={isDesktopLayout ? { width: `${chatPaneWidth}px` } : undefined}
          className={`min-h-0 border-b border-gray-200 bg-white dark:border-zinc-800 dark:bg-zinc-950 dark:text-white xl:fixed xl:inset-y-0 xl:left-16 xl:z-40 xl:w-80 xl:flex-col xl:border-b-0 xl:border-r ${
            showMobileChatPane
              ? "flex flex-1 flex-col overflow-hidden"
              : "hidden"
          } ${isConversationCollapsedOnDesktop ? "xl:hidden" : "xl:flex"}`}
        >
          <div className="hidden shrink-0 items-center justify-between gap-2 border-b border-gray-200 px-2 dark:border-zinc-800 xl:flex">
            <h2 className="px-1 text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-zinc-400">
              {isHistoryOpen ? "History" : "Chat"}
            </h2>
            <div className="flex items-center">
              {isHistoryOpen && (
                <>
                  <button
                    type="button"
                    onClick={() => setIsFullHistoryOpen(true)}
                    className="flex min-h-11 items-center gap-1 rounded-lg px-2 text-xs font-medium text-violet-700 transition-colors hover:bg-violet-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 dark:text-violet-300 dark:hover:bg-violet-950/30"
                  >
                    <LuHistory className="h-3.5 w-3.5" aria-hidden="true" />
                    All projects
                  </button>
                  <button
                    type="button"
                    onClick={openConversation}
                    className="flex min-h-11 items-center gap-1 rounded-lg px-2 text-xs font-medium text-gray-600 transition-colors hover:bg-gray-100 hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
                  >
                    <LuChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    Back to chat
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => setIsConversationCollapsed(true)}
                title="Hide chat panel (Ctrl+3)"
                aria-label="Hide chat panel (Ctrl+3)"
                aria-controls="conversation-panel"
                aria-expanded
                data-testid="collapse-conversation"
                className="flex min-h-11 min-w-11 items-center justify-center rounded-lg text-gray-500 transition-colors hover:bg-gray-100 hover:text-gray-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              >
                <LuPanelLeftClose className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          {isHistoryOpen ? (
            <div className="min-h-0 flex-1 overflow-y-auto sidebar-scrollbar-stable px-4">
              <div className="mt-3">
                <div className="mb-3 flex items-center justify-between px-1 xl:hidden">
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-gray-500 dark:text-zinc-400">
                    History
                  </h2>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setIsFullHistoryOpen(true)}
                      className="flex min-h-11 items-center gap-1 rounded-lg px-2 text-xs font-medium text-violet-700 transition-colors hover:bg-violet-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 dark:text-violet-300 dark:hover:bg-violet-950/30"
                    >
                      <LuHistory className="h-3.5 w-3.5" aria-hidden="true" />
                      All projects
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsHistoryOpen(false)}
                      className="flex min-h-11 items-center gap-1 rounded-lg px-2 text-xs text-gray-600 transition-colors hover:text-gray-900 dark:text-zinc-400 dark:hover:text-zinc-100"
                    >
                      <LuChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
                      Back to chat
                    </button>
                  </div>
                </div>
                <HistoryDisplay />
              </div>
            </div>
          ) : (
            <>
              <div className="shrink-0 px-4 pt-3">
                <ProviderStatusCallout
                  settings={settings}
                  onOpenSettings={() => {
                    setIsSettingsOpen(true);
                    setIsHistoryOpen(false);
                  }}
                />
              </div>

              {(appState === AppState.CODING ||
                appState === AppState.CODE_READY) && (
                <Sidebar
                  doUpdate={doUpdate}
                  regenerate={regenerate}
                  cancelCodeGeneration={cancelCodeGeneration}
                  designSystem={{
                    designSystems,
                    selectedDesignSystemId: settings.selectedDesignSystemId,
                    setSelectedDesignSystemId,
                    onAddNew: handleAddNewDesignSystem,
                    onManage: () => openDesignSystemsManager(),
                  }}
                  modelSelector={{
                    selectedModels: settings.selectedModels ?? [],
                    setSelectedModels: (models) =>
                      setSettings((s) => ({ ...s, selectedModels: models })),
                    githubToken: settings.copilotGithubToken,
                    openAiApiKey: settings.openAiApiKey,
                    anthropicApiKey: settings.anthropicApiKey,
                    geminiApiKey: settings.geminiApiKey,
                    copilotSdkByok: settings.copilotSdkByok,
                    mcpServers: settings.mcpServers,
                    planContext: {
                      generationType: "update",
                      inputMode: "image",
                    },
                  }}
                  settings={settings}
                  onOpenSettings={() => {
                    setIsSettingsOpen(true);
                    setIsHistoryOpen(false);
                  }}
                  historyError={projectHistory.historyError}
                  onOpenHistory={() => {
                    setIsHistoryOpen(true);
                    setMobilePane("chat");
                  }}
                  onOpenCode={() => {
                    setIsHistoryOpen(false);
                    setIsSettingsOpen(false);
                    setMobilePane("preview");
                    setActivePreviewTab("code");
                  }}
                />
              )}
            </>
          )}
        </div>
      )}

      {/* Desktop-only divider. Below xl the workspace is pane-based, so there
          is nothing to drag and no handle is rendered. */}
      {isChatPaneResizable && (
        <PaneResizer
          label="Chat panel width"
          controls="conversation-panel"
          testId="chat-pane-resizer"
          width={chatPaneWidth}
          min={chatPaneBounds.min}
          max={chatPaneBounds.max}
          defaultWidth={CHAT_PANE_WIDTH.default}
          onWidthChange={setStoredChatPaneWidth}
          className="fixed inset-y-0 z-40 hidden xl:flex"
          style={{ left: `${WORKSPACE_RAIL_WIDTH + chatPaneWidth}px` }}
        />
      )}

      <main
        style={
          isChatPaneResizable
            ? {
                paddingLeft: `${
                  WORKSPACE_RAIL_WIDTH + chatPaneWidth + PANE_RESIZER_HIT_WIDTH
                }px`,
              }
            : undefined
        }
        className={`${
          isSettingsOpen
            ? "flex flex-1 min-h-0 flex-col xl:h-full xl:pl-16"
            : showContentPanel
              ? `flex flex-1 min-h-0 flex-col xl:h-full ${
                  isConversationCollapsedOnDesktop ? "xl:pl-16" : "xl:pl-96"
                }`
              : "xl:pl-16"
        } ${isCodingOrReady && !isSettingsOpen && mobilePane === "chat" ? "hidden xl:flex" : ""}`}
      >
        {isSettingsOpen ? (
          <SettingsTab
            settings={settings}
            setSettings={setSettings}
            appTheme={appTheme}
            setAppTheme={setAppTheme}
          />
        ) : (
          <>
            {appState === AppState.INITIAL && (
              <StartPane
                activeInputTab={activeInputTab}
                onActiveInputTabChange={setActiveInputTab}
                doCreate={doCreate}
                doCreateFromText={doCreateFromText}
                importFromCode={importFromCode}
                importProject={importProject}
                importDesignProject={importDesignProject}
                settings={settings}
                setSettings={setSettings}
                designSystems={designSystems}
                onAddNewDesignSystem={handleAddNewDesignSystem}
                onManageDesignSystems={() => openDesignSystemsManager()}
                recentProjects={projectHistory.recentProjects}
                isLoadingRecentProjects={
                  projectHistory.isLoadingRecentProjects
                }
                historyError={projectHistory.historyError}
                busyProjectId={projectHistory.busyProjectId}
                onOpenProject={projectHistory.openProject}
                onDeleteProject={projectHistory.deleteProject}
                onNewProject={() => openStartPane("upload")}
                onFullHistory={() => setIsFullHistoryOpen(true)}
              />
            )}

            {isCodingOrReady && (
              <PreviewPane
                settings={settings}
                activeTab={activePreviewTab}
                onActiveTabChange={setActivePreviewTab}
                exportRequested={isExportRequested}
                onExportRequestHandled={handleExportRequestHandled}
                onFixReviewFindings={handleFixReviewFindings}
                onOpenHistory={() => {
                  setIsHistoryOpen(true);
                  setMobilePane("chat");
                }}
              />
            )}
          </>
        )}
      </main>

      <DesignSystemsModal
        open={isDesignSystemsModalOpen}
        onOpenChange={setIsDesignSystemsModalOpen}
        designSystems={designSystems}
        selectedDesignSystemId={settings.selectedDesignSystemId}
        setSelectedDesignSystemId={setSelectedDesignSystemId}
        initialEditingId={designSystemsModalInitialId}
        createDesignSystem={createDesignSystem}
        updateDesignSystem={updateDesignSystem}
        deleteDesignSystem={deleteDesignSystem}
      />
      <HelpCenterDialog
        open={isHelpOpen}
        onOpenChange={setIsHelpOpen}
        initialTab={helpTab}
      />
      <FullHistoryDialog
        open={isFullHistoryOpen}
        onOpenChange={setIsFullHistoryOpen}
        onOpenProject={projectHistory.openProject}
      />
    </div>
  );
}

export default App;
