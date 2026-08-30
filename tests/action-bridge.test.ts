import { describe, expect, it } from "vitest";
import {
  parsePushToTalkBridgeEvent,
  parseTargetBindingBridgeEvent,
} from "../electron/services/ActionBridge";

describe("push-to-talk bridge event", () => {
  it("accepts a fresh function-key event and preserves the captured target", () => {
    expect(parsePushToTalkBridgeEvent({
      type: "functionKey",
      state: "down",
      targetBundleId: "com.openai.codex",
      targetContextId: "123e4567-e89b-42d3-a456-426614174000",
      targetDisplayName: "Codex",
      targetBundlePath: "/Applications/Codex.app",
      targetBinding: "foreground",
      timestampMs: 10_000,
    }, 12_000)).toEqual({
      state: "down",
      targetBundleId: "com.openai.codex",
      targetContextId: "123e4567-e89b-42d3-a456-426614174000",
      targetDisplayName: "Codex",
      targetBundlePath: "/Applications/Codex.app",
      targetBinding: "foreground",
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
    expect(parsePushToTalkBridgeEvent({
      type: "functionKey",
      state: "down",
      targetContextId: "123e4567-e89b-42d3-a456-426614174000",
      targetBundlePath: "../../unexpected.app",
      timestampMs: 10_000,
    }, 10_000)).toBeNull();
  });
});

describe("target-binding bridge event", () => {
  it("accepts a fresh state transition for the captured context", () => {
    expect(parseTargetBindingBridgeEvent({
      type: "targetBinding",
      targetContextId: "123e4567-e89b-42d3-a456-426614174000",
      binding: "background",
      reason: null,
      timestampMs: 10_000,
    }, 10_100)).toEqual({
      targetContextId: "123e4567-e89b-42d3-a456-426614174000",
      binding: "background",
      reason: null,
      timestampMs: 10_000,
    });
  });

  it("requires a reason for invalid and rejects stale contexts", () => {
    expect(parseTargetBindingBridgeEvent({
      type: "targetBinding",
      targetContextId: "123e4567-e89b-42d3-a456-426614174000",
      binding: "invalid",
      timestampMs: 10_000,
    }, 10_000)).toBeNull();
    expect(parseTargetBindingBridgeEvent({
      type: "targetBinding",
      targetContextId: "123e4567-e89b-42d3-a456-426614174000",
      binding: "invalid",
      reason: "process-terminated",
      timestampMs: 1_000,
    }, 7_000)).toBeNull();
  });
});
