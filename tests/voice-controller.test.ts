import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { VoiceController } from "../electron/services/VoiceController";
import type { ActionBridge } from "../electron/services/ActionBridge";
import {
  PostEditTimeoutError,
  type CodexAuthBroker,
} from "../electron/services/CodexAuthBroker";
import type { SettingsStore } from "../electron/services/SettingsStore";
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type CommandDefinition,
  type SettingsPatch,
} from "../shared/contracts";

class FakeSettingsStore {
  private settings: AppSettings = {
    ...structuredClone(DEFAULT_SETTINGS),
    onboardingComplete: true,
    postEditEnabled: true,
    commands: [{
      ...structuredClone(DEFAULT_SETTINGS.commands[0]),
      phrases: ["enter", "엔터"],
    }],
  };

  get(): AppSettings {
    return structuredClone(this.settings);
  }

  async patch(patch: SettingsPatch): Promise<AppSettings> {
    this.settings = { ...this.settings, ...patch };
    return this.get();
  }

  async updateCommand(command: CommandDefinition): Promise<AppSettings> {
    this.settings = { ...this.settings, commands: [structuredClone(command)] };
    return this.get();
  }
}

class FakeAuthBroker extends EventEmitter {
  readonly postEdited: string[] = [];
  correctedText: string | null = null;
  postEditError: Error | null = null;
  postEditHandler: ((text: string, signal?: AbortSignal) => Promise<string>) | null = null;

  async getToken(): Promise<string> {
    return "test-token";
  }

  async postEdit(text: string, signal?: AbortSignal): Promise<string> {
    this.postEdited.push(text);
    if (this.postEditHandler) return this.postEditHandler(text, signal);
    if (this.postEditError) throw this.postEditError;
    return this.correctedText ?? text;
  }

  async dispose(): Promise<void> {}
}

class FakeActionBridge extends EventEmitter {
  readonly events: string[] = [];
  readonly inserted: string[] = [];
  readonly replaced: string[] = [];
  readonly executed: string[] = [];
  readonly targetContexts: Array<string | undefined> = [];
  helperState: "trusted" | "denied" = "trusted";
  fnMonitorAvailable = true;
  readValue = "";

  async status() {
    return {
      state: this.helperState,
      version: "0.5.0",
      fnMonitorAvailable: this.fnMonitorAvailable,
    };
  }

  async insertText(
    text: string,
    _targetBundleIds?: string[],
    targetContextId?: string,
  ): Promise<void> {
    this.inserted.push(text);
    this.targetContexts.push(targetContextId);
  }

  async execute(
    command: CommandDefinition,
    _targetBundleIds?: string[],
    targetContextId?: string,
  ): Promise<void> {
    this.events.push(`execute:${command.id}`);
    this.executed.push(command.id);
    this.targetContexts.push(targetContextId);
  }

  async readText(): Promise<string> {
    this.events.push("read");
    return this.readValue;
  }

  async replaceText(text: string): Promise<void> {
    this.events.push(`replace:${text}`);
    this.replaced.push(text);
    this.readValue = text;
  }

  async dispose(): Promise<void> {}
}

async function createController(): Promise<{
  controller: VoiceController;
  actions: FakeActionBridge;
  auth: FakeAuthBroker;
}> {
  const settings = new FakeSettingsStore();
  const auth = new FakeAuthBroker();
  const actions = new FakeActionBridge();
  const controller = new VoiceController(
    settings as unknown as SettingsStore,
    auth as unknown as CodexAuthBroker,
    actions as unknown as ActionBridge,
  );
  await controller.prepareDictation({
    sampleRate: 48_000,
    forceRefresh: false,
    rollover: false,
    targetBundleId: "com.openai.codex",
    targetContextId: "123e4567-e89b-42d3-a456-426614174000",
  });
  await controller.markDictationStarted();
  return { controller, actions, auth };
}

