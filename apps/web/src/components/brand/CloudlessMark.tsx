import type { ModelRole } from "@cloudless/shared";
import type { SVGProps } from "react";

import { cn } from "~/lib/utils";

interface MarkProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  /** Rendered width and height in pixels. */
  size?: number;
  /**
   * `tile` is the anodized obsidian app emblem with a brass sun disc above a chalk horizon rule.
   * `glyph` is the frameless sun-and-horizon mark in the current ink colour.
   */
  variant?: "tile" | "glyph";
  title?: string;
}

/**
 * The Cloudless sun-and-horizon mark: a single warm brass sun disc floating in clear sky
 * above one crisp horizon rule. Zero frame, zero spinner gap, zero hill silhouette;
 * scales cleanly from 16px chrome to 1024px macOS icon.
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
  const horizonStroke = tile ? "#F5F6F8" : "currentColor";
  const sunFill = tile ? "#E0A03E" : "var(--highlight)";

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
          <rect fill="#16181C" height="32" rx="7.5" width="32" />
          <rect
            height="31"
            rx="7"
            stroke="#FFFFFF"
            strokeOpacity="0.12"
            width="31"
            x="0.5"
            y="0.5"
          />
        </>
      )}
      <circle
        cx="16"
        cy={tile ? 12 : 11.5}
        fill={sunFill}
        r={tile ? 4.6 : compact ? 5.2 : 5}
      />
      <line
        stroke={horizonStroke}
        strokeLinecap="round"
        strokeWidth={tile ? 2.6 : compact ? 3.2 : 2.8}
        x1={tile ? 7 : 5}
        x2={tile ? 25 : 27}
        y1={tile ? 22.5 : 23}
        y2={tile ? 22.5 : 23}
      />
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
 * A compact stepped-bar indicator for each model role (1 bar for Fast, 2 for Balanced,
 * 3 for Smart), visually distinct from the Sun & Horizon Cloudless brand mark.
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
      <rect fill="currentColor" height="4.5" rx="0.9" width="2.2" x="3.2" y="9" />
      <rect
        fill="currentColor"
        fillOpacity={role === "fast" ? 0.24 : 1}
        height="7.5"
        rx="0.9"
        width="2.2"
        x="6.9"
        y="6"
      />
      <rect
        fill="currentColor"
        fillOpacity={role === "smart" ? 1 : 0.24}
        height="10.5"
        rx="0.9"
        width="2.2"
        x="10.6"
        y="3"
      />
    </svg>
  );
}
