/**
 * What the backend reported about the local OpenCode service.
 *
 * Mirrors the Copilot sign-in state handling: `null` means "not yet known"
 * (still checking, or the response carried no OpenCode fields), and the
 * Settings card must never invent a status the backend did not send. The
 * model *list* itself comes from the catalog; this only carries the probe
 * result (availability, version, offerable-model count) that the
 * capabilities endpoints report.
 */
export interface OpencodeCapabilityState {
  available: boolean | null;
  version: string | null;
  modelCount: number | null;
}

export const UNKNOWN_OPENCODE_CAPABILITY_STATE: OpencodeCapabilityState = {
  available: null,
  version: null,
  modelCount: null,
};

/** Read the additive `opencode*` fields off a capabilities payload. */
export function parseOpencodeCapabilityState(
  data: unknown
): OpencodeCapabilityState {
  if (typeof data !== "object" || data === null) {
    return UNKNOWN_OPENCODE_CAPABILITY_STATE;
  }
  const payload = data as Record<string, unknown>;
  const models = Array.isArray(payload.opencode_models)
    ? payload.opencode_models
    : null;
  return {
    available:
      typeof payload.opencode === "boolean" ? payload.opencode : null,
    version:
      typeof payload.opencode_version === "string" &&
      payload.opencode_version.trim().length > 0
        ? payload.opencode_version.trim()
        : null,
    modelCount: models ? models.length : null,
  };
}
