import type { ModelRole } from "@cloudless/shared";
import { useId, type SVGProps } from "react";

import { cn } from "~/lib/utils";

interface MarkProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  /** Rendered width and height in pixels. */
  size?: number;
  /**
   * `tile` is the app icon: a white sun over a sky-blue square.
   * `glyph` is the bare emblem in the current text colour, for small or monochrome spots.
   */
  variant?: "tile" | "glyph";
  title?: string;
}

/**
 * The Cloudless emblem: a sun resting on a clear horizon, with one shorter line below it as its
 * reflection. Three shapes on a 32-unit grid, so it stays crisp down to 16 pixels.
 */
export function CloudlessMark({
  size = 32,
  variant = "tile",
  title,
  className,
  ...props
}: MarkProps) {
  const gradientId = useId();
  const tile = variant === "tile";
  const ink = tile ? "#fff" : "currentColor";

  return (
    <svg
      aria-hidden={title ? undefined : true}
      aria-label={title}
      className={cn("shrink-0", className)}
      fill="none"
      height={size}
      role={title ? "img" : undefined}
      viewBox="0 0 32 32"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      {tile && (
        <>
          <defs>
            <linearGradient gradientUnits="userSpaceOnUse" id={gradientId} x1="16" x2="16" y1="0" y2="32">
              <stop offset="0" stopColor="#60A5FA" />
              <stop offset="1" stopColor="#1D4ED8" />
            </linearGradient>
          </defs>
          <rect fill={`url(#${gradientId})`} height="32" rx="7.5" width="32" />
          {/* A hairline highlight along the top edge, as on a physical key cap. */}
          <rect
            height="31"
            rx="7"
            stroke="#fff"
            strokeOpacity=".18"
            width="31"
            x=".5"
            y=".5"
          />
        </>
      )}
      <path d="M8.5 17.5a7.5 7.5 0 0 1 15 0Z" fill={ink} />
      <path d="M6.5 21.5h19" stroke={ink} strokeLinecap="round" strokeWidth="2" />
      <path d="M11.5 25.5h9" stroke={ink} strokeLinecap="round" strokeOpacity=".6" strokeWidth="2" />
    </svg>
  );
}

/** The emblem beside the name, for headers and the sidebar. */
export function CloudlessWordmark({
  size = 22,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <CloudlessMark size={size} />
      <span
        className="font-semibold text-foreground tracking-[-0.025em]"
        style={{ fontSize: Math.round(size * 0.68) }}
      >
        Cloudless
      </span>
    </span>
  );
}

/**
 * A small sign for each model role, drawn from the emblem: the sun just clearing the horizon for
 * Fast, half risen for Balanced, and fully up for Smart.
 */
export function RoleGlyph({
  role,
  size = 16,
  className,
}: {
  role: ModelRole;
  size?: number;
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={cn("shrink-0", className)}
      fill="none"
      height={size}
      viewBox="0 0 16 16"
      width={size}
      xmlns="http://www.w3.org/2000/svg"
    >
      {role === "fast" && <path d="M5.25 10.25a2.75 2.75 0 0 1 5.5 0Z" fill="currentColor" />}
      {role === "balanced" && <path d="M3.75 10.25a4.25 4.25 0 0 1 8.5 0Z" fill="currentColor" />}
      {role === "smart" && <circle cx="8" cy="6" fill="currentColor" r="3.75" />}
      <path d="M2 12.75h12" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" />
    </svg>
  );
}
