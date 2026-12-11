import type { ModelControlOptions, ModelControls, ModelState } from "@cloudless/shared";
import { useEffect, useState } from "react";
import { api } from "~/lib/api";
import { Card } from "./pieces";

const SELECT = "max-w-full rounded-md border bg-background px-2 py-1 text-foreground text-sm";
const ROW = "flex flex-wrap items-center justify-between gap-2 py-2";
type Patch = { [K in keyof ModelControls]?: ModelControls[K] | null };

function Fields({ modelId }: { modelId: string }) {
  const [options, setOptions] = useState<ModelControlOptions>();
  const [draft, setDraft] = useState<ModelControls>({});
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    api.getModelControls(modelId, controller.signal).then(result => {
      if (!controller.signal.aborted) {
        setOptions(result);
        setDraft(result.chosen);
      }
    }).catch(reason => {
      if (!controller.signal.aborted) setError(String(reason.message ?? reason));
    });
    return () => controller.abort();
  }, [modelId]);

  if (!options) return <p role="status">{error || "Reading model settings…"}</p>;
  const patch: Patch = {};
  if (draft.contextWindowTokens !== options.chosen.contextWindowTokens) patch.contextWindowTokens = draft.contextWindowTokens ?? null;
  if (draft.thinking !== options.chosen.thinking) patch.thinking = draft.thinking ?? null;
  if (draft.temperature !== options.chosen.temperature) patch.temperature = draft.temperature ?? null;
  const dirty = Object.keys(patch).length > 0;
  const edit = (change: ModelControls) => {
    setDraft({ ...draft, ...change });
    setSaved(false);
    setError("");
  };
  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const result = await api.updateModelControls(modelId, patch);
      setOptions(result);
      setDraft(result.chosen);
      setSaved(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save the model settings.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <fieldset className="mt-2 border-t text-sm" disabled={saving}>
      <label className={ROW}>
        Context window
        <select className={SELECT} value={draft.contextWindowTokens ?? ""}
          onChange={event => edit({ contextWindowTokens: event.target.value ? Number(event.target.value) : undefined })}>
          <option value="">Automatic ({options.automaticContextTokens.toLocaleString()} tokens)</option>
          {options.contextChoices.map(tokens => <option key={tokens} value={tokens}>{tokens.toLocaleString()} tokens</option>)}
        </select>
      </label>
      {draft.contextWindowTokens !== undefined && draft.contextWindowTokens > options.automaticContextTokens && (
        <p className="text-muted-foreground text-xs">This window uses more memory. If the model fails to load, choose a shorter window.</p>
      )}
      {options.thinking.length > 0 && (
        <label className={ROW}>
          Thinking
          <select className={SELECT} value={draft.thinking ?? ""}
            onChange={event => edit({ thinking: event.target.value || undefined })}>
            <option value="">Automatic</option>
            {options.thinking.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
          </select>
        </label>
      )}
      {!options.thinking.length && <p className="py-2 text-muted-foreground text-xs">This model has no adjustable thinking level.</p>}
      <label className={ROW}>
        Temperature
        <select className={SELECT} value={draft.temperature === undefined ? "auto" : "custom"}
          onChange={event => edit({ temperature: event.target.value === "auto" ? undefined : options.defaultTemperature })}>
          <option value="auto">Default ({options.defaultTemperature})</option>
          <option value="custom">Custom</option>
        </select>
      </label>
      {draft.temperature !== undefined && (
        <label className={ROW}>
          <span>Temperature value</span>
          <input aria-label="Temperature value" max={2} min={0} step={0.05} type="range" value={draft.temperature}
            onChange={event => edit({ temperature: Number(event.target.value) })} />
          <output>{draft.temperature.toFixed(2)}</output>
        </label>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <button className="rounded-md bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-50" type="button"
          disabled={!dirty || saving} onClick={() => void save()}>Save for this model</button>
        {saving || saved ? <span role="status">{saving ? "Saving…" : "Saved"}</span> : null}
        {error && <span role="alert">{error}</span>}
      </div>
    </fieldset>
  );
}

export function AdvancedModelControls({ models, selectedModelId }: { models: ModelState[]; selectedModelId?: string | null }) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState("");
  if (!models.length) return null;
  const model = models.find(item => item.definition.id === picked)
    ?? models.find(item => item.definition.id === selectedModelId) ?? models[0]!;
  return (
    <Card className="px-3.5 py-3">
      <details open={open} onToggle={event => setOpen(event.currentTarget.open)}>
        <summary className="cursor-pointer font-medium text-sm">Advanced model controls</summary>
        {open && (
          <div className="mt-3">
            <label className={ROW}>
              <span className="text-sm">Model to configure</span>
              <select className={SELECT} value={model.definition.id} onChange={event => setPicked(event.target.value)}>
                {models.map(item => <option key={item.definition.id} value={item.definition.id}>{item.definition.displayName}</option>)}
              </select>
            </label>
            <p className="text-muted-foreground text-xs">Applies when this model answers, including when Auto picks it.</p>
            <Fields key={model.definition.id} modelId={model.definition.id} />
          </div>
        )}
      </details>
    </Card>
  );
}
