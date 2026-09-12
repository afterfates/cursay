import { EventEmitter } from "node:events";
import { chmod, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AuthState } from "../../shared/contracts.js";
import type { PostEditOptions } from "../../shared/post-edit.js";

interface TokenLease {
  token: string;
  accountId: string | null;
  expiresAt: number | null;
}

interface CodexAuthDocument {
  tokens?: {
    access_token?: unknown;
    account_id?: unknown;
    id_token?: unknown;
    refresh_token?: unknown;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

interface LoadedCodexAuth {
  document: CodexAuthDocument;
  path: string;
  lease: TokenLease;
  refreshToken: string | null;
}

const CHATGPT_CODEX_RESPONSES_URL = "https://chatgpt.com/backend-api/codex/responses";
const CHATGPT_ACCOUNT_ID_CLAIM = "https://api.openai.com/auth.chatgpt_account_id";
const CHATGPT_OAUTH_TOKEN_URL = "https://auth.openai.com/oauth/token";
const CODEX_OAUTH_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
export const POST_EDIT_TIMEOUT_MS = 30_000;


export const POST_EDIT_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    correctedText: { type: "string" },
  },
  required: ["correctedText"],
} as const;

export class PostEditCancelledError extends Error {
  constructor(message = "Post-edit was cancelled.") {
    super(message);
    this.name = "PostEditCancelledError";
  }
}

export class PostEditTimeoutError extends Error {
  constructor() {
    super(`Post-edit timed out after ${POST_EDIT_TIMEOUT_MS / 1_000} seconds.`);
    this.name = "PostEditTimeoutError";
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function parsePostEditResponse(value: string): string {
  const parsed = JSON.parse(value) as { correctedText?: unknown };
  if (typeof parsed.correctedText !== "string") {
    throw new Error("Codex post-edit response did not include correctedText.");
  }
  return parsed.correctedText;
}

export function buildPostEditRequest(
  text: string,
  options: PostEditOptions,
): Record<string, unknown> {
  return {
    model: options.model,
    instructions: options.prompt,
    input: [{
      type: "message",
      role: "user",
      content: [{
        type: "input_text",
        text: `<dictation_text>${escapeXml(text)}</dictation_text>`,
      }],
    }],
    tools: [],
    tool_choice: "auto",
    parallel_tool_calls: false,
    ...(options.reasoningEffort === "default" ? {} : { reasoning: { effort: options.reasoningEffort } }),
    store: false,
    stream: true,
    include: [],
    text: {
      format: {
        type: "json_schema",
        name: "post_edit",
        strict: false,
        schema: POST_EDIT_OUTPUT_SCHEMA,
      },
    },
  };
}

export function parsePostEditSse(value: string): string {
  let output = "";
  for (const line of value.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    let event: { type?: unknown; delta?: unknown };
    try {
      event = JSON.parse(data) as typeof event;
    } catch {
      continue;
    }
    if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
      output += event.delta;
    }
  }
  if (!output) throw new Error("Direct Responses post-edit returned no output text.");
  return parsePostEditResponse(output);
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

function jwtAccountId(token: string): string | null {
  try {
    const encoded = token.split(".")[1];
    if (!encoded) return null;
    const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as {
      [CHATGPT_ACCOUNT_ID_CLAIM]?: unknown;
    };
    return typeof payload[CHATGPT_ACCOUNT_ID_CLAIM] === "string"
      ? payload[CHATGPT_ACCOUNT_ID_CLAIM]
      : null;
  } catch {
    return null;
  }
}

async function readCodexAuthFile(): Promise<LoadedCodexAuth | null> {
  try {
    const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
    const authPath = path.join(codexHome, "auth.json");
    const parsed = JSON.parse(await readFile(authPath, "utf8")) as CodexAuthDocument;
    const token = parsed.tokens?.access_token;
    if (typeof token !== "string" || token.length < 80) return null;
    const explicitAccountId = parsed.tokens?.account_id;
    return {
      document: parsed,
      path: authPath,
      lease: {
        token,
        accountId: typeof explicitAccountId === "string"
          ? explicitAccountId
          : jwtAccountId(token),
        expiresAt: jwtExpiry(token),
      },
      refreshToken: typeof parsed.tokens?.refresh_token === "string"
        ? parsed.tokens.refresh_token
        : null,
    };
  } catch {
    return null;
  }
}

async function refreshCodexAuth(auth: LoadedCodexAuth): Promise<TokenLease> {
  if (!auth.refreshToken) {
    throw new Error("Codex ChatGPT refresh token is unavailable. Sign in to Codex again.");
  }

  const response = await fetch(CHATGPT_OAUTH_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: CODEX_OAUTH_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: auth.refreshToken,
    }),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    throw new Error(`Codex ChatGPT token refresh failed with HTTP ${response.status}.`);
  }

