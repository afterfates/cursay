import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type {
  AccessibilityState,
  CommandDefinition,
  CommandLogEntry,
  DictationPrepareRequest,
  DictationPrepareResult,
  DictationTransportFailureCode,
  PushToTalkEvent,
  TargetBindingEvent,
  SettingsPatch,
  TranscriptEntry,
  VoiceSnapshot,
  MicrophonePermissionState,
  PostProcessingState,
} from "../../shared/contracts.js";
import { createInitialSnapshot } from "../../shared/contracts.js";
import {
  createSessionStartFrame,
  parseDictationEvent,
  type DictationEvent,
} from "../../shared/dictation-protocol.js";
import {
  CommandRouter,
  normalizeCommandText,
} from "../../shared/command-router.js";
import {
  appendOnlyDifference,
  appendUtterance,
  TranscriptAssembler,
  type TranscriptUpdate,
} from "../../shared/transcript-assembler.js";
import { ActionBridge } from "./ActionBridge.js";
import {
  CodexAuthBroker,
  POST_EDIT_TIMEOUT_MS,
  PostEditCancelledError,
  PostEditTimeoutError,
} from "./CodexAuthBroker.js";
import { SettingsStore } from "./SettingsStore.js";

const DICTATION_URL = "wss://chatgpt.com/backend-api/dictation/stream";

interface PostProcessingOperation {
  id: string;
  controller: AbortController;
}

