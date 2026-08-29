import { EventEmitter } from "node:events";
import { access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { AuthState } from "../../shared/contracts.js";

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

interface TokenLease {
  token: string;
  expiresAt: number | null;
}

const TOKEN_KEYS = new Set(["token", "accessToken", "authToken", "access_token"]);

function findToken(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (TOKEN_KEYS.has(key) && typeof item === "string" && item.length > 80) return item;
    const nested = findToken(item);
    if (nested) return nested;
  }
  return null;
}

function jwtExpiry(token: string): number | null {
  try {
    const encoded = token.split(".")[1];
    if (!encoded) return null;
    const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(Buffer.from(normalized, "base64").toString("utf8")) as {
      exp?: unknown;
    };
    return typeof payload.exp === "number" ? payload.exp * 1_000 : null;
  } catch {
    return null;
  }
}

async function firstExecutable(candidates: string[]): Promise<string> {
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next known local location.
    }
  }
  throw new Error("Codex CLI was not found. Install Codex or set CODEX_CLI_PATH.");
}

export class CodexAuthBroker extends EventEmitter {
  private child: ChildProcessWithoutNullStreams | null = null;
  private startPromise: Promise<void> | null = null;
  private nextId = 1;
  private stdoutBuffer = "";
  private readonly pending = new Map<number, PendingRequest>();
  private lease: TokenLease | null = null;
  private state: AuthState = "idle";

  getState(): AuthState {
    return this.state;
  }

  async getToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.lease &&
      (this.lease.expiresAt === null || this.lease.expiresAt - now > 5 * 60_000)
    ) {
      return this.lease.token;
    }

    this.setState("connecting");
    try {
      await this.ensureServer();
      const result = await this.sendRequest("getAuthStatus", {
        includeToken: true,
        refreshToken: forceRefresh,
      });
      const token = findToken(result);
      if (!token) throw new Error("Codex is not signed in with a usable ChatGPT session.");
      this.lease = { token, expiresAt: jwtExpiry(token) };
      this.setState("ready");
      return token;
    } catch (error) {
      this.lease = null;
      this.setState("error");
      throw error instanceof Error ? error : new Error("Codex authentication failed.");
    }
  }

  invalidate(): void {
    this.lease = null;
    this.setState("expired");
  }

  async dispose(): Promise<void> {
    this.lease = null;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error("Codex app-server stopped."));
    }
    this.pending.clear();
    this.child?.kill("SIGTERM");
    this.child = null;
    this.startPromise = null;
    this.setState("idle");
  }

  private setState(state: AuthState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit("state", state);
  }

  private async ensureServer(): Promise<void> {
    if (this.startPromise) {
      await this.startPromise;
      return;
    }
    if (this.child) return;
    if (!this.startPromise) {
      this.startPromise = this.startServer().finally(() => {
        this.startPromise = null;
      });
    }
    await this.startPromise;
  }

  private async startServer(): Promise<void> {
    const executable = await firstExecutable(
      [
        process.env.CODEX_CLI_PATH,
        "/Applications/ChatGPT.app/Contents/Resources/codex",
        path.join(os.homedir(), ".local", "bin", "codex"),
        "/opt/homebrew/bin/codex",
        "/usr/local/bin/codex",
      ].filter((item): item is string => Boolean(item)),
    );

    const child = spawn(executable, ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1" },
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.consumeStdout(chunk));
    child.stderr.resume();
    child.once("error", () => this.handleExit("Codex app-server could not start."));
    child.once("exit", () => this.handleExit("Codex app-server exited."));

    await this.sendRequest(
      "initialize",
      {
        clientInfo: {
          name: "codex-voice-control",
          title: "Codex Voice Control",
          version: "0.1.0",
        },
        capabilities: { experimentalApi: true },
      },
      10_000,
      false,
    );
    this.write({ method: "initialized", params: {} });
  }

  private async sendRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = 10_000,
    ensure = true,
  ): Promise<unknown> {
    if (ensure) await this.ensureServer();
    if (!this.child?.stdin.writable) throw new Error("Codex app-server is unavailable.");

    const id = this.nextId++;
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server request timed out: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    this.write({ id, method, params });
    return promise;
  }

  private write(message: Record<string, unknown>): void {
    this.child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private consumeStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    while (true) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message: { id?: unknown; result?: unknown; error?: unknown };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      if (typeof message.id !== "number") continue;
      const request = this.pending.get(message.id);
      if (!request) continue;
      clearTimeout(request.timer);
      this.pending.delete(message.id);
      if (message.error) request.reject(new Error("Codex app-server rejected the request."));
      else request.resolve(message.result);
    }
  }

  private handleExit(message: string): void {
    this.child = null;
    this.lease = null;
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(message));
    }
    this.pending.clear();
    this.setState("error");
  }
}
