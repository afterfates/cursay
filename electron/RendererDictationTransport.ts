import { ipcRenderer } from "electron";
import type {
  CaptureTargetMode,
  DictationPrepareRequest,
  DictationPrepareResult,
  DictationTransportFailureCode,
  StartListeningRequest,
  VoiceSnapshot,
} from "../shared/contracts.js";

const SESSION_ROLLOVER_MS = 270_000;
const SESSION_START_TIMEOUT_MS = 10_000;
const SESSION_CLOSE_TIMEOUT_MS = 2_000;

class RendererTransportError extends Error {
  constructor(
    message: string,
    readonly code: DictationTransportFailureCode,
  ) {
    super(message);
  }
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function parseServerEvent(data: unknown): Record<string, unknown> {
  if (typeof data !== "string") {
    throw new RendererTransportError(
      "Dictation returned a non-text event.",
      "protocol-error",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(data);
  } catch {
    throw new RendererTransportError(
      "Dictation returned invalid JSON.",
      "protocol-error",
    );
  }
  if (!value || typeof value !== "object" || typeof (value as { type?: unknown }).type !== "string") {
    throw new RendererTransportError(
      "Dictation returned an invalid event.",
      "protocol-error",
    );
  }
  return value as Record<string, unknown>;
}

export class RendererDictationTransport {
  private socket: WebSocket | null = null;
  private generation = 0;
  private sampleRate = 48_000;
  private targetMode: CaptureTargetMode = "configured";
  private targetBundleId: string | undefined;
  private targetContextId: string | undefined;
  private sessionStarted = false;
  private expectedClose = false;
  private stopping = false;
  private starting = false;
  private reconnecting = false;
  private rolloverTimer: ReturnType<typeof setTimeout> | null = null;
  private closeResolver: (() => void) | null = null;
  private pendingFrames: ArrayBuffer[] = [];
  private pendingBytes = 0;
  private operation: Promise<void> = Promise.resolve();

  start(request: StartListeningRequest): Promise<VoiceSnapshot> {
    this.starting = true;
    return this.enqueue(async () => {
      if (this.sessionStarted && this.socket?.readyState === WebSocket.OPEN) {
        return ipcRenderer.invoke("voice:get-snapshot") as Promise<VoiceSnapshot>;
      }
      this.sampleRate = request.sampleRate;
      this.targetMode = request.targetMode ?? "configured";
      this.targetBundleId = request.targetBundleId;
      this.targetContextId = request.targetContextId;
      this.stopping = false;
      this.clearRollover();
      try {
        return await this.connectWithRefreshRetry(false);
      } catch (error) {
        const failure = error instanceof RendererTransportError
          ? error
          : new RendererTransportError("Dictation connection failed.", "connection-failed");
        await this.reportFailure(failure.code);
        throw new Error(failure.message);
      }
    }).finally(() => {
      this.starting = false;
    });
  }

  stop(): Promise<VoiceSnapshot> {
    return this.enqueue(async () => {
      this.stopping = true;
      this.clearRollover();
      await this.closeCurrent(true);
      this.clearPendingFrames();
      this.targetMode = "configured";
      this.targetBundleId = undefined;
      this.targetContextId = undefined;
      const snapshot = await ipcRenderer.invoke("voice:stop") as VoiceSnapshot;
      this.stopping = false;
      return snapshot;
    });
  }

  sendAudio(buffer: ArrayBuffer): void {
    if (this.stopping || buffer.byteLength === 0) return;
    const socket = this.socket;
    if (this.sessionStarted && socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({ type: "audio.append", audio: toBase64(buffer) }));
      return;
    }
    if (this.starting || socket || this.rolloverTimer || this.reconnecting) {
      this.queueFrame(buffer);
    }
  }

  dispose(): void {
    this.stopping = true;
    this.starting = false;
    this.clearRollover();
    this.generation += 1;
    this.socket?.close();
    this.socket = null;
    this.sessionStarted = false;
    this.closeResolver?.();
    this.closeResolver = null;
    this.clearPendingFrames();
  }

  private async connectWithRefreshRetry(rollover: boolean): Promise<VoiceSnapshot> {
    try {
      return await this.openSession(false, rollover);
    } catch (error) {
      if (!(error instanceof RendererTransportError)) throw error;
      await this.closeCurrent(false);
      return this.openSession(true, false);
    }
  }

  private async openSession(forceRefresh: boolean, rollover: boolean): Promise<VoiceSnapshot> {
    const request: DictationPrepareRequest = {
      sampleRate: this.sampleRate,
      targetMode: this.targetMode,
      targetBundleId: this.targetBundleId,
      targetContextId: this.targetContextId,
      forceRefresh,
      rollover,
    };
    const prepared = await ipcRenderer.invoke(
      "voice:prepare-dictation",
      request,
    ) as DictationPrepareResult;
    const protocols = [...prepared.connection.protocols];
    const socket = new WebSocket(prepared.connection.websocketUrl, protocols);
    protocols.fill("");
    prepared.connection.protocols[1] = "";

    const generation = ++this.generation;
    this.socket = socket;
    this.sessionStarted = false;
    this.expectedClose = false;

    await new Promise<void>((resolve, reject) => {
      let startupSettled = false;
      const settleResolve = () => {
        if (startupSettled) return;
        startupSettled = true;
        clearTimeout(timer);
        resolve();
      };
      const settleReject = (error: RendererTransportError) => {
        if (startupSettled) return;
        startupSettled = true;
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => {
        this.expectedClose = true;
        socket.close();
        settleReject(new RendererTransportError(
          "Dictation session did not start in time.",
          "session-timeout",
        ));
      }, SESSION_START_TIMEOUT_MS);

      socket.addEventListener("open", () => {
        if (generation !== this.generation) return;
        socket.send(JSON.stringify(prepared.connection.sessionStart));
      }, { once: true });

      socket.addEventListener("message", (message) => {
        if (generation !== this.generation) return;
        let event: Record<string, unknown>;
        try {
          event = parseServerEvent(message.data);
        } catch (error) {
          const wasEstablished = this.sessionStarted;
          const failure = error instanceof RendererTransportError
            ? error
            : new RendererTransportError("Dictation protocol failed.", "protocol-error");
          this.expectedClose = true;
          socket.close();
          settleReject(failure);
          if (wasEstablished) void this.reportFailure(failure.code);
          return;
        }

        ipcRenderer.send("voice:dictation-event", event);
        if (event.type === "session.started") {
          this.sessionStarted = true;
          settleResolve();
        } else if (event.type === "session.error" && event.fatal === true) {
          this.expectedClose = true;
          socket.close();
          settleReject(new RendererTransportError(
            "The dictation session reported an error.",
            "connection-failed",
          ));
        } else if (
          event.type === "session.updated" &&
          event.session &&
          typeof event.session === "object" &&
          (event.session as { status?: unknown }).status === "closed"
        ) {
          socket.close();
        }
      });

      socket.addEventListener("error", () => {
        if (!startupSettled) {
          this.expectedClose = true;
          socket.close();
        }
        settleReject(new RendererTransportError(
          "Dictation endpoint rejected the connection.",
          "connection-failed",
        ));
      }, { once: true });

      socket.addEventListener("close", () => {
        if (generation !== this.generation) return;
        const wasExpected = this.expectedClose || this.stopping;
        this.socket = null;
        this.sessionStarted = false;
        this.closeResolver?.();
        this.closeResolver = null;
        if (!startupSettled) {
          settleReject(new RendererTransportError(
            "Dictation connection closed before the session started.",
            "connection-closed",
          ));
        } else if (!wasExpected) {
          void this.handleUnexpectedFailure(generation, "connection-closed");
        }
      }, { once: true });
    });

    const snapshot = await ipcRenderer.invoke("voice:dictation-started") as VoiceSnapshot;
    this.flushPendingFrames();
    this.scheduleRollover();
    return snapshot;
  }

  private async performRollover(): Promise<void> {
    if (this.stopping || !this.sessionStarted) return;
    this.clearRollover();
    this.sessionStarted = false;
    this.reconnecting = true;
    await this.closeCurrent(true);
    try {
      await this.connectWithRefreshRetry(true);
    } catch (error) {
      const failure = error instanceof RendererTransportError
        ? error
        : new RendererTransportError("Dictation rollover failed.", "connection-failed");
      await this.reportFailure(failure.code);
      this.clearPendingFrames();
    } finally {
      this.reconnecting = false;
    }
  }

  private async closeCurrent(graceful: boolean): Promise<void> {
    const socket = this.socket;
    if (!socket) return;
    this.expectedClose = true;
    this.sessionStarted = false;

    if (!graceful || socket.readyState !== WebSocket.OPEN) {
      this.generation += 1;
      this.socket = null;
      try {
        socket.close();
      } catch {
        // The generation guard has already detached this socket.
      }
      return;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.closeResolver = null;
        resolve();
      };
      this.closeResolver = finish;
      const timer = setTimeout(() => {
        socket.close();
        finish();
      }, SESSION_CLOSE_TIMEOUT_MS);
      socket.send(JSON.stringify({ type: "session.close" }));
    });
    if (this.socket === socket) {
      this.generation += 1;
      this.socket = null;
      socket.close();
    }
  }

  private async handleUnexpectedFailure(
    generation: number,
    code: DictationTransportFailureCode,
  ): Promise<void> {
    if (generation !== this.generation || this.expectedClose || this.stopping) return;
    this.clearRollover();
    await this.reportFailure(code);
  }

  private async reportFailure(code: DictationTransportFailureCode): Promise<void> {
    try {
      await ipcRenderer.invoke("voice:dictation-failed", code);
    } catch {
      // The renderer is already failing closed; do not leak transport internals.
    }
  }

  private scheduleRollover(): void {
    this.clearRollover();
    this.rolloverTimer = setTimeout(() => {
      void this.enqueue(() => this.performRollover());
    }, SESSION_ROLLOVER_MS);
  }

  private clearRollover(): void {
    if (this.rolloverTimer) clearTimeout(this.rolloverTimer);
    this.rolloverTimer = null;
  }

  private queueFrame(buffer: ArrayBuffer): void {
    const copy = buffer.slice(0);
    this.pendingFrames.push(copy);
    this.pendingBytes += copy.byteLength;
    const maximumBytes = Math.round(this.sampleRate * 2 * 2);
    while (this.pendingBytes > maximumBytes && this.pendingFrames.length > 0) {
      this.pendingBytes -= this.pendingFrames.shift()?.byteLength ?? 0;
    }
  }

  private flushPendingFrames(): void {
    const frames = this.pendingFrames;
    this.pendingFrames = [];
    this.pendingBytes = 0;
    for (const frame of frames) this.sendAudio(frame);
  }

  private clearPendingFrames(): void {
    this.pendingFrames = [];
    this.pendingBytes = 0;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const current = this.operation.then(task, task);
    this.operation = current.then(() => undefined, () => undefined);
    return current;
  }
}