export class VoiceController extends EventEmitter {
  private snapshot: VoiceSnapshot;
  private assembler = new TranscriptAssembler();
  private router = new CommandRouter();
  private readonly deliveredTextByUtterance = new Map<string, string>();
  private readonly segmentCommandByUtterance = new Map<string, {
    commandId: string;
    consumeTranscript: boolean;
    consumedThroughText: string;
    status: CommandLogEntry["status"];
  }>();
  private sessionTargetBundleIds: string[] | null = null;
  private sessionTargetContextId: string | null = null;
  private operation: Promise<void> = Promise.resolve();
  private activePostProcessing: PostProcessingOperation | null = null;
  private postProcessingResetTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly settingsStore: SettingsStore,
    private readonly authBroker: CodexAuthBroker,
    private readonly actionBridge: ActionBridge,
  ) {
    super();
    this.snapshot = createInitialSnapshot(settingsStore.get());
    this.authBroker.on("state", (state) => {
      this.snapshot.auth = state;
      this.publish();
    });
    this.actionBridge.on("push-to-talk", (event: PushToTalkEvent) => {
      this.emit("push-to-talk", event);
    });
    this.actionBridge.on("target-binding", (event: TargetBindingEvent) => {
      this.emit("target-binding", event);
    });
  }

  async initialize(): Promise<void> {
    const helper = await this.actionBridge.status();
    this.snapshot.accessibility = helper.state;
    this.snapshot.helperVersion = helper.version;
    this.snapshot.fnMonitorAvailable = helper.fnMonitorAvailable;
    await this.requireAccessibilityOnboarding();
    this.publish();
  }

  getSnapshot(): VoiceSnapshot {
    return structuredClone(this.snapshot);
  }

  async prepareDictation(request: DictationPrepareRequest): Promise<DictationPrepareResult> {
    let result: DictationPrepareResult | null = null;
    await this.enqueue(async () => {
      const retrying = request.forceRefresh && this.snapshot.phase === "connecting";
      if (
        !request.rollover &&
        !retrying &&
        this.snapshot.phase !== "disabled" &&
        this.snapshot.phase !== "error"
      ) {
        throw new Error("Voice Control is already active.");
      }
      if (
        request.rollover &&
        (this.snapshot.phase === "disabled" || this.snapshot.phase === "closing")
      ) {
        throw new Error("Voice Control cannot roll over an inactive session.");
      }
      if (this.snapshot.settings.provider === "local-whisper") {
        throw new Error("Local Whisper runtime is not installed yet. Select CODEX STREAM.");
      }
      this.snapshot.phase = "connecting";
      this.snapshot.error = null;
      if (!retrying) {
        if (!request.rollover) this.resetStreamingState();
        if (!request.rollover) {
          this.setSessionTarget(request.targetBundleId, request.targetContextId);
        }
        this.snapshot.sessionStartedAt = null;
        if (request.rollover) this.snapshot.reconnectCount += 1;
      }
      this.publish();
      try {
        const token = await this.authBroker.getToken(request.forceRefresh);
        result = {
          connection: {
            websocketUrl: DICTATION_URL,
            protocols: ["chatgpt-dictation", `openai-bearer.${token}`, "codex-desktop"],
            sessionStart: createSessionStartFrame(
              request.sampleRate,
              this.snapshot.settings.silenceDurationMs,
            ),
          },
          snapshot: this.getSnapshot(),
        };
      } catch (error) {
        this.fail(error);
        throw error;
      }
    });
    if (!result) throw new Error("Dictation connection preparation failed.");
    return result;
  }

  async markDictationStarted(): Promise<VoiceSnapshot> {
    await this.enqueue(async () => {
      if (this.snapshot.phase !== "connecting") return;
      this.snapshot.phase = "listening";
      this.snapshot.sessionStartedAt = Date.now();
      this.snapshot.error = null;
      this.publish();
    });
    return this.getSnapshot();
  }

  async acceptDictationEvent(value: unknown): Promise<void> {
    if (
      this.snapshot.phase === "disabled" ||
      this.snapshot.phase === "closing" ||
      this.snapshot.phase === "error"
    ) {
      return;
    }
    let event: DictationEvent;
    try {
      event = parseDictationEvent(value);
    } catch {
      this.snapshot.error = "An incompatible dictation event was ignored.";
      this.publish();
      return;
    }
    await this.enqueue(() => this.handleDictationEvent(event));
  }

  async reportTransportFailure(code: DictationTransportFailureCode): Promise<VoiceSnapshot> {
    const messages: Record<DictationTransportFailureCode, string> = {
      "connection-failed": "Dictation connection failed in the Chromium transport.",
      "connection-closed": "Dictation connection closed unexpectedly.",
      "session-timeout": "Dictation session did not start in time.",
      "protocol-error": "Dictation returned an incompatible event.",
    };
    await this.enqueue(async () => {
      if (this.snapshot.phase === "disabled" || this.snapshot.phase === "closing") return;
      this.fail(new Error(messages[code]));
    });
    return this.getSnapshot();
  }

  async stop(): Promise<VoiceSnapshot> {
    this.cancelPendingAction("Voice capture was stopped.");
    await this.enqueue(async () => {
      if (this.snapshot.phase === "disabled") return;
      this.snapshot.phase = "closing";
      this.publish();
      this.snapshot.phase = "disabled";
      this.snapshot.sessionStartedAt = null;
      this.snapshot.deliveryMode = "unknown";
      this.snapshot.activeTargetBundleId = null;
      this.snapshot.error = null;
      this.resetStreamingState();
      this.publish();
    });
    return this.getSnapshot();
  }

  async updateSettings(patch: SettingsPatch): Promise<VoiceSnapshot> {
    this.snapshot.settings = await this.settingsStore.patch(patch);
    this.publish();
    return this.getSnapshot();
  }

  async updateCommand(command: CommandDefinition): Promise<VoiceSnapshot> {
    this.snapshot.settings = await this.settingsStore.updateCommand(command);
    this.publish();
    return this.getSnapshot();
  }

  async requestAccessibility(): Promise<VoiceSnapshot> {
    this.snapshot.accessibility = await this.actionBridge.requestAccessibility();
    this.publish();
    return this.getSnapshot();
  }

  async refreshAccessibility(): Promise<VoiceSnapshot> {
    const helper = await this.actionBridge.refreshStatus();
    this.snapshot.accessibility = helper.state;
    this.snapshot.helperVersion = helper.version;
    this.snapshot.fnMonitorAvailable = helper.fnMonitorAvailable;
    await this.requireAccessibilityOnboarding();
    this.publish();
    return this.getSnapshot();
  }

  setMicrophonePermission(state: MicrophonePermissionState): VoiceSnapshot {
    this.snapshot.microphonePermission = state;
    this.publish();
    return this.getSnapshot();
  }

  async checkCodexAuth(): Promise<VoiceSnapshot> {
    this.snapshot.error = null;
    try {
      await this.authBroker.getToken(false);
    } catch (error) {
      this.snapshot.error = error instanceof Error ? error.message : "Codex authentication failed.";
    }
    this.publish();
    return this.getSnapshot();
  }

  async dispose(): Promise<void> {
    this.cancelPendingAction("Voice Control was closed.");
    this.clearPostProcessingResetTimer();
    await this.actionBridge.dispose();
    await this.authBroker.dispose();
  }

  cancelPendingAction(message = "Voice action was cancelled."): boolean {
    const operation = this.activePostProcessing;
    if (!operation) return false;
    this.activePostProcessing = null;
    operation.controller.abort(new PostEditCancelledError(message));
    this.clearPostProcessingResetTimer();
    this.snapshot.postProcessing = false;
    this.snapshot.postProcessingState = "cancelled";
    this.snapshot.postProcessingStartedAt = null;
    this.publish();
    this.schedulePostProcessingReset("cancelled", 800);
    return true;
  }

  private async handleDictationEvent(event: DictationEvent): Promise<void> {
    switch (event.type) {
      case "session.started":
        this.snapshot.deliveryMode = (
          event as Extract<DictationEvent, { session: unknown }>
        ).session.config.transcript_delivery_mode;
        this.publish();
        return;
      case "speech.started":
        this.snapshot.phase = "speech";
        this.publish();
        return;
      case "speech.stopped":
        this.snapshot.phase = "awaiting-final";
        this.publish();
        return;
      case "transcript.segment": {
        const segment = this.assembler.ingest(event);
        const sourceText = typeof event.text === "string" ? event.text : segment?.text ?? "";
        if (segment) await this.routeSegment(segment, sourceText);
        this.publish();
        return;
      }
      case "transcript.final": {
        const final = this.assembler.ingest(event);
        if (final) await this.routeFinal(final);
        if (this.snapshot.phase !== "error") this.snapshot.phase = "listening";
        this.publish();
        return;
      }
      case "transcript.failed":
        this.snapshot.phase = "listening";
        this.snapshot.error = "One utterance could not be transcribed.";
        this.publish();
        return;
      case "session.error":
        this.fail(new Error("The dictation session reported an error."));
        return;
      default:
        return;
    }
  }

  private async routeSegment(segment: TranscriptUpdate, sourceText: string): Promise<void> {
    const previous = this.deliveredTextByUtterance.get(segment.utteranceId) ?? "";
    const difference = appendOnlyDifference(previous, segment.text);
    const commandCandidate = difference?.trim() ?? "";
    const sourceCandidate = sourceText.trim();
    const candidates = [...new Set([commandCandidate, sourceCandidate])].filter(Boolean);
    const matched = difference === null
      ? null
      : candidates.reduce<ReturnType<CommandRouter["route"]>>(
          (result, candidate) => result ?? this.router.route(
            candidate,
            this.snapshot.settings.commands,
          ),
          null,
        );

    if (matched) {
      const status = await this.runCommand(matched.command);
      if (matched.command.consumeTranscript) {
        // Account for the command suffix without typing it. Any later suffix
        // remains appendable after the hotkey has moved focus or submitted.
        this.deliveredTextByUtterance.set(segment.utteranceId, segment.text);
      } else {
        await this.commitTranscript(segment, false);
      }
      this.segmentCommandByUtterance.set(segment.utteranceId, {
        commandId: matched.command.id,
        consumeTranscript: matched.command.consumeTranscript,
        consumedThroughText: segment.text,
        status,
      });
      this.upsertTranscript({
        id: randomUUID(),
        utteranceId: segment.utteranceId,
        text: matched.command.consumeTranscript ? "" : segment.text,
        createdAt: Date.now(),
        stage: "segment",
        route: status === "executed" ? "command" : "blocked",
        commandId: matched.command.id,
      });
      return;
    }

    if (
      difference !== null &&
      candidates.some((candidate) => this.couldBecomeCommand(candidate))
    ) {
      this.upsertTranscript({
        id: randomUUID(),
        utteranceId: segment.utteranceId,
        text: segment.text,
        createdAt: Date.now(),
        stage: "segment",
        route: "preview",
      });
      return;
    }

    const priorCommand = this.segmentCommandByUtterance.get(segment.utteranceId);
    const isFirstContinuationAfterConsumedCommand =
      priorCommand?.consumeTranscript === true &&
      previous === priorCommand.consumedThroughText;
    const route = await this.commitTranscript(
      segment,
      false,
      true,
      isFirstContinuationAfterConsumedCommand,
    );
    this.upsertTranscript({
      id: randomUUID(),
      utteranceId: segment.utteranceId,
      text: segment.text,
      createdAt: Date.now(),
      stage: "segment",
      route,
    });
  }

  private async routeFinal(final: TranscriptUpdate): Promise<void> {
    this.snapshot.utteranceCount += 1;
    const segmentCommand = this.segmentCommandByUtterance.get(final.utteranceId);
    if (segmentCommand) {
      this.segmentCommandByUtterance.delete(final.utteranceId);
      const previous = this.deliveredTextByUtterance.get(final.utteranceId) ?? "";
      const remainder = appendOnlyDifference(previous, final.text);
      const deliveredContinuation = appendOnlyDifference(
        segmentCommand.consumedThroughText,
        previous,
      );
      const hasDeliveredContinuation =
        typeof deliveredContinuation === "string" &&
        deliveredContinuation.trim().length > 0;
      const hasFinalRemainder =
        typeof remainder === "string" && remainder.trim().length > 0;
      const hasContinuation = hasDeliveredContinuation || hasFinalRemainder;
      let route: TranscriptEntry["route"];
      if (remainder === "" && !hasDeliveredContinuation) {
        route = segmentCommand.status === "executed" ? "command" : "blocked";
      } else {
        route = await this.commitTranscript(
          final,
          true,
          !segmentCommand.consumeTranscript || hasDeliveredContinuation,
          segmentCommand.consumeTranscript && !hasDeliveredContinuation,
        );
      }
      const fullContinuation = appendOnlyDifference(
        segmentCommand.consumedThroughText,
        final.text,
      );
      this.upsertTranscript({
        id: randomUUID(),
        utteranceId: final.utteranceId,
        text: segmentCommand.consumeTranscript
          ? fullContinuation?.trim() ?? remainder?.trim() ?? ""
          : final.text,
        createdAt: Date.now(),
        stage: "final",
        route: hasContinuation
          ? route
          : segmentCommand.status === "executed"
            ? "command"
            : "blocked",
        commandId: segmentCommand.commandId,
      });
      return;
    }

    const matched = this.router.route(final.text, this.snapshot.settings.commands);
    if (matched) {
      const delivered = this.deliveredTextByUtterance.get(final.utteranceId) ?? "";
      if (matched.command.consumeTranscript && delivered) {
        const route = await this.commitTranscript(final, true);
        this.snapshot.error = "A voice command was suppressed because partial text was already inserted.";
        this.upsertTranscript({
          id: randomUUID(),
          utteranceId: final.utteranceId,
          text: final.text,
          createdAt: Date.now(),
          stage: "final",
          route: route === "inserted" ? "blocked" : route,
          commandId: matched.command.id,
        });
        return;
      }
      const status = await this.runCommand(matched.command);
      this.upsertTranscript({
        id: randomUUID(),
        utteranceId: final.utteranceId,
        text: matched.command.consumeTranscript ? "" : final.text,
        createdAt: Date.now(),
        stage: "final",
        route: status === "executed" ? "command" : "blocked",
        commandId: matched.command.id,
      });
      if (!matched.command.consumeTranscript) await this.commitTranscript(final, true);
      return;
    }

    const route = await this.commitTranscript(final, true);
    this.upsertTranscript({
      id: randomUUID(),
      utteranceId: final.utteranceId,
      text: final.text,
      createdAt: Date.now(),
      stage: "final",
      route,
    });
  }

  private async commitTranscript(
    update: TranscriptUpdate,
    final: boolean,
    terminateDivergentFinal = true,
    trimConsumedCommandBoundary = false,
  ): Promise<TranscriptEntry["route"]> {
    const previous = this.deliveredTextByUtterance.get(update.utteranceId) ?? "";
    const difference = appendOnlyDifference(previous, update.text);

    if (this.snapshot.settings.outputMode === "scratch" && !this.sessionTargetBundleIds) {
      if (difference === null) {
        if (previous && this.snapshot.scratchText.endsWith(previous)) {
          this.snapshot.scratchText = `${this.snapshot.scratchText.slice(0, -previous.length)}${update.text}`;
        }
      } else if (!previous) {
        this.snapshot.scratchText = appendUtterance(this.snapshot.scratchText, update.text);
      } else {
        this.snapshot.scratchText += difference;
      }
      this.deliveredTextByUtterance.set(update.utteranceId, update.text);
      return "scratch";
    }

    if (difference === null) {
      // Streaming ASR may revise an earlier word after its provisional text was
      // already delivered. Rewriting user text would be destructive, but keeping
      // the old comparison basis permanently blocks every later append for this
      // utterance. Rebase on the newest revision so subsequent stable suffixes
      // continue flowing. On a divergent final, still terminate the utterance
      // with a separator so the next one cannot collapse into the old text.
      this.deliveredTextByUtterance.set(update.utteranceId, update.text);
      if (final && terminateDivergentFinal) {
        try {
          const targets = this.sessionTargetBundleIds ?? this.snapshot.settings.targetBundleIds;
          await this.actionBridge.insertText(
            " ",
            targets,
            this.sessionTargetContextId ?? undefined,
          );
        } catch {
          // The transcript remains marked blocked; never retry destructively.
        }
      }
      return "blocked";
    }
    const appendable = trimConsumedCommandBoundary
      ? difference.replace(/^\s+/u, "")
      : difference;
    const payload = `${appendable}${final ? " " : ""}`;
    if (!payload) {
      this.deliveredTextByUtterance.set(update.utteranceId, update.text);
      return "inserted";
    }
    try {
      const targets = this.sessionTargetBundleIds ?? this.snapshot.settings.targetBundleIds;
      await this.actionBridge.insertText(
        payload,
        targets,
        this.sessionTargetContextId ?? undefined,
      );
      this.deliveredTextByUtterance.set(update.utteranceId, update.text);
      return "inserted";
    } catch {
      return "blocked";
    }
  }

  private couldBecomeCommand(text: string): boolean {
    const normalized = normalizeCommandText(text);
    if (!normalized) return false;
    return this.snapshot.settings.commands.some((command) =>
      command.enabled && command.phrases.some((phrase) =>
        normalizeCommandText(phrase).startsWith(normalized),
      ),
    );
  }

  private async runCommand(command: CommandDefinition): Promise<CommandLogEntry["status"]> {
    let status: CommandLogEntry["status"] = "executed";
    const targets = this.sessionTargetBundleIds ?? command.targetBundleIds;
    const targetContextId = this.sessionTargetContextId ?? undefined;
    const shouldPostEdit = this.snapshot.settings.postEditEnabled &&
      command.action.key === "return" &&
      Boolean(targetContextId);
    let postProcessing: PostProcessingOperation | null = null;
    let postProcessingResult: Exclude<PostProcessingState, "idle" | "correcting"> = "succeeded";
    let shouldExecute = true;

    if (shouldPostEdit) {
      postProcessing = this.beginPostProcessing();
      try {
        const originalText = await this.actionBridge.readText(
          targets,
          targetContextId!,
        );
        this.assertPostProcessingCurrent(postProcessing);
        if (originalText) {
          const correctedText = await this.authBroker.postEdit(
            originalText,
            postProcessing.controller.signal,
          );
          this.assertPostProcessingCurrent(postProcessing);
          if (correctedText !== originalText) {
            await this.actionBridge.replaceText(
              correctedText,
              targets,
              targetContextId!,
            );
            this.assertPostProcessingCurrent(postProcessing);
          }
        }
      } catch (error) {
        if (
          error instanceof PostEditCancelledError ||
          !this.isPostProcessingCurrent(postProcessing)
        ) {
          status = "blocked";
          shouldExecute = false;
          postProcessingResult = "cancelled";
        } else if (error instanceof PostEditTimeoutError) {
          status = "blocked";
          shouldExecute = false;
          postProcessingResult = "timed-out";
          this.snapshot.error = `Correction timed out after ${POST_EDIT_TIMEOUT_MS / 1_000} seconds. Return was cancelled.`;
        } else {
          postProcessingResult = "failed";
          const detail = error instanceof Error ? error.message : "Post-edit failed.";
          this.snapshot.error = `${detail} Original text was sent.`;
        }
      }
      if (
        shouldExecute &&
        !this.isPostProcessingCurrent(postProcessing)
      ) {
        status = "blocked";
        shouldExecute = false;
        postProcessingResult = "cancelled";
      }
    }

    if (shouldExecute) {
      try {
        await this.actionBridge.execute(
          command,
          targets,
          targetContextId,
        );
      } catch {
        status = "blocked";
        if (postProcessing) {
          postProcessingResult = "failed";
          this.snapshot.error = "Return could not be sent to the captured target.";
        }
      }
    }
    if (postProcessing && this.isPostProcessingCurrent(postProcessing)) {
      this.finishPostProcessing(postProcessing, postProcessingResult);
    }
    this.snapshot.commandLog.unshift({
      id: randomUUID(),
      commandId: command.id,
      createdAt: Date.now(),
      status,
    });
    this.snapshot.commandLog = this.snapshot.commandLog.slice(0, 20);
    return status;
  }

  private beginPostProcessing(): PostProcessingOperation {
    this.cancelPendingAction("A newer correction replaced the pending action.");
    this.clearPostProcessingResetTimer();
    const operation = {
      id: randomUUID(),
      controller: new AbortController(),
    };
    this.activePostProcessing = operation;
    this.snapshot.postProcessing = true;
    this.snapshot.postProcessingState = "correcting";
    this.snapshot.postProcessingStartedAt = Date.now();
    this.snapshot.error = null;
    this.publish();
    return operation;
  }

  private assertPostProcessingCurrent(operation: PostProcessingOperation): void {
    if (!this.isPostProcessingCurrent(operation)) {
      throw new PostEditCancelledError();
    }
  }

  private isPostProcessingCurrent(operation: PostProcessingOperation): boolean {
    return this.activePostProcessing?.id === operation.id &&
      !operation.controller.signal.aborted;
  }

  private finishPostProcessing(
    operation: PostProcessingOperation,
    result: Exclude<PostProcessingState, "idle" | "correcting">,
  ): void {
    if (this.activePostProcessing?.id !== operation.id) return;
    this.activePostProcessing = null;
    this.snapshot.postProcessing = false;
    this.snapshot.postProcessingState = result;
    this.snapshot.postProcessingStartedAt = null;
    this.publish();
    this.schedulePostProcessingReset(
      result,
      result === "succeeded" ? 700 : 1_800,
    );
  }

  private schedulePostProcessingReset(
    expected: Exclude<PostProcessingState, "idle" | "correcting">,
    milliseconds: number,
  ): void {
    this.clearPostProcessingResetTimer();
    this.postProcessingResetTimer = setTimeout(() => {
      this.postProcessingResetTimer = null;
      if (
        this.snapshot.postProcessing ||
        this.snapshot.postProcessingState !== expected
      ) {
        return;
      }
      this.snapshot.postProcessingState = "idle";
      this.publish();
    }, milliseconds);
    this.postProcessingResetTimer.unref();
  }

  private clearPostProcessingResetTimer(): void {
    if (this.postProcessingResetTimer) {
      clearTimeout(this.postProcessingResetTimer);
      this.postProcessingResetTimer = null;
    }
  }

  private upsertTranscript(entry: TranscriptEntry): void {
    const previousIndex = this.snapshot.transcripts.findIndex(
      (item) => item.utteranceId === entry.utteranceId,
    );
    if (previousIndex >= 0) {
      const [previous] = this.snapshot.transcripts.splice(previousIndex, 1);
      entry.id = previous.id;
    }
    this.snapshot.transcripts.unshift(entry);
    this.snapshot.transcripts = this.snapshot.transcripts.slice(0, 24);
  }

  private resetStreamingState(): void {
    this.clearPostProcessingResetTimer();
    this.snapshot.postProcessing = false;
    this.snapshot.postProcessingState = "idle";
    this.snapshot.postProcessingStartedAt = null;
    this.assembler.reset();
    this.deliveredTextByUtterance.clear();
    this.segmentCommandByUtterance.clear();
    this.router.reset();
    this.sessionTargetBundleIds = null;
    this.sessionTargetContextId = null;
  }

  private setSessionTarget(
    targetBundleId: string | undefined,
    targetContextId: string | undefined,
  ): void {
    const valid = typeof targetBundleId === "string" &&
      targetBundleId.length > 0 &&
      targetBundleId.length <= 240 &&
      /^[A-Za-z0-9.-]+$/.test(targetBundleId) &&
      targetBundleId !== "local.minkyu.CodexVoiceControl" &&
      targetBundleId !== "local.minkyu.CodexVoiceActionHelper";
    this.sessionTargetBundleIds = valid ? [targetBundleId] : null;
    this.sessionTargetContextId = valid &&
      typeof targetContextId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetContextId)
      ? targetContextId.toLowerCase()
      : null;
    this.snapshot.activeTargetBundleId = valid
      ? targetBundleId
      : this.snapshot.settings.targetBundleIds[0] ?? null;
  }

  private fail(error: unknown): void {
    this.cancelPendingAction("Voice capture failed.");
    this.snapshot.phase = "error";
    this.snapshot.error = error instanceof Error ? error.message : "Voice Control stopped unexpectedly.";
    this.publish();
  }

  private async requireAccessibilityOnboarding(): Promise<void> {
    if (
      this.snapshot.accessibility === "trusted" &&
      this.snapshot.fnMonitorAvailable
    ) {
      return;
    }
    if (
      !this.snapshot.settings.onboardingComplete &&
      this.snapshot.settings.onboardingStep === 2
    ) {
      return;
    }
    this.snapshot.settings = await this.settingsStore.patch({
      onboardingComplete: false,
      onboardingStep: 2,
    });
  }

  private publish(): void {
    this.emit("snapshot", this.getSnapshot());
  }

  private async enqueue(task: () => Promise<void>): Promise<void> {
    const current = this.operation.then(task, task);
    this.operation = current.catch(() => undefined);
    return current;
  }
}
