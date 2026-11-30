import type { ModelRole } from "@cloudless/shared";
import type { SVGProps } from "react";

import { cn } from "~/lib/utils";

interface MarkProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  /** Rendered width and height in pixels. */
  size?: number;
  /**
   * `tile` is the anodized obsidian app emblem with crisp aperture geometry and a brass zenith point.
   * `glyph` is the frameless optical aperture monogram in the current ink colour (monochrome at <=18px).
   */
  variant?: "tile" | "glyph";
  title?: string;
}

/**
 * The Cloudless optical aperture monogram: a precision viewfinder frame containing
 * an open sky arc rising from an unbroken lower-third horizon plane, topped by a
 * quiet zenith point in clear open sky. Built on a 32-unit grid; switches to pure
 * monochrome strokes at <=18px for crisp chrome rendering.
 */
export function CloudlessMark({
  size = 32,
  variant = "glyph",
  title,
  className,
  ...props
}: MarkProps) {
  const tile = variant === "tile";
  const compact = !tile && size <= 18;
  const stroke = tile ? "#F5F6F4" : "currentColor";
  const strokeWidth = compact ? 2.25 : 2;
  const zenithFill = tile ? "#D9A154" : compact ? "currentColor" : "var(--highlight)";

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
          <rect fill="#141618" height="32" rx="8" width="32" />
          <rect
            height="31"
            rx="7.5"
            stroke="#ffffff"
            strokeOpacity="0.14"
            width="31"
            x="0.5"
            y="0.5"
          />
        </>
      )}
      <rect
        height="23"
        rx="6"
        stroke={stroke}
        strokeWidth={strokeWidth}
        width="23"
        x="4.5"
        y="4.5"
      />
      <path d="M9.5 21.5a6.5 6.5 0 0 1 13 0" stroke={stroke} strokeLinecap="round" strokeWidth={strokeWidth} />
      <path d="M4.5 21.5h23" stroke={stroke} strokeWidth={strokeWidth} />
      <circle cx="16" cy="10.25" fill={zenithFill} r={compact ? 1.85 : 2} />
    </svg>
  );
}

/** The aperture emblem beside the crisp sans-serif product name, for headers and the sidebar. */
export function CloudlessWordmark({
  size = 18,
  className,
}: {
  size?: number;
  className?: string;
}) {
  return (
    <span className={cn("inline-flex items-center gap-2", className)}>
      <CloudlessMark size={size} variant="glyph" />
      <span
        className="text-foreground font-semibold leading-none tracking-[-0.02em]"
        style={{ fontSize: Math.max(14, Math.round(size * 0.84)) }}
      >
        Cloudless
      </span>
    </span>
  );
}

/**
 * The sign for Auto: a quiet precision selector dial with four cardinal ticks and a center point,
 * distinct from the Cloudless brand mark.
 */
export function AutoGlyph({ size = 16, className }: { size?: number; className?: string }) {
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
      <circle cx="8" cy="8" r="5" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8" cy="8" fill="currentColor" r="1.4" />
      <path
        d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.4"
      />
    </svg>
  );
}

/**
 * A small sign for each model role, drawn from optical instrument geometry:
 * single dot for Fast, open horizon for Balanced, full reticle ring for Smart.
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
      {role === "fast" && <circle cx="8" cy="8.25" fill="currentColor" r="2" />}
      {role === "balanced" && (
        <path d="M4.5 9.5a3.5 3.5 0 0 1 7 0" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" />
      )}
      {role === "smart" && <circle cx="8" cy="6.25" r="2.8" stroke="currentColor" strokeWidth="1.5" />}
      <path d="M2.25 12.25h11.5" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" />
    </svg>
  );
}
