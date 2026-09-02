import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type {
  AccessibilityState,
  CaptureTargetMode,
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

type RefinementResultState = Exclude<PostProcessingState, "idle" | "correcting">;

interface RefinementOutcome {
  state: RefinementResultState;
  text: string;
  error: string | null;
}

interface PendingRefinement {
  sourceText: string;
  controller: AbortController;
  promise: Promise<RefinementOutcome>;
  settled: boolean;
}

const REFINEMENT_CONTEXT_LIMIT = 6_000;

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
  private readonly refinementScanTextByUtterance = new Map<string, string>();
  private readonly pendingRefinementByUtterance = new Map<string, PendingRefinement>();
  private sessionTargetBundleIds: string[] | null = null;
  private sessionTargetContextId: string | null = null;
  private sessionTargetMode: CaptureTargetMode = "configured";
  private refinementContextText: string | null = null;
  private refinementContextPromise: Promise<string> | null = null;
  private refinementContextEpoch = 0;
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
      const retryingInitialConnection = request.forceRefresh &&
        !request.rollover &&
        this.snapshot.phase === "connecting";
      if (
        !request.rollover &&
        !retryingInitialConnection &&
        this.snapshot.phase !== "disabled" &&
        this.snapshot.phase !== "error"
      ) {
        throw new Error("Cursay is already active.");
      }
      if (
        request.rollover &&
        (this.snapshot.phase === "disabled" || this.snapshot.phase === "closing")
      ) {
        throw new Error("Cursay cannot roll over an inactive session.");
      }
      if (this.snapshot.settings.provider === "local-whisper") {
        throw new Error("Local Whisper runtime is not installed yet. Select CODEX STREAM.");
      }
      try {
        const visibleConnection = !request.rollover || request.reconnectMode === "recovery";
        if (visibleConnection) {
          this.snapshot.phase = "connecting";
          this.snapshot.error = null;
        }
        if (!request.forceRefresh) {
          if (!request.rollover) {
            this.resetStreamingState();
            this.setSessionTarget(
              request.targetMode ?? "configured",
              request.targetBundleId,
              request.targetContextId,
            );
            this.snapshot.sessionStartedAt = null;
          }
          if (request.rollover) this.snapshot.reconnectCount += 1;
        }
        this.publish();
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
        if (!request.rollover) this.fail(error);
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
    const correctionWasEnabled = this.snapshot.settings.postEditEnabled;
    this.snapshot.settings = await this.settingsStore.patch(patch);
    if (correctionWasEnabled && !this.snapshot.settings.postEditEnabled) {
      this.cancelPendingAction("Live correction was disabled.");
    }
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
    const pending = [...this.pendingRefinementByUtterance.values()];
    if (!operation && pending.length === 0) return false;
    this.activePostProcessing = null;
    this.pendingRefinementByUtterance.clear();
    const controllers = new Set([
      ...pending.map((item) => item.controller),
      ...operation ? [operation.controller] : [],
    ]);
    for (const controller of controllers) {
      if (!controller.signal.aborted) {
        controller.abort(new PostEditCancelledError(message));
      }
    }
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
        this.beginTransportSession();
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
        if (segment) {
          if (this.snapshot.settings.postEditEnabled) {
            await this.routeRefinedSegment(segment, sourceText);
          } else {
            await this.routeSegment(segment, sourceText);
          }
        }
        this.publish();
        return;
      }
      case "transcript.final": {
        const final = this.assembler.ingest(event);
        if (final) {
          if (this.snapshot.settings.postEditEnabled) {
            await this.routeRefinedFinal(final);
          } else {
            await this.routeFinal(final);
          }
        }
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
        targetMode: this.sessionTargetMode,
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
        targetMode: this.sessionTargetMode,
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
      targetMode: this.sessionTargetMode,
    });
  }

  private async routeRefinedSegment(
    segment: TranscriptUpdate,
    sourceText: string,
  ): Promise<void> {
    const delivered = this.deliveredTextByUtterance.get(segment.utteranceId) ?? "";
    const scanned = this.refinementScanTextByUtterance.get(segment.utteranceId) ?? delivered;
    const difference = appendOnlyDifference(scanned, segment.text);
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
      let status: CommandLogEntry["status"] = "blocked";
      let prefixRoute: TranscriptEntry["route"] | null = null;

      if (matched.command.consumeTranscript) {
        const prefix = appendOnlyDifference(delivered, scanned);
        if (prefix?.trim()) {
          prefixRoute = await this.commitRefinedSlice(
            segment.utteranceId,
            prefix,
            scanned,
            false,
          );
        }
        if (prefixRoute !== "blocked") {
          status = await this.runCommand(matched.command);
        }
        this.cancelUtteranceRefinement(segment.utteranceId, "Command boundary reached.");
        this.deliveredTextByUtterance.set(segment.utteranceId, segment.text);
        this.refinementScanTextByUtterance.set(segment.utteranceId, segment.text);
      } else {
        status = await this.runCommand(matched.command);
        const spoken = appendOnlyDifference(delivered, segment.text);
        if (spoken !== null && spoken.trim()) {
          this.refinementScanTextByUtterance.set(segment.utteranceId, segment.text);
          this.primeRefinement(segment.utteranceId, spoken);
          prefixRoute = await this.commitRefinedSlice(
            segment.utteranceId,
            spoken,
            segment.text,
            false,
          );
        }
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
        route: status === "executed" && prefixRoute !== "blocked" ? "command" : "blocked",
        targetMode: this.sessionTargetMode,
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
        targetMode: this.sessionTargetMode,
      });
      return;
    }

    const uncommitted = appendOnlyDifference(delivered, segment.text);
    if (uncommitted === null) {
      this.cancelUtteranceRefinement(segment.utteranceId, "Transcript revision diverged.");
      this.refinementScanTextByUtterance.set(segment.utteranceId, segment.text);
    } else {
      this.refinementScanTextByUtterance.set(segment.utteranceId, segment.text);
      if (uncommitted.trim()) this.primeRefinement(segment.utteranceId, uncommitted);
    }
    this.upsertTranscript({
      id: randomUUID(),
      utteranceId: segment.utteranceId,
      text: segment.text,
      createdAt: Date.now(),
      stage: "segment",
      route: "preview",
      targetMode: this.sessionTargetMode,
    });
  }

  private async routeRefinedFinal(final: TranscriptUpdate): Promise<void> {
    this.snapshot.utteranceCount += 1;
    const segmentCommand = this.segmentCommandByUtterance.get(final.utteranceId);
    if (segmentCommand) {
      this.segmentCommandByUtterance.delete(final.utteranceId);
      const command = this.snapshot.settings.commands.find(
        (candidate) => candidate.id === segmentCommand.commandId,
      );
      const continuation = appendOnlyDifference(
        segmentCommand.consumedThroughText,
        final.text,
      ) ?? (command ? this.extractLeadingCommandContinuation(final.text, command) : null);
      let route: TranscriptEntry["route"] = segmentCommand.status === "executed"
        ? "command"
        : "blocked";
      if (continuation?.trim()) {
        route = await this.commitRefinedSlice(
          final.utteranceId,
          continuation,
          final.text,
          true,
        );
      } else {
        this.cancelUtteranceRefinement(final.utteranceId, "Utterance completed.");
        this.deliveredTextByUtterance.set(final.utteranceId, final.text);
        this.refinementScanTextByUtterance.set(final.utteranceId, final.text);
      }
      this.upsertTranscript({
        id: randomUUID(),
        utteranceId: final.utteranceId,
        text: continuation?.trim() ?? "",
        createdAt: Date.now(),
        stage: "final",
        route,
        targetMode: this.sessionTargetMode,
        commandId: segmentCommand.commandId,
      });
      return;
    }

    const matched = this.router.route(final.text, this.snapshot.settings.commands);
    if (matched) {
      this.cancelUtteranceRefinement(final.utteranceId, "Final result is a command.");
      const status = await this.runCommand(matched.command);
      let route: TranscriptEntry["route"] = status === "executed" ? "command" : "blocked";
      if (!matched.command.consumeTranscript) {
        this.primeRefinement(final.utteranceId, final.text);
        route = await this.commitRefinedSlice(
          final.utteranceId,
          final.text,
          final.text,
          true,
        );
      } else {
        this.deliveredTextByUtterance.set(final.utteranceId, final.text);
        this.refinementScanTextByUtterance.set(final.utteranceId, final.text);
      }
      this.upsertTranscript({
        id: randomUUID(),
        utteranceId: final.utteranceId,
        text: matched.command.consumeTranscript ? "" : final.text,
        createdAt: Date.now(),
        stage: "final",
        route,
        targetMode: this.sessionTargetMode,
        commandId: matched.command.id,
      });
      return;
    }

    const delivered = this.deliveredTextByUtterance.get(final.utteranceId) ?? "";
    const source = appendOnlyDifference(delivered, final.text);
    let route: TranscriptEntry["route"] = "blocked";
    if (source !== null) {
      this.primeRefinement(final.utteranceId, source);
      route = await this.commitRefinedSlice(
        final.utteranceId,
        source,
        final.text,
        true,
      );
    } else {
      this.cancelUtteranceRefinement(final.utteranceId, "Final transcript diverged.");
      this.deliveredTextByUtterance.set(final.utteranceId, final.text);
      this.refinementScanTextByUtterance.set(final.utteranceId, final.text);
    }
    this.upsertTranscript({
      id: randomUUID(),
      utteranceId: final.utteranceId,
      text: final.text,
      createdAt: Date.now(),
      stage: "final",
      route,
      targetMode: this.sessionTargetMode,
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
        targetMode: this.sessionTargetMode,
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
          targetMode: this.sessionTargetMode,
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
        targetMode: this.sessionTargetMode,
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
      targetMode: this.sessionTargetMode,
    });
  }

  private primeRefinement(
    utteranceId: string,
    sourceText: string,
  ): PendingRefinement | null {
    const clean = sourceText.trim();
    if (!clean || !this.snapshot.settings.postEditEnabled) return null;
    const current = this.pendingRefinementByUtterance.get(utteranceId);
    if (current?.sourceText === clean) return current;
    if (current && !current.controller.signal.aborted) {
      current.controller.abort(new PostEditCancelledError("A newer transcript revision arrived."));
    }

    const controller = new AbortController();
    const pending: PendingRefinement = {
      sourceText: clean,
      controller,
      promise: Promise.resolve({
        state: "cancelled" as const,
        text: clean,
        error: null,
      }),
      settled: false,
    };
    pending.promise = (async (): Promise<RefinementOutcome> => {
      try {
        const context = await this.getRefinementContext(controller.signal);
        controller.signal.throwIfAborted();
        const corrected = await this.authBroker.postEdit(
          clean,
          controller.signal,
          context,
          this.snapshot.settings.postEditModel,
          this.snapshot.settings.postEditReasoningEffort,
        );
        controller.signal.throwIfAborted();
        return {
          state: "succeeded",
          text: corrected.trim() || clean,
          error: null,
        };
      } catch (error) {
        if (controller.signal.aborted || error instanceof PostEditCancelledError) {
          return { state: "cancelled", text: clean, error: null };
        }
        if (error instanceof PostEditTimeoutError) {
          return { state: "timed-out", text: clean, error: error.message };
        }
        return {
          state: "failed",
          text: clean,
          error: error instanceof Error ? error.message : "Live correction failed.",
        };
      }
    })().then((outcome) => {
      pending.settled = true;
      return outcome;
    });
    this.pendingRefinementByUtterance.set(utteranceId, pending);
    return pending;
  }

  private async commitRefinedSlice(
    utteranceId: string,
    sourceText: string,
    throughText: string,
    final: boolean,
  ): Promise<TranscriptEntry["route"]> {
    const clean = sourceText.trim();
    if (!clean) {
      this.deliveredTextByUtterance.set(utteranceId, throughText);
      this.refinementScanTextByUtterance.set(utteranceId, throughText);
      return this.snapshot.settings.outputMode === "scratch" ? "scratch" : "inserted";
    }

    let refined: string;
    try {
      refined = await this.resolveRefinedText(utteranceId, clean);
    } catch (error) {
      if (error instanceof PostEditCancelledError) return "blocked";
      refined = clean;
    }

    if (
      this.sessionTargetMode === "configured" &&
      this.snapshot.settings.outputMode === "scratch" &&
      !this.sessionTargetBundleIds
    ) {
      this.snapshot.scratchText = appendUtterance(this.snapshot.scratchText, refined);
      this.deliveredTextByUtterance.set(utteranceId, throughText);
      this.refinementScanTextByUtterance.set(utteranceId, throughText);
      this.recordRefinementContext(refined);
      return "scratch";
    }

    try {
      const targets = this.resolveTargetBundleIds(this.snapshot.settings.targetBundleIds);
      await this.actionBridge.insertText(
        `${refined}${final ? " " : ""}`,
        targets,
        this.sessionTargetContextId ?? undefined,
        this.sessionTargetMode,
      );
      this.deliveredTextByUtterance.set(utteranceId, throughText);
      this.refinementScanTextByUtterance.set(utteranceId, throughText);
      this.recordRefinementContext(refined);
      return "inserted";
    } catch {
      return "blocked";
    }
  }

  private async resolveRefinedText(
    utteranceId: string,
    sourceText: string,
  ): Promise<string> {
    const pending = this.primeRefinement(utteranceId, sourceText);
    if (!pending) return sourceText;

    let operation: PostProcessingOperation | null = null;
    if (!pending.settled) {
      this.clearPostProcessingResetTimer();
      operation = { id: randomUUID(), controller: pending.controller };
      this.activePostProcessing = operation;
      this.snapshot.postProcessing = true;
      this.snapshot.postProcessingState = "correcting";
      this.snapshot.postProcessingStartedAt = Date.now();
      this.snapshot.error = null;
      this.publish();
    }

    const outcome = await pending.promise;
    if (this.pendingRefinementByUtterance.get(utteranceId) === pending) {
      this.pendingRefinementByUtterance.delete(utteranceId);
    }
    if (operation && this.isPostProcessingCurrent(operation)) {
      this.finishPostProcessing(operation, outcome.state);
    }

    if (outcome.state === "cancelled") {
      throw new PostEditCancelledError();
    }
    if (outcome.state === "timed-out") {
      this.snapshot.error = `Live correction exceeded ${POST_EDIT_TIMEOUT_MS / 1_000} seconds. Raw transcript was inserted.`;
      this.publish();
    } else if (outcome.state === "failed") {
      this.snapshot.error = `${outcome.error ?? "Live correction failed."} Raw transcript was inserted.`;
      this.publish();
    }
    return outcome.text;
  }

  private async getRefinementContext(signal: AbortSignal): Promise<string> {
    if (this.refinementContextText !== null) {
      return this.refinementContextText.slice(-REFINEMENT_CONTEXT_LIMIT);
    }
    const epoch = this.refinementContextEpoch;
    if (!this.refinementContextPromise) {
      if (this.snapshot.settings.outputMode === "scratch" && !this.sessionTargetBundleIds) {
        this.refinementContextPromise = Promise.resolve(this.snapshot.scratchText);
      } else if (this.sessionTargetContextId) {
        const targets = this.resolveTargetBundleIds(this.snapshot.settings.targetBundleIds);
        this.refinementContextPromise = this.actionBridge.readText(
          targets,
          this.sessionTargetContextId,
        ).catch(() => "");
      } else {
        this.refinementContextPromise = Promise.resolve("");
      }
    }
    const context = (await this.refinementContextPromise).slice(-REFINEMENT_CONTEXT_LIMIT);
    signal.throwIfAborted();
    if (epoch === this.refinementContextEpoch) this.refinementContextText = context;
    return epoch === this.refinementContextEpoch ? context : "";
  }

  private recordRefinementContext(text: string): void {
    const current = this.refinementContextText ?? "";
    this.refinementContextText = appendUtterance(current, text).slice(-REFINEMENT_CONTEXT_LIMIT);
  }

  private invalidateRefinementContext(): void {
    this.refinementContextEpoch += 1;
    this.refinementContextText = null;
    this.refinementContextPromise = null;
  }

  private cancelUtteranceRefinement(utteranceId: string, message: string): void {
    const pending = this.pendingRefinementByUtterance.get(utteranceId);
    if (!pending) return;
    this.pendingRefinementByUtterance.delete(utteranceId);
    if (!pending.controller.signal.aborted) {
      pending.controller.abort(new PostEditCancelledError(message));
    }
  }

  private extractLeadingCommandContinuation(
    text: string,
    command: CommandDefinition,
  ): string | null {
    const clean = text.trim();
    const folded = clean.toLocaleLowerCase();
    for (const phrase of command.phrases) {
      const candidate = phrase.trim();
      if (!candidate || !folded.startsWith(candidate.toLocaleLowerCase())) continue;
      const boundary = clean.slice(candidate.length, candidate.length + 1);
      if (boundary && !/[\s,.;:!?…。，、！？]/u.test(boundary)) continue;
      return clean.slice(candidate.length).replace(/^[\s,.;:!?…。，、！？]+/u, "");
    }
    return null;
  }

  private async commitTranscript(
    update: TranscriptUpdate,
    final: boolean,
    terminateDivergentFinal = true,
    trimConsumedCommandBoundary = false,
  ): Promise<TranscriptEntry["route"]> {
    const previous = this.deliveredTextByUtterance.get(update.utteranceId) ?? "";
    const difference = appendOnlyDifference(previous, update.text);

    if (
      this.sessionTargetMode === "configured" &&
      this.snapshot.settings.outputMode === "scratch" &&
      !this.sessionTargetBundleIds
    ) {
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
          const targets = this.resolveTargetBundleIds(this.snapshot.settings.targetBundleIds);
          await this.actionBridge.insertText(
            " ",
            targets,
            this.sessionTargetContextId ?? undefined,
            this.sessionTargetMode,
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
      const targets = this.resolveTargetBundleIds(this.snapshot.settings.targetBundleIds);
      await this.actionBridge.insertText(
        payload,
        targets,
        this.sessionTargetContextId ?? undefined,
        this.sessionTargetMode,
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
    const targets = this.resolveTargetBundleIds(command.targetBundleIds);
    const targetContextId = this.sessionTargetContextId ?? undefined;
    try {
      await this.actionBridge.execute(
        command,
        targets,
        targetContextId,
        this.sessionTargetMode,
      );
      if (command.action.key === "return") this.invalidateRefinementContext();
    } catch {
      status = "blocked";
      this.snapshot.error = "The voice command could not be sent to the captured target.";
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
    for (const pending of this.pendingRefinementByUtterance.values()) {
      if (!pending.controller.signal.aborted) {
        pending.controller.abort(new PostEditCancelledError("Dictation state was reset."));
      }
    }
    this.pendingRefinementByUtterance.clear();
    this.activePostProcessing = null;
    this.snapshot.postProcessing = false;
    this.snapshot.postProcessingState = "idle";
    this.snapshot.postProcessingStartedAt = null;
    this.assembler.reset();
    this.deliveredTextByUtterance.clear();
    this.refinementScanTextByUtterance.clear();
    this.segmentCommandByUtterance.clear();
    this.router.reset();
    this.sessionTargetBundleIds = null;
    this.sessionTargetContextId = null;
    this.sessionTargetMode = "configured";
    this.invalidateRefinementContext();
  }

  private beginTransportSession(): void {
    this.assembler.reset();
    this.deliveredTextByUtterance.clear();
    this.segmentCommandByUtterance.clear();
    this.refinementScanTextByUtterance.clear();
  }

  private setSessionTarget(
    targetMode: CaptureTargetMode,
    targetBundleId: string | undefined,
    targetContextId: string | undefined,
  ): void {
    this.sessionTargetMode = targetMode;
    if (targetMode === "live") {
      this.sessionTargetBundleIds = null;
      this.sessionTargetContextId = null;
      this.snapshot.activeTargetBundleId = null;
      return;
    }
    const valid = typeof targetBundleId === "string" &&
      targetBundleId.length > 0 &&
      targetBundleId.length <= 240 &&
      /^[A-Za-z0-9.-]+$/.test(targetBundleId) &&
      targetBundleId !== "local.minkyu.CodexVoiceControl" &&
      targetBundleId !== "local.minkyu.CodexVoiceActionHelper";
    this.sessionTargetBundleIds = valid ? [targetBundleId] : null;
    const validContextId = valid &&
      typeof targetContextId === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(targetContextId)
      ? targetContextId.toLowerCase()
      : null;
    if (targetMode === "pinned" && (!valid || !validContextId)) {
      throw new Error("Control+Fn could not pin the focused editable field.");
    }
    this.sessionTargetContextId = validContextId;
    this.snapshot.activeTargetBundleId = valid
      ? targetBundleId
      : this.snapshot.settings.targetBundleIds[0] ?? null;
  }

  private resolveTargetBundleIds(fallback: string[]): string[] {
    if (this.sessionTargetMode === "live") return [];
    return this.sessionTargetBundleIds ?? fallback;
  }

  private fail(error: unknown): void {
    this.cancelPendingAction("Voice capture failed.");
    this.snapshot.phase = "error";
    this.snapshot.error = error instanceof Error ? error.message : "Cursay stopped unexpectedly.";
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
