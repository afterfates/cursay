import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsStore } from "../electron/services/SettingsStore";
import { DEFAULT_SETTINGS } from "../shared/contracts";
import { DEFAULT_POST_EDIT_PROMPT, LEGACY_POST_EDIT_PROMPT } from "../shared/post-edit";

describe("refinement settings persistence", () => {
  let directory: string;
  let file: string;
  let store: SettingsStore;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "cursay-settings-"));
    file = path.join(directory, "settings.json");
    store = new SettingsStore(file);
    await store.load();
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  it("disables refinement on first launch and when old settings omit its toggle", async () => {
    expect(store.get().postEditEnabled).toBe(false);
    await writeFile(file, JSON.stringify({ onboardingComplete: true }));
    expect(await store.load()).toMatchObject({
      postEditEnabled: false, onboardingComplete: true, postEditPrompt: DEFAULT_SETTINGS.postEditPrompt,
    });
  });

  it("preserves existing opt-in and permissions setup while supplying the default prompt", async () => {
    await writeFile(file, JSON.stringify({ postEditEnabled: true, onboardingComplete: true, postEditModel: "gpt-5.6-sol" }));
    expect(await store.load()).toMatchObject({
      postEditEnabled: true, onboardingComplete: true, postEditModel: "gpt-5.6-sol", postEditPrompt: DEFAULT_SETTINGS.postEditPrompt,
    });
  });

  it("restores custom model, effort, and exact multiline prompt after restart", async () => {
    const patch = { postEditModel: "custom-model-2030", postEditReasoningEffort: "custom-effort", postEditPrompt: "  줄바꿈과 의미를 보존하세요.\n문장 끝에 마침표를 붙이세요.\n" };
    await store.patch(patch);
    const restarted = new SettingsStore(file);
    expect(await restarted.load()).toMatchObject({ ...patch, postEditEnabled: false });
  });

  it("migrates the old whole-field default while preserving custom prompts", async () => {
    await writeFile(file, JSON.stringify({ postEditPrompt: LEGACY_POST_EDIT_PROMPT, postEditModel: "gpt-5.6-sol", postEditReasoningEffort: "low", onboardingComplete: true }));
    expect(await store.load()).toMatchObject({ postEditPrompt: DEFAULT_POST_EDIT_PROMPT, postEditModel: "gpt-5.6-sol", postEditReasoningEffort: "low", onboardingComplete: true });
    await store.patch({ postEditPrompt: "My own dictation cleanup instructions." });
    expect(await store.load()).toMatchObject({ postEditPrompt: "My own dictation cleanup instructions." });
  });

  it.each([
    { postEditPrompt: "   " },
    { postEditPrompt: "a".repeat(20_001) },
    { postEditModel: "not a model" },
    { postEditReasoningEffort: "" },
  ])("rejects invalid changes without changing saved or active settings: %o", async (patch) => {
    await store.patch({ postEditPrompt: "Keep this prompt." });
    const previous = store.get();
    await expect(store.patch(patch)).rejects.toThrow();
    expect(store.get()).toEqual(previous);
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual(previous);
  });

  it("serializes overlapping edits without losing options or leaving temporary files", async () => {
    await Promise.all([
      store.patch({ postEditPrompt: "First prompt" }),
      store.patch({ postEditModel: "future-model" }),
      store.patch({ postEditPrompt: "Latest prompt", postEditReasoningEffort: "default" }),
      store.updateCommand({ ...DEFAULT_SETTINGS.commands[0], label: "Updated command" }),
    ]);
    const restarted = new SettingsStore(file);
    expect(await restarted.load()).toMatchObject({
      postEditPrompt: "Latest prompt", postEditModel: "future-model", postEditReasoningEffort: "default",
      commands: [{ label: "Updated command" }],
    });
  });
});
