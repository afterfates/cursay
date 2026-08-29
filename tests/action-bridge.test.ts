import { describe, expect, it } from "vitest";
import { parsePushToTalkBridgeEvent } from "../electron/services/ActionBridge";

describe("push-to-talk bridge event", () => {
  it("accepts a fresh function-key event and preserves the captured target", () => {
    expect(parsePushToTalkBridgeEvent({
      type: "functionKey",
      state: "down",
      targetBundleId: "com.openai.codex",
      targetContextId: "123e4567-e89b-42d3-a456-426614174000",
      timestampMs: 10_000,
    }, 12_000)).toEqual({
      state: "down",
      targetBundleId: "com.openai.codex",
      targetContextId: "123e4567-e89b-42d3-a456-426614174000",
      timestampMs: 10_000,
    });
  });

  it("rejects stale or malformed helper events", () => {
    expect(parsePushToTalkBridgeEvent({
      type: "functionKey",
      state: "down",
      targetContextId: null,
      timestampMs: 1_000,
    }, 7_001)).toBeNull();
    expect(parsePushToTalkBridgeEvent({
      type: "functionKey",
      state: "pressed",
      targetContextId: null,
      timestampMs: 10_000,
    }, 10_000)).toBeNull();
    expect(parsePushToTalkBridgeEvent({
      type: "functionKey",
      state: "down",
      targetContextId: "not-a-context",
      timestampMs: 10_000,
    }, 10_000)).toBeNull();
  });
});
