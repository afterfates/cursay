import { describe, expect, it } from "vitest";
import { CaptureStateMachine } from "../shared/capture-state";

describe("CaptureStateMachine", () => {
  it("uses one session for Fn tap-to-lock and the next tap stops it", () => {
    const machine = new CaptureStateMachine();
    const started = machine.handlePushToTalk({
      state: "down",
      targetMode: "pinned",
      targetBundleId: "com.openai.codex",
      targetContextId: "target-1",
      timestampMs: 1_000,
    });
    expect(started.state).toMatchObject({
      sessionId: 1,
      phase: "starting",
      mode: "fn-hold",
      targetMode: "pinned",
      targetBundleId: "com.openai.codex",
      targetContextId: "target-1",
    });

    machine.acceptLifecycle({ sessionId: 1, status: "active" });
    const locked = machine.handlePushToTalk({
      state: "up",
      targetMode: "pinned",
      targetBundleId: "com.openai.codex",
      targetContextId: "target-1",
      timestampMs: 1_100,
    });
    expect(locked.state).toMatchObject({ phase: "active", mode: "fn-continuous" });

    machine.handlePushToTalk({
      state: "down",
      targetMode: "pinned",
      targetBundleId: "com.openai.codex",
      targetContextId: "target-1",
      timestampMs: 2_000,
    });
    const stopping = machine.handlePushToTalk({
      state: "up",
      targetMode: "pinned",
      targetBundleId: "com.openai.codex",
      targetContextId: "target-1",
      timestampMs: 2_080,
    });
    expect(stopping.state).toMatchObject({
      sessionId: 1,
      phase: "stopping",
      targetContextId: "target-1",
    });

    const stopped = machine.acceptLifecycle({ sessionId: 1, status: "stopped" });
    expect(stopped.state).toMatchObject({
      phase: "idle",
      mode: null,
      targetBundleId: null,
      targetContextId: null,
    });
  });

  it("stops a held Fn session on release even while start is still completing", () => {
    const machine = new CaptureStateMachine();
    machine.handlePushToTalk({
      state: "down",
      targetMode: "live",
      targetBundleId: null,
      targetContextId: null,
      timestampMs: 1_000,
    });
    const stopping = machine.handlePushToTalk({
      state: "up",
      targetMode: "live",
      targetBundleId: null,
      targetContextId: null,
      timestampMs: 1_800,
    });
    expect(stopping.state.phase).toBe("stopping");

    const staleActive = machine.acceptLifecycle({ sessionId: 1, status: "active" });
    expect(staleActive.changed).toBe(false);
    expect(staleActive.state.phase).toBe("stopping");
  });

  it("resets Fn ownership when manual stop is requested", () => {
    const machine = new CaptureStateMachine();
    machine.handlePushToTalk({ state: "down", targetMode: "live", targetBundleId: null, targetContextId: null, timestampMs: 1_000 });
    machine.handlePushToTalk({ state: "up", targetMode: "live", targetBundleId: null, targetContextId: null, timestampMs: 1_100 });
    const stopping = machine.request("stop");
    expect(stopping.state.phase).toBe("stopping");
    machine.acceptLifecycle({ sessionId: 1, status: "stopped" });

    const strayRelease = machine.handlePushToTalk({
      state: "up",
      targetMode: "live",
      targetBundleId: null,
      targetContextId: null,
      timestampMs: 2_000,
    });
    expect(strayRelease.changed).toBe(false);
    expect(strayRelease.state.phase).toBe("idle");
  });

  it("ignores lifecycle completions from an older session", () => {
    const machine = new CaptureStateMachine();
    machine.request("start");
    machine.acceptLifecycle({ sessionId: 1, status: "error", error: "first failed" });
    machine.acceptLifecycle({ sessionId: 1, status: "stopped" });
    const second = machine.request("start");
    expect(second.state).toMatchObject({ sessionId: 2, phase: "starting", error: null });

    const staleStop = machine.acceptLifecycle({ sessionId: 1, status: "stopped" });
    expect(staleStop.changed).toBe(false);
    expect(staleStop.state).toMatchObject({ sessionId: 2, phase: "starting" });
  });

  it("keeps a fatal error visible after local resources finish stopping", () => {
    const machine = new CaptureStateMachine();
    machine.request("start");
    machine.acceptLifecycle({ sessionId: 1, status: "active" });
    const recovering = machine.fail("transport failed");
    expect(recovering.state).toMatchObject({
      phase: "stopping",
      mode: "manual",
      targetMode: "configured",
      error: "transport failed",
    });
    const refusedRestart = machine.request("start");
    expect(refusedRestart.changed).toBe(false);
    expect(refusedRestart.state.sessionId).toBe(1);

    const cleaned = machine.acceptLifecycle({ sessionId: 1, status: "stopped" });
    expect(cleaned.state).toMatchObject({
      phase: "error",
      mode: null,
      targetBundleId: null,
      error: "transport failed",
    });
  });
});