describe("VoiceController segment commands", () => {
  it("sends Return directly when context correction is disabled", async () => {
    const { controller, actions, auth } = await createController();
    await controller.updateSettings({ postEditEnabled: false });
    actions.readValue = "보정하지 않을 입력";

    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-direct-return",
      revision: 1,
      text: "엔터",
    });

    expect(auth.postEdited).toEqual([]);
    expect(actions.replaced).toEqual([]);
    expect(actions.executed).toEqual(["codex-send"]);
    expect(actions.events).toEqual(["execute:codex-send"]);
    expect(controller.getSnapshot()).toMatchObject({
      postProcessing: false,
      postProcessingState: "idle",
      settings: { postEditEnabled: false },
    });
  });

  it("post-edits the captured field before pressing Return", async () => {
    const { controller, actions, auth } = await createController();
    actions.readValue = "Typeless를 쓰는데 타임리스 입력이 멈췄어";
    auth.correctedText = "Typeless를 쓰는데 Typeless 입력이 멈췄어";

    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-post-edit",
      revision: 1,
      text: "엔터",
    });

    expect(auth.postEdited).toEqual(["Typeless를 쓰는데 타임리스 입력이 멈췄어"]);
    expect(actions.replaced).toEqual(["Typeless를 쓰는데 Typeless 입력이 멈췄어"]);
    expect(actions.executed).toEqual(["codex-send"]);
    expect(actions.events).toEqual([
      "read",
      "replace:Typeless를 쓰는데 Typeless 입력이 멈췄어",
      "execute:codex-send",
    ]);
    expect(controller.getSnapshot().postProcessing).toBe(false);
    expect(controller.getSnapshot().postProcessingState).toBe("succeeded");
  });

  it("fails open and sends the original text when post-edit fails", async () => {
    const { controller, actions, auth } = await createController();
    actions.readValue = "원본 입력";
    auth.postEditError = new Error("post-edit unavailable");

    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-post-edit-failure",
      revision: 1,
      text: "엔터",
    });

    expect(actions.replaced).toEqual([]);
    expect(actions.executed).toEqual(["codex-send"]);
    expect(actions.events).toEqual(["read", "execute:codex-send"]);
    expect(controller.getSnapshot()).toMatchObject({
      postProcessing: false,
      postProcessingState: "failed",
      error: "post-edit unavailable Original text was sent.",
    });
  });

  it("cancels an in-flight correction without replacing text or pressing Return", async () => {
    const { controller, actions, auth } = await createController();
    actions.readValue = "아직 보정 중인 입력";
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    auth.postEditHandler = (_text, signal) => new Promise<string>((_resolve, reject) => {
      markStarted?.();
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });

    const pendingCommand = controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-cancel-post-edit",
      revision: 1,
      text: "엔터",
    });
    await started;

    expect(controller.getSnapshot()).toMatchObject({
      postProcessing: true,
      postProcessingState: "correcting",
    });
    expect(controller.cancelPendingAction("test cancellation")).toBe(true);
    await pendingCommand;

    expect(actions.replaced).toEqual([]);
    expect(actions.executed).toEqual([]);
    expect(controller.getSnapshot()).toMatchObject({
      postProcessing: false,
      postProcessingState: "cancelled",
    });
    expect(controller.getSnapshot().commandLog[0]?.status).toBe("blocked");
  });

  it("does not press Return after the correction deadline expires", async () => {
    const { controller, actions, auth } = await createController();
    actions.readValue = "시간 초과 입력";
    auth.postEditHandler = async () => {
      throw new PostEditTimeoutError();
    };

    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-timeout-post-edit",
      revision: 1,
      text: "엔터",
    });

    expect(actions.replaced).toEqual([]);
    expect(actions.executed).toEqual([]);
    expect(controller.getSnapshot()).toMatchObject({
      postProcessing: false,
      postProcessingState: "timed-out",
      error: "Correction timed out after 12 seconds. Return was cancelled.",
    });
    expect(controller.getSnapshot().commandLog[0]?.status).toBe("blocked");
  });

  it("lets stop preempt the serialized correction queue", async () => {
    const { controller, actions, auth } = await createController();
    actions.readValue = "종료 전에 보정 중인 입력";
    let markStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    auth.postEditHandler = (_text, signal) => new Promise<string>((_resolve, reject) => {
      markStarted?.();
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });

    const pendingCommand = controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-stop-post-edit",
      revision: 1,
      text: "엔터",
    });
    await started;
    const stopping = controller.stop();
    await Promise.all([pendingCommand, stopping]);

    expect(actions.replaced).toEqual([]);
    expect(actions.executed).toEqual([]);
    expect(controller.getSnapshot()).toMatchObject({
      phase: "disabled",
      postProcessing: false,
      postProcessingState: "idle",
    });
  });

  it("fires an exact stable segment without waiting for the final event", async () => {
    const { controller, actions } = await createController();

    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-1",
      revision: 1,
      text: "엔터",
    });

    expect(actions.executed).toEqual(["codex-send"]);
    expect(actions.inserted).toEqual([]);
    expect(actions.targetContexts).toEqual(["123e4567-e89b-42d3-a456-426614174000"]);
    expect(controller.getSnapshot().commandLog).toHaveLength(1);

    await controller.acceptDictationEvent({
      type: "transcript.final",
      sequence_no: 2,
      utterance_id: "utterance-1",
      revision: 1,
      text: "엔터",
    });

    expect(actions.executed).toEqual(["codex-send"]);
    expect(actions.inserted).toEqual([]);
  });

  it("holds an unfinished command suffix and consumes it when it becomes exact", async () => {
    const { controller, actions } = await createController();

    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-2",
      revision: 1,
      text: "여기까지",
    });
    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 2,
      utterance_id: "utterance-2",
      revision: 2,
      text: "엔",
    });

    expect(actions.inserted).toEqual(["여기까지"]);
    expect(actions.executed).toEqual([]);
    expect(actions.targetContexts).toEqual(["123e4567-e89b-42d3-a456-426614174000"]);

    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 3,
      utterance_id: "utterance-2",
      revision: 3,
      text: "엔터",
    });

    expect(actions.executed).toEqual(["codex-send"]);
    expect(actions.inserted).toEqual(["여기까지"]);

    await controller.acceptDictationEvent({
      type: "transcript.final",
      sequence_no: 4,
      utterance_id: "utterance-2",
      revision: 3,
      text: "여기까지 엔터",
    });

    expect(actions.executed).toEqual(["codex-send"]);
    expect(actions.inserted).toEqual(["여기까지"]);
  });

  it("continues inserting speech from the same utterance after a consumed command", async () => {
    const { controller, actions } = await createController();

    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-command-continuation",
      revision: 1,
      text: "엔터",
    });
    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 2,
      utterance_id: "utterance-command-continuation",
      revision: 2,
      text: "엔터 계속 말한다",
    });

    expect(actions.executed).toEqual(["codex-send"]);
    expect(actions.inserted).toEqual(["계속 말한다"]);

    await controller.acceptDictationEvent({
      type: "transcript.final",
      sequence_no: 3,
      utterance_id: "utterance-command-continuation",
      revision: 2,
      text: "엔터 계속 말한다",
    });

    expect(actions.executed).toEqual(["codex-send"]);
    expect(actions.inserted).toEqual(["계속 말한다", " "]);
    expect(controller.getSnapshot().transcripts[0]).toMatchObject({
      text: "계속 말한다",
      route: "inserted",
      commandId: "codex-send",
    });
  });

  it("continues inserting when speech resumes as a new utterance after a command", async () => {
    const { controller, actions } = await createController();

    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-command",
      revision: 1,
      text: "엔터",
    });
    await controller.acceptDictationEvent({
      type: "transcript.final",
      sequence_no: 2,
      utterance_id: "utterance-command",
      revision: 1,
      text: "엔터",
    });
    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 3,
      utterance_id: "utterance-after-command",
      revision: 1,
      text: "새 입력도 계속된다",
    });

    expect(actions.executed).toEqual(["codex-send"]);
    expect(actions.inserted).toEqual(["새 입력도 계속된다"]);
  });
});

