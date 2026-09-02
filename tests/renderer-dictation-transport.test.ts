import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const ipcRenderer = vi.hoisted(() => ({
  invoke: vi.fn(),
  send: vi.fn(),
}));

vi.mock("electron", () => ({ ipcRenderer }));

import { RendererDictationTransport } from "../electron/RendererDictationTransport";

type SocketEvent = "open" | "message" | "error" | "close";
type SocketListener = (event: { data?: unknown }) => void;

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly sent: string[] = [];
  readyState = FakeWebSocket.CONNECTING;
  private readonly listeners = new Map<SocketEvent, Array<{
    listener: SocketListener;
    once: boolean;
  }>>();

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    sockets.push(this);
  }

  addEventListener(
    type: SocketEvent,
    listener: SocketListener,
    options?: { once?: boolean },
  ): void {
    const current = this.listeners.get(type) ?? [];
    current.push({ listener, once: options?.once === true });
    this.listeners.set(type, current);
  }

  send(value: string): void {
    this.sent.push(value);
  }

  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", {});
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", {});
  }

  message(value: Record<string, unknown>): void {
    this.emit("message", { data: JSON.stringify(value) });
  }

  private emit(type: SocketEvent, event: { data?: unknown }): void {
    const current = this.listeners.get(type) ?? [];
    this.listeners.set(type, current.filter(({ once }) => !once));
    for (const { listener } of current) listener(event);
  }
}

const sockets: FakeWebSocket[] = [];

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function startEvent(id: string): Record<string, unknown> {
  return {
    type: "session.started",
    session: {
      session_id: id,
      status: "active",
      config: {
        provider_mode: "streaming_sse",
        transcript_delivery_mode: "segment",
      },
    },
  };
}

describe("RendererDictationTransport rollover", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    sockets.length = 0;
    ipcRenderer.invoke.mockReset();
    ipcRenderer.send.mockReset();
    ipcRenderer.invoke.mockImplementation((channel: string, request?: unknown) => {
      if (channel === "voice:prepare-dictation") {
        return Promise.resolve({
          connection: {
            websocketUrl: "wss://example.test/dictation",
            protocols: ["chatgpt-dictation", "openai-bearer.test", "codex-desktop"],
            sessionStart: { type: "session.start", config: {} },
          },
          snapshot: {},
          request,
        });
      }
      return Promise.resolve({});
    });
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("keeps audio on the old socket until a replacement is ready", async () => {
    const transport = new RendererDictationTransport();
    const starting = transport.start({ sampleRate: 48_000, targetMode: "live" });
    await flushPromises();

    expect(sockets).toHaveLength(1);
    sockets[0]!.open();
    sockets[0]!.message(startEvent("session-1"));
    await starting;
    sockets[0]!.message({ type: "speech.started", utterance_id: "utterance-1" });

    vi.advanceTimersByTime(270_000);
    await flushPromises();
    expect(sockets).toHaveLength(2);

    transport.sendAudio(new Uint8Array([1, 2]).buffer);
    expect(sockets[0]!.sent.at(-1)).toContain("audio.append");
    expect(sockets[1]!.sent).toEqual([]);

    sockets[1]!.open();
    sockets[1]!.message(startEvent("session-2"));
    await flushPromises();
    transport.sendAudio(new Uint8Array([3, 4]).buffer);

    expect(sockets[0]!.sent.at(-1)).toContain("audio.append");
    expect(sockets[1]!.sent.some((value) => value.includes("audio.append"))).toBe(false);

    sockets[0]!.message({
      type: "transcript.final",
      utterance_id: "utterance-1",
      revision: 1,
      text: "발화 경계",
    });
    await flushPromises();
    transport.sendAudio(new Uint8Array([3, 4]).buffer);

    expect(sockets[0]!.sent.some((value) => value.includes("session.close"))).toBe(true);
    expect(sockets[1]!.sent.at(-1)).toContain("audio.append");
    const plannedRequest = ipcRenderer.invoke.mock.calls
      .filter(([channel]) => channel === "voice:prepare-dictation")
      .at(-1)?.[1] as { reconnectMode?: string };
    expect(plannedRequest.reconnectMode).toBe("planned");

    transport.dispose();
  });

  it("buffers audio while recovering an unexpected disconnect", async () => {
    const transport = new RendererDictationTransport();
    const starting = transport.start({ sampleRate: 48_000, targetMode: "live" });
    await flushPromises();
    sockets[0]!.open();
    sockets[0]!.message(startEvent("session-1"));
    await starting;

    sockets[0]!.close();
    transport.sendAudio(new Uint8Array([7, 8]).buffer);
    await flushPromises();
    expect(sockets).toHaveLength(2);

    sockets[1]!.open();
    sockets[1]!.message(startEvent("session-2"));
    await flushPromises();

    expect(sockets[1]!.sent.some((value) => value.includes("audio.append"))).toBe(true);
    const recoveryRequest = ipcRenderer.invoke.mock.calls
      .filter(([channel]) => channel === "voice:prepare-dictation")
      .at(-1)?.[1] as { reconnectMode?: string };
    expect(recoveryRequest.reconnectMode).toBe("recovery");

    transport.dispose();
  });
});
