import {
  parseOpencodeCapabilityState,
  UNKNOWN_OPENCODE_CAPABILITY_STATE,
} from "./opencode-status";

describe("parseOpencodeCapabilityState", () => {
  it("reads availability, version and model count from capabilities", () => {
    expect(
      parseOpencodeCapabilityState({
        opencode: true,
        opencode_version: "2.4.4",
        opencode_models: [{ id: "a-free", vision: true }, { id: "b-free", vision: true }],
      })
    ).toEqual({ available: true, version: "2.4.4", modelCount: 2 });
  });

  it("reports a missing service without inventing a version or count", () => {
    expect(
      parseOpencodeCapabilityState({
        opencode: false,
        opencode_version: null,
        opencode_models: [],
      })
    ).toEqual({ available: false, version: null, modelCount: 0 });
  });

  it("stays unknown when the payload carries no OpenCode fields", () => {
    // Older capabilities responses (and the Copilot-only POST) have none.
    expect(parseOpencodeCapabilityState({ copilot: true })).toEqual(
      UNKNOWN_OPENCODE_CAPABILITY_STATE
    );
    expect(parseOpencodeCapabilityState(null)).toEqual(
      UNKNOWN_OPENCODE_CAPABILITY_STATE
    );
    expect(parseOpencodeCapabilityState("nope")).toEqual(
      UNKNOWN_OPENCODE_CAPABILITY_STATE
    );
  });

  it("ignores malformed fields instead of coercing them", () => {
    expect(
      parseOpencodeCapabilityState({
        opencode: "yes",
        opencode_version: 42,
        opencode_models: "two",
      })
    ).toEqual(UNKNOWN_OPENCODE_CAPABILITY_STATE);
  });
});