describe("VoiceController streaming revisions", () => {
  it("rebases a corrected partial so later suffixes continue appending", async () => {
    const { controller, actions } = await createController();

    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 1,
      utterance_id: "utterance-correction",
      revision: 1,
      text: "안녕하새요",
    });
    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 2,
      utterance_id: "utterance-correction",
      revision: 2,
      text: "안녕하세요",
    });
    await controller.acceptDictationEvent({
      type: "transcript.segment",
      sequence_no: 3,
      utterance_id: "utterance-correction",
      revision: 3,
      text: "안녕하세요 여러분",
    });

    expect(actions.inserted).toEqual(["안녕하새요", " 여러분"]);

    await controller.acceptDictationEvent({
      type: "transcript.final",
      sequence_no: 4,
      utterance_id: "utterance-correction",
      revision: 3,
      text: "안녕하세요 여러분",
    });

    expect(actions.inserted).toEqual(["안녕하새요", " 여러분", " "]);
  });
});

describe("VoiceController permission recovery", () => {
  it("returns a completed setup to Accessibility onboarding when AX or Fn is unavailable", async () => {
    const settings = new FakeSettingsStore();
    const auth = new FakeAuthBroker();
    const actions = new FakeActionBridge();
    actions.helperState = "denied";
    actions.fnMonitorAvailable = false;
    const controller = new VoiceController(
      settings as unknown as SettingsStore,
      auth as unknown as CodexAuthBroker,
      actions as unknown as ActionBridge,
    );

    await controller.initialize();

    expect(controller.getSnapshot().settings).toMatchObject({
      onboardingComplete: false,
      onboardingStep: 2,
    });
  });
});
