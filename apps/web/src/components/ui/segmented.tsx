import type { KeyboardEvent, ReactNode } from "react";

import { radioKeyTarget } from "~/lib/radioKeys";
import { cn } from "~/lib/utils";

export interface SegmentedOption<Value extends string> {
  value: Value;
  label: string;
  icon?: ReactNode;
  /** Shown after the label, for example a count. */
  badge?: ReactNode;
}

// Written out in full so the stylesheet is built with them.
const WORDS_FROM = {
  "20rem": "sr-only @[20rem]:not-sr-only",
  "22rem": "sr-only @[22rem]:not-sr-only",
  "25rem": "sr-only @[25rem]:not-sr-only",
  "30rem": "sr-only @[30rem]:not-sr-only",
} as const;

/** A small set of choices in one pill, one of which is always on. */
export function Segmented<Value extends string>({
  value,
  onChange,
  options,
  label,
  size = "sm",
  collapse = false,
  className,
}: {
  value: Value;
  onChange: (value: Value) => void;
  options: readonly SegmentedOption<Value>[];
  /** Names the group for screen readers. */
  label: string;
  size?: "xs" | "sm";
  /**
   * The width at which every option has room for its words. In anything narrower, only the chosen
   * option keeps its words and the rest show their icons. Needs an icon on every option and a
   * container (`@container`) around the group to measure against.
   */
  collapse?: false | keyof typeof WORDS_FROM;
  className?: string;
}) {
  // Like any radio group, the whole pill is one Tab stop: the chosen option, or the first when none
  // is chosen. The arrow keys, Home and End then move the choice and the focus together.
  const checked = options.findIndex((option) => option.value === value);
  const focusable = checked < 0 ? 0 : checked;

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const next = radioKeyTarget(event.key, index, options.length);
    const target = next === null ? undefined : options[next];
    if (next === null || !target) return;
    // Up and Down would otherwise scroll the page the group sits in.
    event.preventDefault();
    event.stopPropagation();
    // Focus moves now rather than after the new value comes back, since some choices save first.
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
    if (target.value !== value) onChange(target.value);
  };

  return (
    <div
      aria-label={label}
      className={cn(
        "inline-flex shrink-0 items-center gap-0.5 rounded-lg bg-foreground/[0.055] p-0.5",
        className,
      )}
      data-slot="segmented"
      role="radiogroup"
    >
      {options.map((option, index) => {
        const active = option.value === value;
        return (
          <button
            aria-checked={active}
            className={cn(
              "flex items-center gap-1.5 rounded-[0.4375rem] font-medium outline-none transition-[background-color,color,box-shadow] duration-150 focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-3.5",
              size === "xs" ? "h-5 px-1.5 text-[11px]" : "h-6 px-2 text-xs",
              active
                ? "bg-card text-foreground shadow-[0_1px_2px_rgb(0_0_0/0.08),0_0_0_1px_var(--border)]"
                : "text-muted-foreground hover:text-foreground",
            )}
            key={option.value}
            onClick={() => {
              if (!active) onChange(option.value);
            }}
            onKeyDown={(event) => onKeyDown(event, index)}
            role="radio"
            tabIndex={index === focusable ? 0 : -1}
            title={collapse && !active ? option.label : undefined}
            type="button"
          >
            {option.icon}
            {collapse && !active ? <span className={WORDS_FROM[collapse]}>{option.label}</span> : option.label}
            {option.badge}
          </button>
        );
      })}
    </div>
  );
}
