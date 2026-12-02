import type { ModelRole } from "@cloudless/shared";
import { useId, type SVGProps } from "react";

import { cn } from "~/lib/utils";

interface MarkProps extends Omit<SVGProps<SVGSVGElement>, "children"> {
  /** Rendered width and height in pixels. */
  size?: number;
  /**
   * `tile` is the app icon: a dawn sky over dark ground, a pale brass sun and a chalk horizon rule.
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
  const id = useId();
  const tile = variant === "tile";
  const compact = !tile && size <= 18;
  const horizonStroke = tile ? "#F4F6F8" : "currentColor";
  const sunFill = tile ? "#F2CA7A" : "var(--highlight)";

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
          {/* The same drawing as the small app icon: night at the top, dawn at the horizon. */}
          <defs>
            <linearGradient gradientUnits="userSpaceOnUse" id={`${id}-sky`} x1="0" x2="0" y1="0" y2="22.5">
              <stop offset="0.4" stopColor="#101736" />
              <stop offset="0.8" stopColor="#7C5290" />
              <stop offset="1" stopColor="#E5843F" />
            </linearGradient>
            <linearGradient gradientUnits="userSpaceOnUse" id={`${id}-ground`} x1="0" x2="0" y1="22.5" y2="32">
              <stop stopColor="#1D1A28" />
              <stop offset="1" stopColor="#101116" />
            </linearGradient>
            <clipPath id={`${id}-tile`}>
              <rect height="32" rx="7.5" width="32" />
            </clipPath>
          </defs>
          <g clipPath={`url(#${id}-tile)`}>
            <rect fill={`url(#${id}-ground)`} height="32" width="32" />
            <rect fill={`url(#${id}-sky)`} height="22.5" width="32" />
          </g>
          <rect
            height="31"
            rx="7"
            stroke="#FFFFFF"
            strokeOpacity="0.14"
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

/**
 * Drawn Jost Medium outlines, licensed under the SIL Open Font License 1.1. The o is a sun: a filled
 * disc reads heavier than a letter's stroke, so it is drawn at the x-height with no overshoot, and
 * the letters on each side are set 18 units closer to keep the gaps the typeface gives its o.
 */
