import React, { useEffect, useRef, useState } from "react";
import { BsCheckCircleFill, BsExclamationTriangleFill } from "react-icons/bs";
import { LuFolderOpen, LuRefreshCw, LuTrash2 } from "react-icons/lu";
import { AppTheme, EditorTheme, Settings } from "../../types";
import { capitalize } from "../../lib/utils";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from "../ui/select";
import { Input } from "../ui/input";
import { Switch } from "../ui/switch";
import { HTTP_BACKEND_URL } from "../../config";
import ModelCatalogPicker from "./ModelCatalogPicker";
import CopilotSdkByokSettings from "./CopilotSdkByokSettings";
import McpServersSettings from "./McpServersSettings";
import WebSearchSettings from "./WebSearchSettings";
import ImageGenerationSettings from "./ImageGenerationSettings";
import FreeImageSearchSettings from "./FreeImageSearchSettings";
import IconSearchSettings from "./IconSearchSettings";
import SkillLibrary from "./SkillLibrary";
import CopilotSignIn from "./CopilotSignIn";
import ProviderConnectionChecks from "./ProviderConnectionChecks";
import { useModelCatalog } from "../../hooks/useModelCatalog";
import {
  credentialsFromSettings,
  describeSelectionHint,
  selectionProviderOf,
} from "../../lib/model-selection";
import { DEFAULT_COPILOT_SDK_BYOK_SETTINGS } from "../../lib/copilot-sdk-byok";
import {
  DEFAULT_WEB_SEARCH_SETTINGS,
  isWebSearchUsable,
} from "../../lib/web-search";
import { describeMcpScope, mcpRuntimeScope } from "../../lib/integrations";
import { normalizeImageGenerationSettings } from "../../lib/image-providers";
import {
  isImageGenerationUsable,
} from "../../lib/image-providers";
import { normalizeFreeImageSearchSettings } from "../../lib/free-image-search";
import { normalizeIconSearchSettings } from "../../lib/icon-search";
import {
  describePreviewRemediation,
  isPackagedDesktopRuntime,
} from "../../lib/screenshot-preview-help";
import toast from "react-hot-toast";
import { parseCopilotLoginState } from "../../lib/copilot-login";
import {
  parseOpencodeCapabilityState,
  UNKNOWN_OPENCODE_CAPABILITY_STATE,
  type OpencodeCapabilityState,
} from "../../lib/opencode-status";

interface Props {
  settings: Settings;
  setSettings: React.Dispatch<React.SetStateAction<Settings>>;
  appTheme: AppTheme;
  setAppTheme: React.Dispatch<React.SetStateAction<AppTheme>>;
}

