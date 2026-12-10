import { CONTEXT_WINDOW_CHOICES, type AppSettings, type ThinkingLevel } from "@cloudless/shared";
import { useEffect, useRef, useState } from "react";

import { Switch } from "~/components/ui/switch";

import { Card, SectionHeading } from "./pieces";

const THINKING_CHOICES: readonly { value: ThinkingLevel; label: string }[] = [
  { value: "auto", label: "Automatic" },
  { value: "off", label: "Off" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
];

const SELECT_CLASS =
  "min-w-0 shrink-0 rounded-md border bg-transparent px-2 py-1 text-foreground text-sm tabular-nums focus-visible:outline-2 focus-visible:outline-ring";

/** "65,536 tokens (64K)" for a context window choice. */
export function contextWindowLabel(tokens: number): string {
  const short = tokens >= 1_048_576 ? `${tokens / 1_048_576}M` : `${Math.round(tokens / 1024)}K`;
  return `${short} tokens`;
}

/** How long a save waits after the last move of the temperature slider. */
const TEMPERATURE_SAVE_DELAY_MS = 400;

/**
 * The advanced model controls: a switch that turns them on, then the context window, thinking and
 * temperature. While the switch is off, Cloudless picks all three itself.
 */
export function AdvancedModelControls({
  settings,
  memoryGB,
  onUpdate,
}: {
  settings: Pick<AppSettings, "advancedModelControls" | "contextWindowTokens" | "thinkingLevel" | "temperature">;
  /** This computer's memory, for the note on long windows. */
  memoryGB: number;
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
}) {
  const enabled = settings.advancedModelControls === true;
  const contextWindow = settings.contextWindowTokens ?? null;
  const thinking = settings.thinkingLevel ?? "auto";
  const [temperature, setTemperature] = useState(settings.temperature);
  const saveTimer = useRef<number | undefined>(undefined);

  useEffect(() => setTemperature(settings.temperature), [settings.temperature]);
  useEffect(() => () => window.clearTimeout(saveTimer.current), []);

  const changeTemperature = (value: number) => {
    setTemperature(value);
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => void onUpdate({ temperature: value }), TEMPERATURE_SAVE_DELAY_MS);
  };

  // Long windows hold a large cache in memory. Under 64 GB, anything past 64K is worth a warning.
  const longWindow = contextWindow !== null && (contextWindow > 131_072 || (memoryGB > 0 && memoryGB < 64 && contextWindow > 65_536));

  return (
    <section>
      <SectionHeading
        description="Choose the context window, thinking and temperature yourself. Off, Cloudless picks them for each model and message."
        title="Advanced model controls"
      />
      <Card className="divide-y">
        <label className="flex cursor-pointer items-center gap-3 px-3.5 py-3">
          <span className="min-w-0 flex-1">
            <span className="block text-foreground text-sm">Use advanced controls</span>
            <span className="block text-pretty text-muted-foreground text-xs leading-relaxed">
              Applies to every chat and to models you added.
            </span>
          </span>
          <Switch
            aria-label="Use advanced model controls"
            checked={enabled}
            onCheckedChange={(checked) => void onUpdate({ advancedModelControls: checked })}
          />
        </label>
        {enabled && (
          <>
            <div className="flex items-center gap-3 px-3.5 py-3 narrow:flex-wrap">
              <div className="min-w-0 flex-1 narrow:basis-full">
                <label className="block text-foreground text-sm" htmlFor="advanced-context-window">
                  Context window
                </label>
                <p className="text-pretty text-muted-foreground text-xs leading-relaxed">
                  How much of the chat the model can see at once. A model that supports less uses its own limit.
                  The model restarts on its next message.
                </p>
                {longWindow && (
                  <p className="mt-1 text-pretty text-warning-foreground text-xs leading-relaxed">
                    Long windows use a lot of memory. If a model doesn't start, choose a shorter one.
                  </p>
                )}
              </div>
              <select
                className={SELECT_CLASS}
                id="advanced-context-window"
                onChange={(event) => {
                  const value = event.target.value;
                  void onUpdate({ contextWindowTokens: value === "auto" ? null : Number(value) });
                }}
                value={contextWindow === null ? "auto" : String(contextWindow)}
              >
                <option value="auto">Automatic</option>
                {contextWindow !== null && !CONTEXT_WINDOW_CHOICES.includes(contextWindow) && (
                  <option value={String(contextWindow)}>{contextWindowLabel(contextWindow)}</option>
                )}
                {CONTEXT_WINDOW_CHOICES.map((tokens) => (
                  <option key={tokens} value={String(tokens)}>
                    {contextWindowLabel(tokens)}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-3 px-3.5 py-3 narrow:flex-wrap">
              <div className="min-w-0 flex-1 narrow:basis-full">
                <label className="block text-foreground text-sm" htmlFor="advanced-thinking">
                  Thinking
                </label>
                <p className="text-pretty text-muted-foreground text-xs leading-relaxed">
                  For models that think before they answer. Low, Medium and High set how long on models with
                  levels, such as gpt-oss; others just think.
                </p>
              </div>
              <select
                className={SELECT_CLASS}
                id="advanced-thinking"
                onChange={(event) => void onUpdate({ thinkingLevel: event.target.value as ThinkingLevel })}
                value={thinking}
              >
                {THINKING_CHOICES.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </select>
            </div>
            <div className="flex items-center gap-3 px-3.5 py-3 narrow:flex-wrap">
              <div className="min-w-0 flex-1 narrow:basis-full">
                <label className="block text-foreground text-sm" htmlFor="advanced-temperature">
                  Temperature
                </label>
                <p className="text-pretty text-muted-foreground text-xs leading-relaxed">
                  Lower gives steadier answers, higher gives more varied ones. Cloudless uses 0.7.
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <input
                  className="w-32 accent-primary"
                  id="advanced-temperature"
                  max={2}
                  min={0}
                  onChange={(event) => changeTemperature(Number(event.target.value))}
                  step={0.05}
                  type="range"
                  value={temperature}
                />
                <span className="w-9 text-right text-foreground text-sm tabular-nums">{temperature.toFixed(2)}</span>
              </div>
            </div>
          </>
        )}
      </Card>
    </section>
  );
}
