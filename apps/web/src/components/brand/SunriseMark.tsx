import { useId } from "react";

import { useMediaQuery } from "~/lib/hooks";
import { cn } from "~/lib/utils";

/** A decorative sun and horizon, with a reserved square for every motion state. */
export function SunriseMark({
  mode,
  size = 64,
  className,
}: {
  mode: "rise" | "wait" | "still";
  size?: number;
  className?: string;
}) {
  const id = useId();
  const reduced = useMediaQuery("(prefers-reduced-motion: reduce)");
  // Drawn large, the rule is finer and sits nearer the sun. Small, it keeps the glyph's weight.
  const large = size >= 48;
  const ruleY = large ? 21.5 : 23;
  const ruleWidth = large ? 2.2 : 2.8;
  return (
    <svg
      aria-hidden="true"
      className={cn("sunrise-mark shrink-0", className)}
      data-mode={reduced ? "still" : mode}
      fill="none"
      height={size}
      width={size}
      viewBox="0 0 32 32"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <clipPath id={`${id}-sky`}>
          <rect width="32" height={ruleY - ruleWidth / 2} />
        </clipPath>
        <radialGradient id={`${id}-halo`}>
          <stop stopColor="var(--highlight)" stopOpacity="0.3" />
          <stop offset="1" stopColor="var(--highlight)" stopOpacity="0" />
        </radialGradient>
      </defs>
      <g clipPath={`url(#${id}-sky)`}>
        <g className="sunrise-sun">
          <circle className="sunrise-halo" cx="16" cy="11.5" r="10" fill={`url(#${id}-halo)`} />
          <circle className="sunrise-disc" cx="16" cy="11.5" r="5" fill="var(--highlight)" />
        </g>
      </g>
      <line
        className="sunrise-horizon"
        x1={large ? 4 : 5} x2={large ? 28 : 27} y1={ruleY} y2={ruleY}
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth={ruleWidth}
      />
    </svg>
  );
}