function SettingsTab({ settings, setSettings, appTheme, setAppTheme }: Props) {
  // null = not yet known (loading / unreachable); otherwise the backend's answer.
  const [screenshotPreviewAvailable, setScreenshotPreviewAvailable] = useState<
    boolean | null
  >(null);
  const [copilotAvailable, setCopilotAvailable] = useState<boolean | null>(null);
  const [copilotLogin, setCopilotLogin] = useState<string | null>(null);
  const [opencodeState, setOpencodeState] =
    useState<OpencodeCapabilityState>(UNKNOWN_OPENCODE_CAPABILITY_STATE);
  const [showDeprecatedModels, setShowDeprecatedModels] = useState(false);
  const [isCheckingCapabilities, setIsCheckingCapabilities] = useState(false);
  const [appVersion, setAppVersion] = useState<string | null>(null);
  const [updateState, setUpdateState] =
    useState<Shot2CodeUpdateState | null>(null);
  const initialCopilotToken = useRef(settings.copilotGithubToken);
  const useLoggedInCopilot = settings.copilotUseLoggedInUser !== false;

  const byokSettings =
    settings.copilotSdkByok ?? DEFAULT_COPILOT_SDK_BYOK_SETTINGS;
  const mcpServers = settings.mcpServers ?? [];
  const webSearchSettings = settings.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS;
  const imageGenerationSettings = normalizeImageGenerationSettings(
    settings.imageGeneration
  );
  const freeImageSearchSettings = normalizeFreeImageSearchSettings(
    settings.freeImageSearch
  );
  const iconSearchSettings = normalizeIconSearchSettings(settings.iconSearch);
  // Only used to word how the two relate; free image search is offered either
  // way, and a paid provider never switches it off.
  const hasPaidImageProvider = isImageGenerationUsable({
    replicateApiKey: settings.replicateApiKey,
    imageGeneration: imageGenerationSettings,
  });
  // When canonical search can run, the backend enables it *instead of*
  // Copilot's built-in tool, so the Copilot card has to say so rather than
  // leaving a switch that quietly does nothing.
  const canonicalWebSearchActive = isWebSearchUsable(webSearchSettings);
  const desktopOAuthClient = window.__SHOT2CODE_APP__?.startGitHubOAuth
    ? {
        start: async () =>
          parseCopilotLoginState(
            await window.__SHOT2CODE_APP__!.startGitHubOAuth()
          ),
        poll: async () =>
          parseCopilotLoginState(
            await window.__SHOT2CODE_APP__!.getGitHubOAuthStatus()
          ),
        cancel: async () =>
          parseCopilotLoginState(
            await window.__SHOT2CODE_APP__!.cancelGitHubOAuth()
          ),
      }
    : undefined;

  const {
    catalog,
    isLoading: isCatalogLoading,
    error: catalogError,
    staleModels,
    integrationDiagnostics,
    refresh: refreshCatalog,
  } = useModelCatalog({
    credentials: credentialsFromSettings(settings),
    selectedModels: settings.selectedModels ?? [],
    copilotSdkByok: byokSettings,
  });

  const selectedModels = settings.selectedModels ?? [];
  // A native pick always runs on its native provider, so nothing is re-routed
  // and there is no conflict to report. MCP scope is still worth saying,
  // because only the SDK runtimes see those tools.
  const mcpScope = mcpRuntimeScope(
    { copilotSdkByok: byokSettings, mcpServers },
    selectedModels,
    (modelId) => selectionProviderOf(catalog, modelId)
  );
  const mcpScopeNote = mcpScope.hasActiveServers ? describeMcpScope(mcpScope) : null;

  // The fix for a missing preview browser is entirely different when the
  // bundled desktop build cannot start its own copy, so the guidance is chosen
  // from the runtime rather than assuming a source checkout.
  const previewHelp = describePreviewRemediation(isPackagedDesktopRuntime());

  // One place that folds a capabilities payload into state, so the initial
  // load, the catalog refresh and the manual recheck can never disagree
  // about Copilot, screenshot preview or the local OpenCode service. Fields
  // a payload does not carry (the Copilot-only POST has no OpenCode fields)
  // leave the previous answer untouched.
  const applyCapabilities = (data: unknown) => {
    if (typeof data !== "object" || data === null) return;
    const payload = data as Record<string, unknown>;
    if (typeof payload.screenshot_preview === "boolean") {
      setScreenshotPreviewAvailable(payload.screenshot_preview);
    }
    if (typeof payload.copilot === "boolean") {
      setCopilotAvailable(payload.copilot);
      setCopilotLogin(
        typeof payload.copilot_login === "string"
          ? payload.copilot_login
          : null
      );
    }
    const opencode = parseOpencodeCapabilityState(data);
    setOpencodeState((previous) => ({
      available: opencode.available ?? previous.available,
      version: opencode.version ?? previous.version,
      modelCount: opencode.modelCount ?? previous.modelCount,
    }));
  };

  // The card below shows the capabilities probe, falling back to what the
  // catalog itself says about the OpenCode group when no probe has landed.
  const opencodeCatalogGroup = catalog.providers.find(
    (provider) => provider.id === "opencode"
  );
  const opencodeKnownAvailable =
    opencodeState.available ??
    (opencodeCatalogGroup ? opencodeCatalogGroup.available : null);
  const opencodeKnownModelCount =
    opencodeState.modelCount ??
    (opencodeCatalogGroup?.available
      ? opencodeCatalogGroup.models.length
      : null);

  useEffect(() => {
    let cancelled = false;
    const token = initialCopilotToken.current?.trim();
    const usePost = Boolean(token) || !useLoggedInCopilot;
    fetch(
      usePost
        ? `${HTTP_BACKEND_URL}/api/copilot/capabilities`
        : `${HTTP_BACKEND_URL}/api/capabilities`,
      usePost
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              token,
              useLoggedInUser: useLoggedInCopilot,
            }),
          }
        : undefined
    )
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (!cancelled && data) applyCapabilities(data);
      })
      .catch(() => {
        /* leave as null — don't show a false alarm if the backend is unreachable */
      });
    return () => {
      cancelled = true;
    };
  }, [useLoggedInCopilot]);

  useEffect(() => {
    const desktop = window.__SHOT2CODE_APP__;
    if (!desktop) return;

    let active = true;
    void desktop
      .getAppInfo()
      .then((info) => {
        if (!active) return;
        setAppVersion(info.version);
        setUpdateState(info.update);
      })
      .catch((error) => {
        console.error("Could not load desktop app information", error);
      });
    const unsubscribe = desktop.onUpdateState((state) => {
      if (active) setUpdateState(state);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Re-probing Copilot goes through the same refresh so the sign-in line and
  // the model list can never disagree about who is signed in.
  const refreshModelCatalog = async (
    useLoggedInUser = settings.copilotUseLoggedInUser !== false
  ) => {
    try {
      await refreshCatalog();
      const token = settings.copilotGithubToken?.trim();
      const usePost = Boolean(token) || !useLoggedInUser;
      const response = await fetch(
        usePost
            ? `${HTTP_BACKEND_URL}/api/copilot/capabilities`
            : `${HTTP_BACKEND_URL}/api/capabilities?refresh=true`,
        usePost
            ? {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ token, useLoggedInUser }),
            }
          : undefined
      );
      if (!response.ok) return;
      applyCapabilities(await response.json());
    } catch {
      toast.error("Could not refresh the model list");
    }
  };

  const handleThemeChange = (theme: EditorTheme) => {
    setSettings((s) => ({
      ...s,
      editorTheme: theme,
    }));
  };

  // Re-probe the backend's optional capabilities on demand. The screenshot
  // preview is the one users most often fix outside the app - installing the
  // browser, or restarting after antivirus released it - so it needs a way to
  // re-ask without restarting shot2code itself.
  const recheckCapabilities = async () => {
    setIsCheckingCapabilities(true);
    try {
      const response = await fetch(
        `${HTTP_BACKEND_URL}/api/capabilities?refresh=true`
      );
      if (!response.ok) throw new Error(String(response.status));
      applyCapabilities(await response.json());
    } catch {
      toast.error("Could not reach the backend to check again");
    } finally {
      setIsCheckingCapabilities(false);
    }
  };

  const checkForUpdates = async () => {
    const desktop = window.__SHOT2CODE_APP__;
    if (!desktop) return;
    setUpdateState((current) =>
      current
        ? { ...current, status: "checking", message: null }
        : current
    );
    try {
      const state = await desktop.checkForUpdates();
      setUpdateState(state);
    } catch {
      toast.error("Could not check for updates");
    }
  };

  const installDownloadedUpdate = async () => {
    const installed = await window.__SHOT2CODE_APP__?.installUpdate();
    if (installed === false) {
      toast.error("The downloaded update is no longer available");
    }
  };

  const updateStatusText = (() => {
    if (!updateState) return "";
    switch (updateState.status) {
      case "checking":
        return "Checking for updates…";
      case "current":
        return "You are up to date.";
      case "downloading":
        return `Downloading v${updateState.version ?? ""}${
          updateState.progress === null ? "" : ` · ${updateState.progress}%`
        }`;
      case "downloaded":
        return `v${updateState.version} is ready to install.`;
      case "error":
        return updateState.message || "Could not check for updates.";
      case "unavailable":
        return updateState.message || "Updates are unavailable.";
      default:
        return "Updates are checked automatically when shot2code starts.";
    }
  })();

  return (
    <div
      data-testid="settings-scroll-container"
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain"
    >
      <div className="px-4 py-4 lg:px-6 lg:py-6">
        {/* Header */}
        <div className="mb-6">
          <h1 className="text-lg font-semibold text-gray-900 dark:text-white">
            Settings
          </h1>
        </div>

        <div className="mx-auto max-w-lg space-y-6">
          {appVersion && updateState && (
            <div className="rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-800/60">
              <div className="border-b border-gray-100 px-4 py-3 dark:border-zinc-700">
                <h2 className="text-sm font-medium text-gray-900 dark:text-white">
                  Version and updates
                </h2>
              </div>
              <div className="flex items-center gap-4 p-4">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-gray-800 dark:text-zinc-100">
                    shot2code v{appVersion}
                  </p>
                  <p
                    className={`mt-1 text-xs ${
                      updateState.status === "error"
                        ? "text-red-600 dark:text-red-400"
                        : "text-gray-500 dark:text-zinc-400"
                    }`}
                  >
                    {updateStatusText}
                  </p>
                </div>
                {updateState.status === "downloaded" ? (
                  <button
                    type="button"
                    onClick={() => void installDownloadedUpdate()}
                    className="min-h-11 cursor-pointer rounded-lg bg-violet-600 px-3 py-2 text-xs font-medium text-white transition-colors duration-200 hover:bg-violet-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 focus-visible:ring-offset-2"
                  >
                    Restart & install
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={
                      updateState.status === "checking" ||
                      updateState.status === "downloading"
                    }
                    onClick={() => void checkForUpdates()}
                    className="flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-gray-200 px-3 py-2 text-xs font-medium text-gray-700 transition-colors duration-200 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 disabled:cursor-wait disabled:opacity-60 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    <LuRefreshCw
                      className={`h-3.5 w-3.5 ${
                        updateState.status === "checking" ? "animate-spin" : ""
                      }`}
                    />
                    Check now
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Theme */}
          <div className="rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-800/60">
            <div className="border-b border-gray-100 px-4 py-3 dark:border-zinc-700">
              <h2 className="text-sm font-medium text-gray-900 dark:text-white">
                Theme
              </h2>
            </div>
            <div className="divide-y divide-gray-100 dark:divide-zinc-700">
              <div className="flex items-center justify-between px-4 py-3">
                <div>
                  <span className="text-sm text-gray-700 dark:text-zinc-300">
                    App Theme
                  </span>
                  <p className="mt-0.5 text-xs text-gray-500 dark:text-zinc-400">
                    System default, with optional light/dark override
                  </p>
                </div>
                <Select
                  name="app-theme"
                  value={appTheme}
                  onValueChange={(value) => setAppTheme(value as AppTheme)}
                >
                  <SelectTrigger className="w-[140px]">
                    {capitalize(appTheme)}
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={AppTheme.SYSTEM}>System</SelectItem>
                    <SelectItem value={AppTheme.LIGHT}>Light</SelectItem>
                    <SelectItem value={AppTheme.DARK}>Dark</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex items-center justify-between px-4 py-3">
                <div>
                  <span className="text-sm text-gray-700 dark:text-zinc-300">
                    Code Editor Theme
                  </span>
                  <p className="mt-0.5 text-xs text-gray-500 dark:text-zinc-400">
                    Requires page refresh to update
                  </p>
                </div>
                <Select
                  name="editor-theme"
                  value={settings.editorTheme}
                  onValueChange={(value) =>
                    handleThemeChange(value as EditorTheme)
                  }
                >
                  <SelectTrigger className="w-[140px]">
                    <span className="notranslate" translate="no">
                      {capitalize(settings.editorTheme)}
                    </span>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cobalt">
                      <span className="notranslate" translate="no">Cobalt</span>
                    </SelectItem>
                    <SelectItem value="espresso">
                      <span className="notranslate" translate="no">Espresso</span>
                    </SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>

          {settings.projectContext && (
            <div className="rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-800/60">
              <div className="border-b border-gray-100 px-4 py-3 dark:border-zinc-700">
                <h2 className="text-sm font-medium text-gray-900 dark:text-white">
                  Existing project context
                </h2>
              </div>
              <div className="flex items-start gap-3 p-4">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-violet-50 text-violet-600 dark:bg-violet-950/30 dark:text-violet-300">
                  <LuFolderOpen className="h-5 w-5" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium text-gray-800 dark:text-zinc-100">
                    {settings.projectContext.name}
                  </p>
                  <p className="mt-1 text-xs leading-5 text-gray-500 dark:text-zinc-400">
                    {settings.projectContext.analyzed_file_count} source files,{" "}
                    {settings.projectContext.component_count} components and{" "}
                    {settings.projectContext.tokens.length} tokens/classes are
                    guiding new generations and edits.
                  </p>
                  {settings.projectContext.framework_hints.length > 0 && (
                    <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                      {settings.projectContext.framework_hints.join(" · ")}
                    </p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() =>
                    setSettings((previous) => ({
                      ...previous,
                      projectContext: null,
                    }))
                  }
                  aria-label="Clear imported project context"
                  title="Clear project context"
                  className="flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg text-gray-400 transition-colors duration-200 hover:bg-red-50 hover:text-red-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 dark:hover:bg-red-950/30 dark:hover:text-red-400"
                >
                  <LuTrash2 className="h-4 w-4" />
                </button>
              </div>
            </div>
          )}

          {/* Models */}
          <div className="rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-800/60">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-100 px-4 py-3 dark:border-zinc-700">
              <h2 className="text-sm font-medium text-gray-900 dark:text-white">
                Models
              </h2>
              <button
                type="button"
                onClick={() => void refreshModelCatalog()}
                disabled={isCatalogLoading}
                className="flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs text-violet-600 transition-colors duration-200 hover:bg-violet-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 disabled:cursor-wait disabled:opacity-60 dark:text-violet-400 dark:hover:bg-violet-950/30"
              >
                <LuRefreshCw
                  aria-hidden="true"
                  className={`h-3.5 w-3.5 ${
                    isCatalogLoading ? "animate-spin" : ""
                  }`}
                />
                Refresh
              </button>
            </div>
            <div className="space-y-3 p-4">
              {catalogError && (
                <p
                  role="alert"
                  className="rounded border border-red-200 bg-red-50 px-2 py-1.5 text-xs text-red-700 dark:border-red-900/60 dark:bg-red-950/30 dark:text-red-200"
                >
                  {catalogError}
                </p>
              )}
              <ModelCatalogPicker
                catalog={catalog}
                selectedModels={settings.selectedModels ?? []}
                onToggleModel={(modelId) =>
                  setSettings((s) => {
                    const current = s.selectedModels ?? [];
                    return {
                      ...s,
                      selectedModels: current.includes(modelId)
                        ? current.filter((entry) => entry !== modelId)
                        : [...current, modelId],
                    };
                  })
                }
                onClearSelection={() =>
                  setSettings((s) => ({ ...s, selectedModels: [] }))
                }
                onRemoveStale={() =>
                  setSettings((s) => ({
                    ...s,
                    selectedModels: (s.selectedModels ?? []).filter(
                      (entry) => !staleModels.includes(entry)
                    ),
                  }))
                }
                staleModels={staleModels}
                showDeprecated={showDeprecatedModels}
                onShowDeprecatedChange={setShowDeprecatedModels}
                hint={describeSelectionHint(settings.selectedModels ?? [], {
                  generationType: "create",
                  inputMode: "image",
                })}
                idPrefix="settings-model"
                integrationDiagnostics={integrationDiagnostics}
                mcpScopeNote={mcpScopeNote}
              />
            </div>
          </div>

          {/* GitHub Copilot */}
          <div className="rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-800/60">
            <div className="border-b border-gray-100 px-4 py-3 dark:border-zinc-700">
              <h2 className="text-sm font-medium text-gray-900 dark:text-white">
                GitHub Copilot
              </h2>
            </div>
            <div className="space-y-4 p-4">
              {copilotAvailable === true ? (
                <div className="flex items-start gap-2.5">
                  <BsCheckCircleFill className="mt-0.5 shrink-0 text-emerald-500" />
                  <div>
                    <p className="text-sm text-gray-700 dark:text-zinc-300">
                      Signed in{copilotLogin ? ` as ${copilotLogin}` : ""}
                    </p>
                    <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                      shot2code can generate using your GitHub Copilot
                      subscription — no API key needed. Its models appear under{" "}
                      <span className="notranslate" translate="no">
                        GitHub Copilot
                      </span>{" "}
                      in Models above.
                    </p>
                  </div>
                </div>
              ) : copilotAvailable === false ? (
                <div className="space-y-3">
                  <p className="text-xs text-gray-500 dark:text-zinc-400">
                    Not signed in. Sign in below, or run{" "}
                    <code className="rounded bg-gray-100 px-1 dark:bg-zinc-700">
                      gh auth login
                    </code>{" "}
                    or{" "}
                    <code className="rounded bg-gray-100 px-1 dark:bg-zinc-700">
                      copilot
                    </code>{" "}
                    in a terminal, or paste a token below. Requires an active
                    Copilot subscription.
                  </p>
                  <CopilotSignIn
                    client={desktopOAuthClient}
                    onSignedIn={async () => {
                      setSettings((current) => ({
                        ...current,
                        copilotUseLoggedInUser: true,
                      }));
                      await refreshModelCatalog(true);
                    }}
                  />
                  {(copilotAvailable ||
                    settings.copilotGithubToken ||
                    !useLoggedInCopilot) && (
                    <button
                      type="button"
                      onClick={() => {
                        void window.__SHOT2CODE_APP__?.disconnectGitHubOAuth();
                        setSettings((current) => ({
                          ...current,
                          copilotGithubToken: null,
                          copilotUseLoggedInUser: false,
                        }));
                        setCopilotAvailable(false);
                        setCopilotLogin(null);
                      }}
                      className="mt-2 min-h-11 rounded-lg border border-gray-200 px-3 text-xs font-medium text-gray-700 hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet-500 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                    >
                      Disconnect GitHub from shot2code
                    </button>
                  )}
                  {!useLoggedInCopilot && (
                    <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                      shot2code will not reuse the machine&apos;s gh or Copilot
                      CLI session. Those external tools remain signed in.
                    </p>
                  )}
                </div>
              ) : (
                <p className="text-xs text-gray-500 dark:text-zinc-400">
                  Checking GitHub Copilot sign-in…
                </p>
              )}

              <div>
                <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">
                  GitHub token (optional)
                </p>
                <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                  Only needed if you aren't already signed in. Use a
                  fine-grained token with the "Copilot Requests" permission.
                  Stored on this device only.
                </p>
                <Input
                  id="copilot-github-token"
                  className="mt-2"
                  type="password"
                  placeholder="github_pat_..."
                  value={settings.copilotGithubToken || ""}
                  onChange={(e) =>
                    setSettings((s) => ({
                      ...s,
                      copilotGithubToken: e.target.value,
                    }))
                  }
                />
              </div>

              <div>
                <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">
                  Google Stitch API key
                </p>
                <p className="mt-1 text-xs leading-5 text-gray-500 dark:text-zinc-400">
                  Used by the bundled experimental <code>@google/stitch-sdk</code>{" "}
                  in the desktop app to generate or import Stitch screens.
                  Stored on this device and excluded from model requests.
                </p>
                <Input
                  id="stitch-api-key"
                  className="mt-2"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Stitch API key"
                  value={settings.stitchApiKey || ""}
                  onChange={(event) =>
                    setSettings((current) => ({
                      ...current,
                      stitchApiKey: event.target.value,
                    }))
                  }
                />
              </div>

              <div>
                <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">
                  GitHub repository token (optional)
                </p>
                <p className="mt-1 text-xs leading-5 text-gray-500 dark:text-zinc-400">
                  Public repository imports need no token. For a private
                  repository, use a fine-grained token restricted to that
                  repository with <strong>Contents: read</strong>. This is
                  deliberately separate from Copilot sign-in, whose permission
                  does not grant repository-content access.
                </p>
                <Input
                  id="github-repository-token"
                  className="mt-2"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="github_pat_..."
                  value={settings.githubRepositoryToken || ""}
                  onChange={(event) =>
                    setSettings((current) => ({
                      ...current,
                      githubRepositoryToken: event.target.value,
                    }))
                  }
                />
              </div>
            </div>
          </div>

          {/* API Keys */}
          <div className="rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-800/60">
            <div className="border-b border-gray-100 px-4 py-3 dark:border-zinc-700">
              <h2 className="text-sm font-medium text-gray-900 dark:text-white">
                API Keys
              </h2>
            </div>
            <div className="space-y-4 p-4">
              <div>
                <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">
                  OpenAI API key
                </p>
                <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                  Stored on this device only. Overrides
                  your .env config.
                </p>
                <Input
                  id="openai-api-key"
                  className="mt-2"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="OpenAI API key"
                  value={settings.openAiApiKey || ""}
                  onChange={(e) =>
                    setSettings((s) => ({
                      ...s,
                      openAiApiKey: e.target.value,
                    }))
                  }
                />
              </div>

              {(
                <div>
                  <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">
                    OpenAI Base URL (optional)
                  </p>
                  <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                    Replace with a proxy URL if you don't want to use the
                    default.
                  </p>
                  <Input
                    id="openai-base-url"
                    className="mt-2"
                    placeholder="OpenAI Base URL"
                    value={settings.openAiBaseURL || ""}
                    onChange={(e) =>
                      setSettings((s) => ({
                        ...s,
                        openAiBaseURL: e.target.value,
                      }))
                    }
                  />
                </div>
              )}

              <div>
                <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">
                  Figma personal access token
                </p>
                <p className="mt-1 text-xs leading-5 text-gray-500 dark:text-zinc-400">
                  The supported local-tooling route for Figma imports. Used only
                  when rendering a Figma design URL and never sent with model
                  generation requests. Create a scoped PAT with{" "}
                  <code>file_content:read</code>; Figma MCP only accepts clients
                  in Figma's MCP Catalog.
                </p>
                <Input
                  id="figma-access-token"
                  className="mt-2"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Figma personal access token"
                  value={settings.figmaAccessToken || ""}
                  onChange={(event) =>
                    setSettings((current) => ({
                      ...current,
                      figmaAccessToken: event.target.value,
                    }))
                  }
                />
              </div>

              <div>
                <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">
                  Anthropic API key
                </p>
                <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                  Stored on this device only. Overrides
                  your .env config.
                </p>
                <Input
                  id="anthropic-api-key"
                  className="mt-2"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Anthropic API key"
                  value={settings.anthropicApiKey || ""}
                  onChange={(e) =>
                    setSettings((s) => ({
                      ...s,
                      anthropicApiKey: e.target.value,
                    }))
                  }
                />
              </div>

              <div>
                <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">
                  Gemini API key
                </p>
                <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                  Stored on this device only. Overrides
                  your .env config.
                </p>
                <Input
                  id="gemini-api-key"
                  className="mt-2"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="Gemini API key"
                  value={settings.geminiApiKey || ""}
                  onChange={(e) =>
                    setSettings((s) => ({
                      ...s,
                      geminiApiKey: e.target.value,
                    }))
                  }
                />
              </div>

              {(
                <div>
                  <p className="text-sm font-medium text-gray-700 dark:text-zinc-300">
                    Replicate API key
                  </p>
                  <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                    Stored on this device only. Overrides
                    your .env config for image generation and editing.
                  </p>
                  <Input
                    id="replicate-api-key"
                    className="mt-2"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="Replicate API key"
                    value={settings.replicateApiKey || ""}
                    onChange={(e) =>
                      setSettings((s) => ({
                        ...s,
                        replicateApiKey: e.target.value,
                      }))
                    }
                  />
                </div>
              )}

              <ProviderConnectionChecks
                settings={settings}
                catalog={catalog}
                selectedModels={selectedModels}
              />
            </div>
          </div>

          {/* OpenCode — a local service on this machine, like Copilot sign-in */}
          <div className="rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-800/60">
            <div className="border-b border-gray-100 px-4 py-3 dark:border-zinc-700">
              <h2 className="text-sm font-medium text-gray-900 dark:text-white">
                OpenCode (local service)
              </h2>
            </div>
            <div className="p-4">
              {opencodeKnownAvailable === true ? (
                <div className="flex items-start gap-2.5">
                  <BsCheckCircleFill className="mt-0.5 shrink-0 text-emerald-500" />
                  <div>
                    <p className="text-sm text-gray-700 dark:text-zinc-300">
                      Local OpenCode service found
                      {opencodeState.version
                        ? ` (v${opencodeState.version})`
                        : ""}
                      {opencodeKnownModelCount !== null
                        ? ` — ${opencodeKnownModelCount} free-pool vision model${opencodeKnownModelCount === 1 ? "" : "s"} available`
                        : ""}
                    </p>
                    <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                      shot2code can generate through your local OpenCode
                      service — no shot2code API key needed. Its models
                      appear under{" "}
                      <span className="notranslate" translate="no">
                        OpenCode
                      </span>{" "}
                      in Models above, discovered live from the service.
                      OpenCode lists its free-tier models as free for a
                      limited time, with daily request limits on some
                      models; see{" "}
                      <a
                        href="https://opencode.ai/docs/zen/"
                        className="text-violet-600 hover:text-violet-700 dark:text-violet-400 dark:hover:text-violet-300"
                        target="_blank"
                        rel="noreferrer"
                      >
                        opencode.ai/docs/zen
                      </a>
                      . OpenCode runs use shot2code&apos;s canonical tools
                      (files, search, images, preview) through a plugin
                      bridge, with the same settings gating as every other
                      provider.
                    </p>
                  </div>
                </div>
              ) : opencodeKnownAvailable === false ? (
                <p className="text-xs text-gray-500 dark:text-zinc-400">
                  No local OpenCode service found on this machine. Install{" "}
                  <a
                    href="https://opencode.ai"
                    className="text-violet-600 hover:text-violet-700 dark:text-violet-400 dark:hover:text-violet-300"
                    target="_blank"
                    rel="noreferrer"
                  >
                    OpenCode
                  </a>{" "}
                  and run it once so its background service registers, then
                  recheck capabilities below — or set{" "}
                  <code className="rounded bg-gray-100 px-1 dark:bg-zinc-700">
                    OPENCODE_BASE_URL
                  </code>{" "}
                  to point shot2code at a running{" "}
                  <code className="rounded bg-gray-100 px-1 dark:bg-zinc-700">
                    opencode serve
                  </code>
                  . When one is reachable, its free-pool vision models
                  appear under OpenCode in Models above. GitHub Copilot and
                  every other provider keep working exactly as before.
                </p>
              ) : (
                <p className="text-xs text-gray-500 dark:text-zinc-400">
                  Checking for a local OpenCode service…
                </p>
              )}

              <div className="mt-4 space-y-4 border-t border-gray-100 pt-4 dark:border-zinc-700">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <p className="text-sm text-gray-700 dark:text-zinc-300">
                      Allow OpenCode built-in shell &amp; file tools
                    </p>
                    <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                      Lets OpenCode variants also use the local service&apos;s
                      own shell and file-edit tools (`shell`, `edit`,
                      `write`) in the session&apos;s throwaway folder, on top
                      of shot2code&apos;s canonical tools. Shell runs commands
                      on this machine.
                    </p>
                  </div>
                  <Switch
                    id="opencode-builtin-tools"
                    checked={settings.agentBuiltinToolsEnabled ?? false}
                    onCheckedChange={(checked) =>
                      setSettings((current) => ({
                        ...current,
                        agentBuiltinToolsEnabled: checked,
                      }))
                    }
                    aria-label="Allow OpenCode built-in shell and file tools"
                  />
                </div>
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <p className="text-sm text-gray-700 dark:text-zinc-300">
                      Allow OpenCode built-in web fetch/search (unbounded)
                    </p>
                    <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                      Lets OpenCode variants use its own `webfetch`/`websearch`
                      built-ins, whose results reach the model uncapped and
                      unlabelled. Denied by default; shot2code&apos;s bounded
                      search and page reading are the safe path.
                    </p>
                  </div>
                  <Switch
                    id="opencode-builtin-web-fetch"
                    checked={settings.agentBuiltinWebFetchEnabled ?? false}
                    onCheckedChange={(checked) =>
                      setSettings((current) => ({
                        ...current,
                        agentBuiltinWebFetchEnabled: checked,
                      }))
                    }
                    aria-label="Allow OpenCode built-in web fetch and search"
                  />
                </div>
              </div>
            </div>
          </div>

          {/* Copilot SDK BYOK — an additive runtime, never a re-route */}
          <CopilotSdkByokSettings
            settings={byokSettings}
            onChange={(update) =>
              setSettings((s) => ({
                ...s,
                copilotSdkByok: update(
                  s.copilotSdkByok ?? DEFAULT_COPILOT_SDK_BYOK_SETTINGS
                ),
              }))
            }
            mcpServers={mcpServers}
            selectedModels={selectedModels}
          />

          {/* MCP servers — Copilot and Copilot SDK BYOK runs only */}
          <McpServersSettings
            servers={mcpServers}
            onChange={(update) =>
              setSettings((s) => ({ ...s, mcpServers: update(s.mcpServers ?? []) }))
            }
            copilotSdkByok={byokSettings}
            scopeNote={mcpScopeNote}
          />

          <SkillLibrary />

          {/* Provider-neutral web search — one canonical tool for every model */}
          <WebSearchSettings
            settings={webSearchSettings}
            onChange={(update) =>
              setSettings((s) => ({
                ...s,
                webSearch: update(s.webSearch ?? DEFAULT_WEB_SEARCH_SETTINGS),
              }))
            }
            copilotBuiltInEnabled={settings.copilotWebSearchEnabled}
          />

          <div className="rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-800/60">
            <div className="border-b border-gray-100 px-4 py-3 dark:border-zinc-700">
              <h2 className="text-sm font-medium text-gray-900 dark:text-white">
                Copilot web research
              </h2>
            </div>
            <div className="flex items-start justify-between gap-4 p-4">
              <div>
                <p className="text-sm text-gray-700 dark:text-zinc-300">
                  Allow web search
                </p>
                <p className="mt-1 max-w-2xl text-xs leading-5 text-gray-500 dark:text-zinc-400">
                  Lets GitHub Copilot and Copilot SDK BYOK options use Copilot's
                  own built-in search, which needs a Copilot entitlement and is
                  not available to OpenAI, Anthropic or Gemini options. Search
                  queries leave this device. Shell access and unrestricted
                  computer files remain disabled.
                </p>
                {canonicalWebSearchActive && (
                  <p
                    data-testid="copilot-web-search-superseded"
                    className="mt-1 max-w-2xl text-xs leading-5 text-amber-700 dark:text-amber-300"
                  >
                    Web search (all models) is configured above, so that
                    canonical tool is used instead of this one. Only one search
                    tool is enabled per session.
                  </p>
                )}
              </div>
              <Switch
                id="copilot-web-search"
                checked={settings.copilotWebSearchEnabled}
                onCheckedChange={(checked) =>
                  setSettings((current) => ({
                    ...current,
                    copilotWebSearchEnabled: checked,
                  }))
                }
                aria-label="Allow Copilot web search"
              />
            </div>

            <div className="mt-4 flex items-start justify-between gap-4 border-t border-gray-100 pt-4 dark:border-zinc-700">
              <div>
                <p className="text-sm text-gray-700 dark:text-zinc-300">
                  Allow agent built-in shell &amp; file tools
                </p>
                <p className="mt-1 max-w-2xl text-xs leading-5 text-gray-500 dark:text-zinc-400">
                  Lets Copilot and OpenCode variants also use their runtimes&apos;
                  own shell and file-edit tools, on top of shot2code&apos;s
                  canonical tools. Shell runs commands on this machine, and
                  built-in file edits happen on disk outside shot2code&apos;s
                  preview and history — prefer create_file/edit_file for
                  previewed results. OpenCode edits stay in its throwaway
                  session folder.
                </p>
              </div>
              <Switch
                id="agent-builtin-tools"
                checked={settings.agentBuiltinToolsEnabled ?? false}
                onCheckedChange={(checked) =>
                  setSettings((current) => ({
                    ...current,
                    agentBuiltinToolsEnabled: checked,
                  }))
                }
                aria-label="Allow agent built-in shell and file tools"
              />
            </div>

            <div className="mt-4 flex items-start justify-between gap-4">
              <div>
                <p className="text-sm text-gray-700 dark:text-zinc-300">
                  Allow built-in web page fetching (unbounded)
                </p>
                <p className="mt-1 max-w-2xl text-xs leading-5 text-gray-500 dark:text-zinc-400">
                  Lets Copilot (<code className="font-mono">web_fetch</code>)
                  and OpenCode (<code className="font-mono">webfetch</code>)
                  fetch whole pages straight into the model&apos;s context:
                  no size cap, no untrusted-content label, no per-run budget,
                  and any host the runtime can reach. Denied by default —
                  shot2code&apos;s bounded page reading below is the safe path.
                </p>
              </div>
              <Switch
                id="agent-builtin-web-fetch"
                checked={settings.agentBuiltinWebFetchEnabled ?? false}
                onCheckedChange={(checked) =>
                  setSettings((current) => ({
                    ...current,
                    agentBuiltinWebFetchEnabled: checked,
                  }))
                }
                aria-label="Allow built-in web page fetching"
              />
            </div>

            {/* The runtime-owned built-in stays blocked by default. The
                canonical page reader above is the safe replacement because
                shot2code sees and bounds its result before a model does. */}
            <div
              data-testid="copilot-web-fetch-unavailable"
              className="mt-4 border-t border-gray-100 pt-4 dark:border-zinc-700"
            >
              <p className="text-sm text-gray-700 dark:text-zinc-300">
                Copilot&apos;s built-in page fetching stays blocked by default
              </p>
              <p className="mt-1 max-w-2xl text-xs leading-5 text-gray-500 dark:text-zinc-400">
                Copilot's runtime also has a built-in{" "}
                <code className="font-mono">web_fetch</code> tool that opens a
                URL and returns the whole page. shot2code still does not offer
                that built-in:
                the Copilot SDK hands a built-in's result straight to the model
                and only tells the app afterwards, so there is no point at
                which shot2code could cap that text, mark it as untrusted, or
                count it against a budget. An entire third-party page would
                enter the model's context unchecked.
              </p>
              <p className="mt-1 max-w-2xl text-xs leading-5 text-gray-500 dark:text-zinc-400">
                Use <strong>Bounded page reading</strong> under Web research
                (all models) above when search snippets are not enough.
                shot2code performs that request itself, validates the public
                address and redirects, strips active HTML, caps bytes and text,
                labels the result untrusted and counts it against separate
                per-turn and per-generation budgets. Any URL the Copilot
                runtime asks to open through its built-in remains denied
                unless you explicitly enable the unbounded switch above.
              </p>
            </div>
          </div>

          {/* Image Generation */}
          <ImageGenerationSettings
            settings={imageGenerationSettings}
            enabled={settings.isImageGenerationEnabled}
            replicateApiKey={settings.replicateApiKey ?? ""}
            onEnabledChange={(checked) =>
              setSettings((s) => ({ ...s, isImageGenerationEnabled: checked }))
            }
            onChange={(update) =>
              setSettings((current) => ({
                ...current,
                imageGeneration: update(
                  normalizeImageGenerationSettings(current.imageGeneration)
                ),
              }))
            }
          />

          {/* Free image search — keyless, and independent of the block above */}
          <FreeImageSearchSettings
            settings={freeImageSearchSettings}
            hasPaidImageProvider={hasPaidImageProvider}
            onChange={(update) =>
              setSettings((current) => ({
                ...current,
                freeImageSearch: update(
                  normalizeFreeImageSearchSettings(current.freeImageSearch)
                ),
              }))
            }
          />

          {/* Iconify SVG search — fixed-origin, sanitized and separately gated */}
          <IconSearchSettings
            settings={iconSearchSettings}
            onChange={(update) =>
              setSettings((current) => ({
                ...current,
                iconSearch: update(
                  normalizeIconSearchSettings(current.iconSearch)
                ),
              }))
            }
          />

          {/* Screenshot Preview (agent self-verification) */}
          <div className="rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-800/60">
            <div className="border-b border-gray-100 px-4 py-3 dark:border-zinc-700">
              <h2 className="text-sm font-medium text-gray-900 dark:text-white">
                Screenshot Preview
              </h2>
            </div>
            <div className="p-4">
              {screenshotPreviewAvailable === false ? (
                <div
                  data-testid="screenshot-preview-unavailable"
                  data-runtime={previewHelp.runtime}
                  className="flex items-start gap-2.5 rounded-md border border-amber-300 bg-amber-50 p-3 dark:border-amber-700/60 dark:bg-amber-900/20"
                >
                  <BsExclamationTriangleFill className="mt-0.5 shrink-0 text-amber-500" />
                  <div className="min-w-0">
                    <p className="text-sm font-medium text-amber-800 dark:text-amber-200">
                      {previewHelp.title}
                    </p>
                    <p className="mt-1 text-xs leading-5 text-amber-700 dark:text-amber-300">
                      {previewHelp.body}
                    </p>
                    {previewHelp.command && (
                      <code className="mt-1.5 block overflow-x-auto whitespace-pre rounded bg-amber-100 px-2 py-1 font-mono text-xs text-amber-900 dark:bg-amber-900/40 dark:text-amber-100">
                        {previewHelp.command}
                      </code>
                    )}
                    <p className="mt-1.5 text-xs leading-5 text-amber-700 dark:text-amber-300">
                      {previewHelp.followUp}
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void recheckCapabilities()}
                        disabled={isCheckingCapabilities}
                        data-testid="screenshot-preview-recheck"
                        className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-amber-300 px-3 py-2 text-xs font-medium text-amber-900 transition-colors hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 disabled:cursor-wait disabled:opacity-60 dark:border-amber-700/60 dark:text-amber-100 dark:hover:bg-amber-900/40"
                      >
                        <LuRefreshCw
                          aria-hidden="true"
                          className={`h-3.5 w-3.5 ${
                            isCheckingCapabilities ? "animate-spin" : ""
                          }`}
                        />
                        {isCheckingCapabilities ? "Checking…" : "Check again"}
                      </button>
                      {previewHelp.showLogAction && (
                        <button
                          type="button"
                          onClick={() =>
                            void window.__SHOT2CODE_APP__?.openLogs()
                          }
                          data-testid="screenshot-preview-open-logs"
                          className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-lg border border-amber-300 px-3 py-2 text-xs font-medium text-amber-900 transition-colors hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500 dark:border-amber-700/60 dark:text-amber-100 dark:hover:bg-amber-900/40"
                        >
                          <LuFolderOpen
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                          />
                          Open diagnostic log
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ) : screenshotPreviewAvailable === true ? (
                <div className="flex items-start gap-2.5">
                  <BsCheckCircleFill className="mt-0.5 shrink-0 text-emerald-500" />
                  <div>
                    <p className="text-sm text-gray-700 dark:text-zinc-300">
                      Available
                    </p>
                    <p className="mt-1 text-xs text-gray-500 dark:text-zinc-400">
                      The agent renders your generated page in a headless browser
                      to visually check its work and fix layout issues.
                    </p>
                  </div>
                </div>
              ) : (
                <p className="text-xs text-gray-500 dark:text-zinc-400">
                  Checking backend capabilities…
                </p>
              )}
            </div>
          </div>

          {/* Screenshot by URL */}
          <div className="rounded-lg border border-gray-200 bg-white dark:border-zinc-700 dark:bg-zinc-800/60">
            <div className="border-b border-gray-100 px-4 py-3 dark:border-zinc-700">
              <h2 className="text-sm font-medium text-gray-900 dark:text-white">
                Screenshot by URL
              </h2>
            </div>
            <div className="p-4">
              <p className="text-xs text-gray-500 dark:text-zinc-400">
                If you want to use URLs directly instead of taking the screenshot
                yourself, add a ScreenshotOne API key.{" "}
                <a
                  href="https://screenshotone.com?via=screenshot-to-code"
                  className="text-violet-600 hover:text-violet-700 dark:text-violet-400 dark:hover:text-violet-300"
                  target="_blank"
                >
                  Get 100 screenshots/mo for free.
                </a>
              </p>
              <Input
                id="screenshot-one-api-key"
                className="mt-3"
                type="password"
                autoComplete="off"
                spellCheck={false}
                placeholder="ScreenshotOne API key"
                value={settings.screenshotOneApiKey || ""}
                onChange={(e) =>
                  setSettings((s) => ({
                    ...s,
                    screenshotOneApiKey: e.target.value,
                  }))
                }
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default SettingsTab;
