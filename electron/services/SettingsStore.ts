import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type CommandDefinition,
  type SettingsPatch,
} from "../../shared/contracts.js";
import { isPostEditModel, isPostEditEffort, isPostEditPrompt, validatePostEditOptions, LEGACY_POST_EDIT_PROMPT } from "../../shared/post-edit.js";

function cloneDefaults(): AppSettings {
  return structuredClone(DEFAULT_SETTINGS);
}

function sanitizeCommand(value: unknown): CommandDefinition | null {
  if (!value || typeof value !== "object") return null;
  const command = value as Partial<CommandDefinition>;
  if (
    typeof command.id !== "string" ||
    typeof command.label !== "string" ||
    !Array.isArray(command.phrases) ||
    command.phrases.some((phrase) => typeof phrase !== "string") ||
    command.action?.type !== "hotkey"
  ) {
    return null;
  }

  const allowedKeys = new Set(["return", "escape", "tab", "space"]);
  const allowedModifiers = new Set(["command", "option", "control", "shift"]);
  if (!allowedKeys.has(command.action.key)) return null;

  return {
    id: command.id.slice(0, 80),
    label: command.label.slice(0, 80),
    phrases: command.phrases.map((phrase) => phrase.slice(0, 160)).filter(Boolean).slice(0, 12),
    match: "exact-segment-or-final",
    consumeTranscript: command.consumeTranscript !== false,
    cooldownMs: Math.max(250, Math.min(60_000, Number(command.cooldownMs) || 1_000)),
    targetBundleIds: Array.isArray(command.targetBundleIds)
      ? command.targetBundleIds.filter((item): item is string => typeof item === "string").slice(0, 16)
      : ["com.openai.codex"],
    action: {
      type: "hotkey",
      key: command.action.key,
      modifiers: Array.isArray(command.action.modifiers)
        ? command.action.modifiers.filter((item) => allowedModifiers.has(item))
        : [],
    },
    enabled: command.enabled !== false,
  };
}

function parseSettings(value: unknown): AppSettings {
  const defaults = cloneDefaults();
  if (!value || typeof value !== "object") return defaults;
  const input = value as Partial<AppSettings>;
  const commands = Array.isArray(input.commands)
    ? input.commands.map(sanitizeCommand).filter((item): item is CommandDefinition => item !== null)
    : defaults.commands;

  return {
    provider: input.provider === "local-whisper" ? "local-whisper" : "codex-stream",
    outputMode: input.outputMode === "scratch" ? "scratch" : "codex",
    targetBundleIds: Array.isArray(input.targetBundleIds)
      ? input.targetBundleIds.filter((item): item is string => typeof item === "string").slice(0, 16)
      : defaults.targetBundleIds,
    silenceDurationMs: Math.max(
      300,
      Math.min(3_000, Number(input.silenceDurationMs) || defaults.silenceDurationMs),
    ),
    persistTranscriptHistory: input.persistTranscriptHistory === true,
    launchAtLogin: input.launchAtLogin === true,
    postEditEnabled: input.postEditEnabled === true,
    postEditModel: isPostEditModel(input.postEditModel) ? input.postEditModel.trim() : defaults.postEditModel,
    postEditReasoningEffort: isPostEditEffort(input.postEditReasoningEffort)
      ? input.postEditReasoningEffort.trim() : defaults.postEditReasoningEffort,
    postEditPrompt: isPostEditPrompt(input.postEditPrompt) && input.postEditPrompt !== LEGACY_POST_EDIT_PROMPT
      ? input.postEditPrompt : defaults.postEditPrompt,
    onboardingComplete: input.onboardingComplete === true,
    onboardingStep: Math.max(0, Math.min(4, Math.round(Number(input.onboardingStep) || 0))),
    commands: commands.length > 0 ? commands : defaults.commands,
  };
}

export class SettingsStore {
  private settings: AppSettings = cloneDefaults();
  private writes: Promise<unknown> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  async load(): Promise<AppSettings> {
    try {
      this.settings = parseSettings(JSON.parse(await readFile(this.filePath, "utf8")));
    } catch {
      this.settings = cloneDefaults();
    }
    return this.get();
  }

  get(): AppSettings {
    return structuredClone(this.settings);
  }

  async patch(patch: SettingsPatch): Promise<AppSettings> {
    return this.enqueue(async () => {
      const input = { ...this.settings, ...patch };
      const error = validatePostEditOptions({
        model: input.postEditModel,
        reasoningEffort: input.postEditReasoningEffort,
        prompt: input.postEditPrompt,
      });
      if (error) throw new Error(error);
      const next = parseSettings(input);
      await this.persist(next);
      this.settings = next;
      return this.get();
    });
  }

  async updateCommand(command: CommandDefinition): Promise<AppSettings> {
    const safe = sanitizeCommand(command);
    if (!safe) throw new Error("Invalid command definition.");
    return this.enqueue(async () => {
      const commands = this.settings.commands.filter((item) => item.id !== safe.id);
      commands.push(safe);
      const next = { ...this.settings, commands };
      await this.persist(next);
      this.settings = next;
      return this.get();
    });
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const next = this.writes.then(action);
    this.writes = next.catch(() => undefined);
    return next;
  }

  private async persist(settings: AppSettings): Promise<void> {
    const directory = path.dirname(this.filePath);
    const temporaryPath = `${this.filePath}.tmp`;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(temporaryPath, `${JSON.stringify(settings, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporaryPath, this.filePath);
  }
}