  const refreshed = await response.json() as {
    access_token?: unknown;
    id_token?: unknown;
    refresh_token?: unknown;
  };
  const token = typeof refreshed.access_token === "string"
    ? refreshed.access_token
    : auth.lease.token;
  const tokens = auth.document.tokens ?? {};
  auth.document.tokens = {
    ...tokens,
    access_token: token,
    id_token: typeof refreshed.id_token === "string" ? refreshed.id_token : tokens.id_token,
    refresh_token: typeof refreshed.refresh_token === "string"
      ? refreshed.refresh_token
      : tokens.refresh_token,
    account_id: typeof tokens.account_id === "string"
      ? tokens.account_id
      : jwtAccountId(token),
  };
  auth.document.last_refresh = new Date().toISOString();
  await writeFile(auth.path, `${JSON.stringify(auth.document, null, 2)}\n`, { mode: 0o600 });
  await chmod(auth.path, 0o600);

  return {
    token,
    accountId: typeof auth.document.tokens.account_id === "string"
      ? auth.document.tokens.account_id
      : jwtAccountId(token),
    expiresAt: jwtExpiry(token),
  };
}

export class CodexAuthBroker extends EventEmitter {
  private lease: TokenLease | null = null;
  private refreshPromise: Promise<TokenLease> | null = null;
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
      const auth = await readCodexAuthFile();
      if (!auth) {
        throw new Error("Codex is not signed in with a usable ChatGPT session.");
      }
      this.lease = !forceRefresh && (
        auth.lease.expiresAt === null || auth.lease.expiresAt - now > 5 * 60_000
      )
        ? auth.lease
        : await this.refreshAuth(auth);
      this.setState("ready");
      return this.lease.token;
    } catch (error) {
      this.lease = null;
      this.setState("error");
      throw error instanceof Error ? error : new Error("Codex authentication failed.");
    }
  }

  async postEdit(
    text: string,
    options: PostEditOptions,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!text) return text;
    const timeoutSignal = AbortSignal.timeout(POST_EDIT_TIMEOUT_MS);
    const requestSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    try {
      requestSignal.throwIfAborted();
      let response = await this.sendDirectPostEdit(
        text,
        options,
        false,
        requestSignal,
      );
      if (response.status === 401) {
        await response.body?.cancel();
        this.invalidate();
        response = await this.sendDirectPostEdit(
          text,
          options,
          true,
          requestSignal,
        );
      }
      const body = await response.text();
      if (!response.ok) {
        throw new Error(`Direct Responses post-edit failed with HTTP ${response.status}.`);
      }
      return parsePostEditSse(body);
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason instanceof PostEditCancelledError
          ? signal.reason
          : new PostEditCancelledError();
      }
      if (timeoutSignal.aborted) throw new PostEditTimeoutError();
      throw error;
    }
  }

  invalidate(): void {
    this.lease = null;
    this.setState("expired");
  }

  async dispose(): Promise<void> {
    this.lease = null;
    this.refreshPromise = null;
    this.setState("idle");
  }

  private setState(state: AuthState): void {
    if (this.state === state) return;
    this.state = state;
    this.emit("state", state);
  }

  private async sendDirectPostEdit(
    text: string,
    options: PostEditOptions,
    forceRefresh: boolean,
    signal: AbortSignal,
  ): Promise<Response> {
    const token = await this.getToken(forceRefresh);
    signal.throwIfAborted();
    const accountId = this.lease?.accountId ?? jwtAccountId(token);
    if (!accountId) throw new Error("Codex ChatGPT account ID is unavailable.");
    return fetch(CHATGPT_CODEX_RESPONSES_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "ChatGPT-Account-ID": accountId,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(buildPostEditRequest(text, options)),
      signal,
    });
  }

  private async refreshAuth(auth: LoadedCodexAuth): Promise<TokenLease> {
    if (!this.refreshPromise) {
      this.refreshPromise = refreshCodexAuth(auth).finally(() => {
        this.refreshPromise = null;
      });
    }
    return this.refreshPromise;
  }
}
