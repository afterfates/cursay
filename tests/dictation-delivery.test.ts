import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeWebSocket, sockets } from "./support/fake-websocket";
import { CaptureCoordinator } from "../electron/services/CaptureCoordinator";
import { VoiceController } from "../electron/services/VoiceController";
import type { SettingsStore } from "../electron/services/SettingsStore";
import { POST_EDIT_TIMEOUT_MS, PostEditTimeoutError, type CodexAuthBroker } from "../electron/services/CodexAuthBroker";
import type { ActionBridge, CapturedField } from "../electron/services/ActionBridge";
import type { PostEditOptions } from "../shared/post-edit";
import { DEFAULT_SETTINGS, type CaptureMode, type DictationPrepareRequest, type SettingsPatch } from "../shared/contracts";

const ipcRenderer = vi.hoisted(() => ({ invoke: vi.fn(), send: vi.fn() }));
vi.mock("electron", () => ({ ipcRenderer }));
import { RendererDictationTransport } from "../electron/RendererDictationTransport";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function flushPromises() {
  for (let index = 0; index < 60; index += 1) await Promise.resolve();
}

const first: CapturedField = { targetBundleId: "com.apple.TextEdit", targetContextId: "123e4567-e89b-42d3-a456-426614174000" };
const second: CapturedField = { targetBundleId: "com.openai.codex", targetContextId: "123e4567-e89b-42d3-a456-426614174001" };
const cleanup: Array<() => Promise<void>> = [];

async function setup(targetMode: "live" | "pinned" | "configured" = "live", mode: CaptureMode = "fn-hold", postEditEnabled = false) {
  const refinement = deferred<string>();
  const refining = deferred<AbortSignal>();
  let settingsValue = { ...structuredClone(DEFAULT_SETTINGS), postEditEnabled };
  const settings = {
    get: () => structuredClone(settingsValue),
    patch: async (patch: SettingsPatch) => (settingsValue = { ...settingsValue, ...patch } as typeof settingsValue),
  };
  const auth = Object.assign(new EventEmitter(), {
    getToken: async () => "test-token",
    postEdit: vi.fn((_text: string, _options: PostEditOptions, signal: AbortSignal) => {
      refining.resolve(signal);
      // The controller must also reject a late response from an uncooperative provider.
      return refinement.promise;
    }),
    dispose: async () => undefined,
  });
  const fields = new Map([[first.targetContextId, "직접 입력한 메모\n"], [second.targetContextId, "다른 필드의 기존 문장\n"]]);
  const state = { focused: first, locked: null as string | null };
  const actions = Object.assign(new EventEmitter(), {
    captureRefinementTarget: vi.fn(async () => ({ ...state.focused })),
    insertText: vi.fn(async (text: string, _targets: string[], context?: string, _mode?: string) => {
      const id = context ?? state.focused.targetContextId;
      fields.set(id, (fields.get(id) ?? "") + text);
    }),
    beginRefinement: vi.fn(async (target: CapturedField) => {
      state.locked = target.targetContextId;
      return fields.get(target.targetContextId)!;
    }),
    applyRefinement: vi.fn(async (target: CapturedField, expected: string, text: string) => {
      if (state.locked !== target.targetContextId || fields.get(target.targetContextId) !== expected) {
        throw new Error("The field changed while refining. Your changes were kept.");
      }
      fields.set(target.targetContextId, text);
    }),
    endRefinement: vi.fn(async (target: CapturedField) => {
      if (state.locked === target.targetContextId) state.locked = null;
    }),
    releaseTarget: vi.fn(async (_context: string) => undefined),
    dispose: async () => undefined,
  });
  const controller = new VoiceController(settings as unknown as SettingsStore, auth as unknown as CodexAuthBroker, actions as unknown as ActionBridge);
  ipcRenderer.invoke.mockImplementation((channel: string, request: DictationPrepareRequest) => {
    if (channel === "voice:prepare-dictation") return controller.prepareDictation(request);
    if (channel === "voice:dictation-started") return controller.markDictationStarted();
    if (channel === "voice:stop") return controller.stop();
    if (channel === "voice:finish-dictation") return controller.finishDictation();
    throw new Error(`Unexpected IPC: ${channel}`);
  });
  ipcRenderer.send.mockImplementation((channel: string, event: unknown) => {
    if (channel === "voice:dictation-event") void controller.acceptDictationEvent(event);
  });
  const coordinator = new CaptureCoordinator();
  coordinator.on("state", (state) => {
    controller.setCaptureState(state);
    if (state.phase === "stopping" && !state.error) controller.prepareToFinish();
  });
  const event = { targetMode: targetMode === "pinned" ? "pinned" as const : "live" as const,
    targetBundleId: targetMode === "pinned" ? first.targetBundleId : null,
    targetContextId: targetMode === "pinned" ? first.targetContextId : null };
  if (mode === "manual") coordinator.request("start");
  else {
    coordinator.handlePushToTalk({ ...event, state: "down", timestampMs: 1_000 });
    if (mode === "fn-continuous") coordinator.handlePushToTalk({ ...event, state: "up", timestampMs: 1_100 });
  }
  const tap = () => coordinator.handlePushToTalk({ ...event, state: "up", timestampMs: 1_100 });
  const transport = new RendererDictationTransport();
  cleanup.push(async () => { transport.dispose(); await controller.dispose(); });
  const starting = transport.start({ sampleRate: 48_000, targetMode,
    targetBundleId: targetMode === "pinned" ? first.targetBundleId : undefined,
    targetContextId: targetMode === "pinned" ? first.targetContextId : undefined });
  await flushPromises();
  const socket = sockets[0]!;
  socket.open();
  socket.message({ type: "session.started", session: { session_id: "delivery-test", status: "active", config: { provider_mode: "streaming_sse", transcript_delivery_mode: "segment" } } });
  await starting;
  const startFinishing = () => {
    coordinator.request("stop");
    return transport.stop();
  };
  const closeServer = async () => {
    await flushPromises();
    socket.message({ type: "session.updated", session: { status: "closed" } });
    await flushPromises();
  };
  return { transport, controller, coordinator, tap, socket, actions, auth, refinement, refining, state, fields, startFinishing, closeServer };
}

