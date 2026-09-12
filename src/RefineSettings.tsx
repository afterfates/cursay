import { useEffect, useState, type FormEvent } from "react";
import type { AppSettings, VoiceSnapshot } from "@shared/contracts";
import {
  DEFAULT_POST_EDIT_PROMPT,
  POST_EDIT_MODEL_SUGGESTIONS,
  POST_EDIT_EFFORT_SUGGESTIONS,
  POST_EDIT_PROMPT_MAX_LENGTH,
  validatePostEditOptions,
} from "@shared/post-edit";
import { formatError, getVoiceApi } from "./api";

export function RefineSettings({ settings, setSnapshot }: {
  settings: AppSettings;
  setSnapshot(snapshot: VoiceSnapshot): void;
}) {
  const [model, setModel] = useState(settings.postEditModel);
  const [effort, setEffort] = useState(settings.postEditReasoningEffort);
  const [prompt, setPrompt] = useState(settings.postEditPrompt);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setModel(settings.postEditModel);
    setEffort(settings.postEditReasoningEffort);
    setPrompt(settings.postEditPrompt);
  }, [settings.postEditModel, settings.postEditReasoningEffort, settings.postEditPrompt]);

  const dirty = model !== settings.postEditModel || effort !== settings.postEditReasoningEffort || prompt !== settings.postEditPrompt;
  const validation = validatePostEditOptions({ model, reasoningEffort: effort, prompt });

  async function save(event: FormEvent) {
    event.preventDefault();
    if (saving || validation) return;
    setSaving(true);
    setError(null);
    try {
      const snapshot = await getVoiceApi().updateSettings({
        postEditModel: model.trim(),
        postEditReasoningEffort: effort.trim(),
        postEditPrompt: prompt,
      });
      setSnapshot(snapshot);
    } catch (cause) {
      setError(formatError(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="refine-editor" onSubmit={(event) => void save(event)}>
      <div className="refine-options">
        <label>
          <span>Model</span>
          <input list="refine-models" value={model} onChange={(event) => setModel(event.target.value)} disabled={saving} maxLength={200} autoComplete="off" spellCheck={false} />
          <datalist id="refine-models">
            {POST_EDIT_MODEL_SUGGESTIONS.map((value) => <option key={value} value={value} />)}
          </datalist>
        </label>
        <label>
          <span>Reasoning effort</span>
          <input list="refine-efforts" value={effort} onChange={(event) => setEffort(event.target.value)} disabled={saving} maxLength={40} autoComplete="off" spellCheck={false} />
          <datalist id="refine-efforts">
            {POST_EDIT_EFFORT_SUGGESTIONS.map((value) => <option key={value} value={value}>{value === "default" ? "Use model default" : value}</option>)}
          </datalist>
        </label>
        <p className="refine-help">Choose a suggestion or enter a model ID and effort supported by your Codex account. Use “default” for the model’s own effort.</p>
      </div>
      <div className="refine-prompt">
        <label htmlFor="refine-prompt">Refinement prompt</label>
        <p className="refine-help">Describe how to revise the entire field, including typed and dictated text. Ask for the complete revised text.</p>
        <textarea id="refine-prompt" value={prompt} onChange={(event) => setPrompt(event.target.value)} disabled={saving} maxLength={POST_EDIT_PROMPT_MAX_LENGTH} rows={12} spellCheck={false} />
        <div className="refine-editor-actions">
          <button type="button" className="text-action" disabled={saving || prompt === DEFAULT_POST_EDIT_PROMPT} onClick={() => setPrompt(DEFAULT_POST_EDIT_PROMPT)}>Restore default prompt</button>
          <button type="submit" className="secondary-action" disabled={saving || !dirty || Boolean(validation)}>{saving ? "Saving…" : "Save changes"}</button>
        </div>
        <p className="refine-help" role="status">{saving ? "Saving settings…" : dirty ? "Unsaved changes. Save to apply to the next refinement." : "Saved. Applies to the next refinement without restarting."}</p>
        {(error || validation) && <p className="refine-error" role="alert">{error || validation}</p>}
      </div>
    </form>
  );
}