export function CloudlessWordmark({
  height = 18,
  title,
  rise = false,
  className,
}: {
  height?: number;
  title?: string;
  /** The launch moment: the sun comes up from under the baseline into the o while the letters appear. */
  rise?: boolean;
  className?: string;
}) {
  const id = useId();
  if (height < 14) return <CloudlessMark className={className} size={height} title="Cloudless" />;
  const sun = <circle className={rise ? "wordmark-sun" : undefined} cx="1218.8" cy="-230" r="228" fill="var(--highlight)" />;

  return (
    <svg
      aria-label="Cloudless"
      className={cn("shrink-0 text-foreground", rise && "wordmark-rise", className)}
      height={height}
      role="img"
      viewBox="56 -780 4167 794"
      width={height * 4167 / 794}
      xmlns="http://www.w3.org/2000/svg"
    >
      {title && <title>{title}</title>}
      {rise && (
        <defs>
          {/* Ends at the foot of the o, so the sun is out of sight until it comes up. */}
          <clipPath id={`${id}-sky`}><rect x="56" y="-780" width="4167" height="778" /></clipPath>
        </defs>
      )}
      <path className={rise ? "wordmark-letters" : undefined} fill="currentColor" d="M184-350Q184-425 217-480Q250-536 305-566Q359-597 423-597Q473-597 513-584Q554-571 586-549Q618-526 642-498V-638Q598-674 547-694Q496-712 419-712Q342-712 275-686Q209-660 160-611Q110-562 83-496Q56-430 56-350Q56-270 83-204Q110-138 160-89Q209-40 275-14Q342 12 419 12Q496 12 547-7Q598-26 642-62V-202Q618-174 586-152Q554-129 513-116Q473-103 423-103Q359-103 305-134Q250-164 217-220Q184-276 184-350ZM778-780V0H886V-780ZM1663-180V-460H1552V-168Q1552-86 1593-38Q1635 10 1712 10Q1760 10 1794-10Q1828-31 1850-71V0H1959V-460H1850V-180Q1850-149 1838-126Q1825-102 1802-90Q1779-77 1748-77Q1705-77 1684-104Q1663-131 1663-180ZM2443-780V0H2552V-780ZM2062-230Q2062-155 2093-101Q2124-47 2175-18Q2226 10 2286 10Q2344 10 2388-19Q2431-48 2456-102Q2482-156 2482-230Q2482-305 2456-358Q2431-412 2388-441Q2344-470 2286-470Q2226-470 2175-442Q2124-413 2093-360Q2062-306 2062-230ZM2174-230Q2174-276 2193-309Q2212-342 2244-359Q2275-376 2312-376Q2344-376 2374-359Q2404-342 2424-310Q2443-277 2443-230Q2443-183 2424-150Q2404-118 2374-101Q2344-84 2312-84Q2275-84 2244-101Q2212-118 2193-151Q2174-184 2174-230ZM2686-780V0H2794V-780ZM3132 10Q3212 10 3269-21Q3326-52 3362-114L3269-152Q3248-115 3214-97Q3182-79 3137-79Q3095-79 3066-97Q3036-115 3021-150Q3006-184 3006-234Q3007-284 3022-318Q3038-352 3066-370Q3095-388 3136-388Q3170-388 3196-372Q3221-358 3235-331Q3250-304 3250-267Q3250-260 3246-250Q3243-240 3240-234L3273-280H2962V-205H3366Q3366-209 3366-218Q3367-227 3367-235Q3367-309 3340-361Q3312-414 3261-442Q3210-470 3137-470Q3064-470 3010-440Q2956-411 2926-357Q2897-303 2897-230Q2897-158 2926-104Q2955-50 3008-20Q3062 10 3132 10ZM3492-152 3429-88Q3449-62 3479-39Q3508-15 3548-1Q3587 14 3634 14Q3710 14 3754-25Q3799-64 3799-130Q3799-172 3780-198Q3760-224 3728-242Q3696-260 3658-274Q3630-286 3608-296Q3585-306 3572-318Q3558-330 3558-347Q3558-366 3573-376Q3588-386 3612-386Q3646-386 3678-369Q3710-352 3732-325L3792-389Q3773-412 3746-430Q3719-448 3685-459Q3652-470 3614-470Q3572-470 3536-456Q3499-442 3477-415Q3456-387 3456-345Q3456-304 3475-277Q3495-250 3526-233Q3556-216 3587-205Q3618-194 3641-183Q3664-172 3677-158Q3690-144 3690-124Q3690-101 3674-88Q3657-75 3628-75Q3605-75 3582-84Q3559-92 3537-110Q3514-127 3492-152ZM3916-152 3853-88Q3873-62 3903-39Q3932-15 3972-1Q4011 14 4058 14Q4134 14 4178-25Q4223-64 4223-130Q4223-172 4204-198Q4184-224 4152-242Q4120-260 4082-274Q4054-286 4032-296Q4009-306 3996-318Q3982-330 3982-347Q3982-366 3997-376Q4012-386 4036-386Q4070-386 4102-369Q4134-352 4156-325L4216-389Q4197-412 4170-430Q4143-448 4109-459Q4076-470 4038-470Q3996-470 3960-456Q3923-442 3901-415Q3880-387 3880-345Q3880-304 3899-277Q3919-250 3950-233Q3980-216 4011-205Q4042-194 4065-183Q4088-172 4101-158Q4114-144 4114-124Q4114-101 4098-88Q4081-75 4052-75Q4029-75 4006-84Q3983-92 3961-110Q3938-127 3916-152Z" />
      {rise ? <g clipPath={`url(#${id}-sky)`}>{sun}</g> : sun}
    </svg>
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