function segment(socket: FakeWebSocket, text: string, sequence = 1, utterance = "utterance") {
  socket.message({ type: "transcript.segment", sequence_no: sequence, utterance_id: utterance, revision: sequence, text });
}
function final(socket: FakeWebSocket, text: string, sequence = 3, utterance = "utterance") {
  socket.message({ type: "transcript.final", sequence_no: sequence, utterance_id: utterance, revision: sequence, text });
}

describe("Fn hold refinement and live input modes", () => {
  beforeEach(() => {
    sockets.length = 0;
    ipcRenderer.invoke.mockReset();
    ipcRenderer.send.mockReset();
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(async () => {
    for (const dispose of cleanup.splice(0)) await dispose();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("buffers held speech, refines only this recording, and inserts once at the release-time target", async () => {
    const c = await setup();
    segment(c.socket, "안녕하새요");
    final(c.socket, "안녕하세요");
    segment(c.socket, "다음 문장", 4, "next");
    await flushPromises();
    expect(c.actions.insertText).not.toHaveBeenCalled();
    expect(c.auth.postEdit).not.toHaveBeenCalled();
    expect(c.actions.beginRefinement).not.toHaveBeenCalled();
    c.state.focused = second;
    const stopped = c.startFinishing();
    c.state.focused = first;
    final(c.socket, "다음 문장 마지막 말", 5, "next");
    await c.closeServer();
    await c.refining.promise;
    expect(c.auth.postEdit).toHaveBeenCalledTimes(1);
    expect(c.auth.postEdit.mock.calls[0]?.[0]).toBe("안녕하세요 다음 문장 마지막 말");
    expect(c.actions.insertText).not.toHaveBeenCalled();
    c.refinement.resolve("안녕하세요. 다음 문장 마지막 말.");
    await stopped;
    expect(c.actions.insertText).toHaveBeenCalledExactlyOnceWith("안녕하세요. 다음 문장 마지막 말.", [second.targetBundleId], second.targetContextId, "pinned");
    expect(c.fields.get(first.targetContextId)).toBe("직접 입력한 메모\n");
    expect(c.fields.get(second.targetContextId)).toBe("다른 필드의 기존 문장\n안녕하세요. 다음 문장 마지막 말.");
    expect(c.actions.beginRefinement).not.toHaveBeenCalled();
    expect(c.actions.applyRefinement).not.toHaveBeenCalled();
    expect(c.actions.releaseTarget).toHaveBeenCalledExactlyOnceWith(second.targetContextId);
  });

  it.each([
    ["live", "fn-continuous"], ["pinned", "fn-continuous"],
    ["pinned", "fn-hold"], ["configured", "manual"],
  ] as const)("streams %s/%s without refinement even with the legacy toggle on", async (target, mode) => {
    const c = await setup(target, mode, true);
    segment(c.socket, "말하는 동안");
    await flushPromises();
    expect(c.actions.insertText.mock.calls[0]?.[0]).toBe("말하는 동안");
    segment(c.socket, "말하는 동안 계속 입력", 2);
    final(c.socket, "말하는 동안 계속 입력");
    await flushPromises();
    const stopped = c.startFinishing();
    await c.closeServer();
    await stopped;
    expect(c.fields.get(first.targetContextId)).toBe("직접 입력한 메모\n말하는 동안 계속 입력 ");
    expect(c.auth.postEdit).not.toHaveBeenCalled();
    expect(c.actions.captureRefinementTarget).not.toHaveBeenCalled();
    expect(c.actions.applyRefinement).not.toHaveBeenCalled();
  });

  it("flushes provisional speech exactly once when a short Fn tap becomes continuous", async () => {
    const c = await setup();
    segment(c.socket, "첫 문장");
    await flushPromises();
    expect(c.actions.insertText).not.toHaveBeenCalled();
    c.tap();
    segment(c.socket, "첫 문장 추가", 2);
    final(c.socket, "첫 문장 추가");
    await flushPromises();
    const stopped = c.startFinishing();
    await c.closeServer();
    await stopped;
    expect(c.fields.get(first.targetContextId)).toBe("직접 입력한 메모\n첫 문장 추가 ");
    expect(c.auth.postEdit).not.toHaveBeenCalled();
  });

  it("orders a transcript queued immediately before tap classification without duplicate delivery", async () => {
    const c = await setup();
    segment(c.socket, "앞 문장");
    await flushPromises();
    segment(c.socket, "앞 문장 뒷 문장", 2);
    c.tap();
    await flushPromises();
    final(c.socket, "앞 문장 뒷 문장");
    const stopped = c.startFinishing();
    await c.closeServer();
    await stopped;
    expect(c.fields.get(first.targetContextId)).toBe("직접 입력한 메모\n앞 문장 뒷 문장 ");
    expect(c.auth.postEdit).not.toHaveBeenCalled();
  });

  it("inserts unchanged model output because held transcription was never typed", async () => {
    const c = await setup();
    final(c.socket, "수정할 필요 없는 문장.");
    const stopped = c.startFinishing();
    await c.closeServer();
    await c.refining.promise;
    c.refinement.resolve("수정할 필요 없는 문장.");
    await stopped;
    expect(c.actions.insertText).toHaveBeenCalledTimes(1);
    expect(c.fields.get(first.targetContextId)).toBe("직접 입력한 메모\n수정할 필요 없는 문장.");
    expect(c.controller.getSnapshot().lastRefinement?.outcome).toBe("succeeded");
  });

  it("does not refine existing text when the held recording contains no speech", async () => {
    const c = await setup();
    const stopped = c.startFinishing();
    await c.closeServer();
    await stopped;
    expect(c.auth.postEdit).not.toHaveBeenCalled();
    expect(c.actions.beginRefinement).not.toHaveBeenCalled();
    expect(c.actions.insertText).not.toHaveBeenCalled();
    expect(c.controller.getSnapshot().lastRefinement?.outcome).toBe("empty");
  });

  it("uses revised final text and suppresses duplicate finals", async () => {
    const c = await setup();
    segment(c.socket, "틀린 문장");
    final(c.socket, "바뀐 최종 문장");
    final(c.socket, "바뀐 최종 문장");
    const stopped = c.startFinishing();
    await c.closeServer();
    await c.refining.promise;
    expect(c.auth.postEdit.mock.calls[0]?.[0]).toBe("바뀐 최종 문장");
    c.refinement.resolve("바뀐 최종 문장.");
    await stopped;
    expect(c.actions.insertText).toHaveBeenCalledTimes(1);
  });

  it("retains speech across transport session boundaries with reused utterance IDs", async () => {
    const c = await setup();
    final(c.socket, "첫 연결에서 말한 내용");
    await flushPromises();
    await c.controller.acceptDictationEvent({ type: "session.started", session: { session_id: "second", status: "active", config: { transcript_delivery_mode: "segment", provider_mode: "streaming_sse" } } });
    final(c.socket, "두 번째 연결의 내용");
    const stopped = c.startFinishing();
    await c.closeServer();
    await c.refining.promise;
    expect(c.auth.postEdit.mock.calls[0]?.[0]).toBe("첫 연결에서 말한 내용 두 번째 연결의 내용");
    c.refinement.resolve("첫 연결에서 말한 내용. 두 번째 연결의 내용.");
    await stopped;
  });

  it("passes spoken command phrases to the model as text without executing them", async () => {
    const c = await setup();
    final(c.socket, "오케이 오픈AI 전송");
    const stopped = c.startFinishing();
    await c.closeServer();
    await c.refining.promise;
    expect(c.auth.postEdit.mock.calls[0]?.[0]).toBe("오케이 오픈AI 전송");
    expect(c.controller.getSnapshot().commandLog).toEqual([]);
    c.refinement.resolve("오케이 오픈AI 전송");
    await stopped;
  });

  it("uses options saved during recording and does not alter requests already running", async () => {
    const c = await setup();
    segment(c.socket, "새로 말한 문장");
    await c.controller.updateSettings({ postEditPrompt: "군더더기를 제거하세요.", postEditModel: "custom-model", postEditReasoningEffort: "default" });
    const stopped = c.startFinishing();
    await c.closeServer();
    await c.refining.promise;
    await c.controller.updateSettings({ postEditPrompt: "다음 요청의 프롬프트" });
    expect(c.auth.postEdit.mock.calls[0]?.[1]).toEqual({ model: "custom-model", reasoningEffort: "default", prompt: "군더더기를 제거하세요." });
    c.refinement.resolve("새로 말한 문장.");
    await stopped;
  });

  it.each(["error", "timeout", "empty"])("keeps the input field unchanged and transcript available on %s", async (outcome) => {
    const c = await setup();
    final(c.socket, "다시 사용할 원문");
    const stopped = c.startFinishing();
    await c.closeServer();
    await c.refining.promise;
    if (outcome === "empty") c.refinement.resolve("");
    else c.refinement.reject(outcome === "timeout" ? new PostEditTimeoutError() : new Error("Provider failed"));
    await stopped;
    expect(c.actions.insertText).not.toHaveBeenCalled();
    expect(c.fields.get(first.targetContextId)).toBe("직접 입력한 메모\n");
    expect(c.controller.getSnapshot().transcripts.some((entry) => entry.text === "다시 사용할 원문")).toBe(true);
    expect(c.controller.getSnapshot().lastRefinement).toMatchObject({ stage: "model", outcome: outcome === "timeout" ? "timed-out" : "failed" });
  });

  it("cancels with no late insertion even when the model ignores cancellation", async () => {
    const c = await setup();
    final(c.socket, "말한 내용");
    const stopped = c.startFinishing();
    await c.closeServer();
    const signal = await c.refining.promise;
    c.controller.cancelPendingAction();
    await stopped;
    c.refinement.resolve("늦은 결과");
    await flushPromises();
    expect(signal.aborted).toBe(true);
    expect(c.actions.insertText).not.toHaveBeenCalled();
    expect(c.actions.releaseTarget).toHaveBeenCalledExactlyOnceWith(first.targetContextId);
  });

  it("enforces the deadline even if the provider never settles", async () => {
    const c = await setup();
    vi.useFakeTimers();
    final(c.socket, "말한 내용");
    const stopped = c.startFinishing();
    await c.closeServer();
    const signal = await c.refining.promise;
    await vi.advanceTimersByTimeAsync(POST_EDIT_TIMEOUT_MS);
    await stopped;
    expect(signal.aborted).toBe(true);
    expect(c.actions.insertText).not.toHaveBeenCalled();
    expect(c.controller.getSnapshot().lastRefinement?.outcome).toBe("timed-out");
  });

  it("fails without calling the model when the release-time field cannot be captured", async () => {
    const c = await setup();
    c.actions.captureRefinementTarget.mockRejectedValueOnce(new Error("No editable field"));
    final(c.socket, "말한 내용");
    const stopped = c.startFinishing();
    await c.closeServer();
    await stopped;
    expect(c.auth.postEdit).not.toHaveBeenCalled();
    expect(c.actions.insertText).not.toHaveBeenCalled();
    expect(c.controller.getSnapshot().lastRefinement).toMatchObject({ stage: "capture", outcome: "failed" });
  });

  it("never falls back to the current app when the captured target rejects insertion", async () => {
    const c = await setup();
    c.actions.insertText.mockRejectedValueOnce(new Error("Captured field is unavailable"));
    final(c.socket, "말한 내용");
    const stopped = c.startFinishing();
    await c.closeServer();
    await c.refining.promise;
    c.refinement.resolve("정리한 내용");
    await stopped;
    expect(c.actions.insertText).toHaveBeenCalledTimes(1);
    expect(c.controller.getSnapshot().lastRefinement).toMatchObject({ stage: "apply", outcome: "failed" });
  });
});
