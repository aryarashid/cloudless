import type { ModelRole } from "@cloudless/shared";
import { useId, type SVGProps } from "react";

import { cn } from "~/lib/utils";

interface MarkProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  /** Rendered width and height in pixels. */
  size?: number;
  /**
   * `tile` is the app icon: a gold sun on a paper-white horizon, under a cerulean sky.
   * `glyph` is the bare emblem in the current text colour, for small or monochrome spots.
   */
  variant?: "tile" | "glyph";
  title?: string;
}

/**
 * The Cloudless emblem: a sun resting on a clear horizon, with one shorter line below it as its
 * reflection. Three shapes on a 32-unit grid, every edge on a half pixel, so it stays crisp from
 * 16 pixels up. The colour does the rest: cerulean sky, horizon gold, warm paper.
 */
export function CloudlessMark({
  size = 32,
  variant = "tile",
  title,
  className,
  ...props
}: MarkProps) {
  const id = useId();
  const sky = `${id}sky`;
  const glow = `${id}glow`;
  const sun = `${id}sun`;
  const tile = variant === "tile";
  const ink = tile ? "#FFFDF9" : "currentColor";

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
            <linearGradient gradientUnits="userSpaceOnUse" id={sky} x1="16" x2="16" y1="0" y2="32">
              <stop offset="0" stopColor="#3D8BEA" />
              <stop offset=".66" stopColor="#1D63C8" />
              <stop offset="1" stopColor="#164C9E" />
            </linearGradient>
            {/* Warm light gathering where the sun meets the horizon. */}
            <radialGradient cx="16" cy="18.5" gradientUnits="userSpaceOnUse" id={glow} r="13">
              <stop offset="0" stopColor="#FFD58A" stopOpacity=".5" />
              <stop offset="1" stopColor="#FFD58A" stopOpacity="0" />
            </radialGradient>
            <linearGradient gradientUnits="userSpaceOnUse" id={sun} x1="16" x2="16" y1="10" y2="17.5">
              <stop offset="0" stopColor="#FFE7B0" />
              <stop offset="1" stopColor="#F3B04C" />
            </linearGradient>
          </defs>
          <rect fill={`url(#${sky})`} height="32" rx="7.5" width="32" />
          <rect fill={`url(#${glow})`} height="32" rx="7.5" width="32" />
          {/* A hairline highlight along the top edge, as on a physical key cap. */}
          <rect
            height="31"
            rx="7"
            stroke="#fff"
            strokeOpacity=".2"
            width="31"
            x=".5"
            y=".5"
          />
        </>
      )}
      <path d="M8.5 17.5a7.5 7.5 0 0 1 15 0Z" fill={tile ? `url(#${sun})` : ink} />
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
      {/* The name is set in the serif, a touch larger, since a serif reads smaller than a sans. */}
      <span
        className="text-display text-foreground leading-none"
        style={{ fontSize: Math.round(size * 0.8), fontWeight: 520 }}
      >
        Cloudless
      </span>
    </span>
  );
}

/**
 * The sign for Auto: the sun on the horizon with the first light around it, in the same hand as
 * the role signs below.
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
      <path d="M5 10.25a3 3 0 0 1 6 0Z" fill="currentColor" />
      <path
        d="M8 3v1.75M3.4 5.65l1.2 1.2M12.6 5.65l-1.2 1.2"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.25"
      />
      <path d="M2 12.75h12" stroke="currentColor" strokeLinecap="round" strokeWidth="1.5" />
    </svg>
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
