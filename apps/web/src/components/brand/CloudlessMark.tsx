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
              <stop offset="0.45" stopColor="#101736" />
              <stop offset="1" stopColor="#F2A65A" />
            </linearGradient>
            <linearGradient gradientUnits="userSpaceOnUse" id={`${id}-ground`} x1="0" x2="0" y1="22.5" y2="32">
              <stop stopColor="#0E1014" />
              <stop offset="1" stopColor="#15171C" />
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

/** Drawn Jost Medium outlines, licensed under the SIL Open Font License 1.1. */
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
  const sun = <circle className={rise ? "wordmark-sun" : undefined} cx="1218.8" cy="-230.1" r="240.1" fill="var(--highlight)" />;

  return (
    <svg
      aria-label="Cloudless"
      className={cn("shrink-0 text-foreground", rise && "wordmark-rise", className)}
      height={height}
      role="img"
      viewBox="38 -780 4203 794"
      width={height * 4203 / 794}
      xmlns="http://www.w3.org/2000/svg"
    >
      {title && <title>{title}</title>}
      {rise && (
        <defs>
          {/* Ends at the foot of the o, so the sun is out of sight until it comes up. */}
          <clipPath id={`${id}-sky`}><rect x="38" y="-780" width="4203" height="790" /></clipPath>
        </defs>
      )}
      <path className={rise ? "wordmark-letters" : undefined} fill="currentColor" d="M166 -350Q166 -425 199 -480Q232 -536 287 -566Q341 -597 405 -597Q455 -597 495 -584Q536 -571 568 -549Q600 -526 624 -498V-638Q580 -674 529 -694Q478 -712 401 -712Q324 -712 257 -686Q191 -660 142 -611Q92 -562 65 -496Q38 -430 38 -350Q38 -270 65 -204Q92 -138 142 -89Q191 -40 257 -14Q324 12 401 12Q478 12 529 -7Q580 -26 624 -62V-202Q600 -174 568 -152Q536 -129 495 -116Q455 -103 405 -103Q341 -103 287 -134Q232 -164 199 -220Q166 -276 166 -350ZM760 -780V0H868V-780ZM1681 -180V-460H1570V-168Q1570 -86 1611 -38Q1653 10 1730 10Q1778 10 1812 -10Q1846 -31 1868 -71V0H1977V-460H1868V-180Q1868 -149 1856 -126Q1843 -102 1820 -90Q1797 -77 1766 -77Q1723 -77 1702 -104Q1681 -131 1681 -180ZM2461 -780V0H2570V-780ZM2080 -230Q2080 -155 2111 -101Q2142 -47 2193 -18Q2244 10 2304 10Q2362 10 2406 -19Q2449 -48 2474 -102Q2500 -156 2500 -230Q2500 -305 2474 -358Q2449 -412 2406 -441Q2362 -470 2304 -470Q2244 -470 2193 -442Q2142 -413 2111 -360Q2080 -306 2080 -230ZM2192 -230Q2192 -276 2211 -309Q2230 -342 2262 -359Q2293 -376 2330 -376Q2362 -376 2392 -359Q2422 -342 2442 -310Q2461 -277 2461 -230Q2461 -183 2442 -150Q2422 -118 2392 -101Q2362 -84 2330 -84Q2293 -84 2262 -101Q2230 -118 2211 -151Q2192 -184 2192 -230ZM2704 -780V0H2812V-780ZM3150 10Q3230 10 3287 -21Q3344 -52 3380 -114L3287 -152Q3266 -115 3232 -97Q3200 -79 3155 -79Q3113 -79 3084 -97Q3054 -115 3039 -150Q3024 -184 3024 -234Q3025 -284 3040 -318Q3056 -352 3084 -370Q3113 -388 3154 -388Q3188 -388 3214 -372Q3239 -358 3253 -331Q3268 -304 3268 -267Q3268 -260 3264 -250Q3261 -240 3258 -234L3291 -280H2980V-205H3384Q3384 -209 3384 -218Q3385 -227 3385 -235Q3385 -309 3358 -361Q3330 -414 3279 -442Q3228 -470 3155 -470Q3082 -470 3028 -440Q2974 -411 2944 -357Q2915 -303 2915 -230Q2915 -158 2944 -104Q2973 -50 3026 -20Q3080 10 3150 10ZM3510 -152 3447 -88Q3467 -62 3497 -39Q3526 -15 3566 -1Q3605 14 3652 14Q3728 14 3772 -25Q3817 -64 3817 -130Q3817 -172 3798 -198Q3778 -224 3746 -242Q3714 -260 3676 -274Q3648 -286 3626 -296Q3603 -306 3590 -318Q3576 -330 3576 -347Q3576 -366 3591 -376Q3606 -386 3630 -386Q3664 -386 3696 -369Q3728 -352 3750 -325L3810 -389Q3791 -412 3764 -430Q3737 -448 3703 -459Q3670 -470 3632 -470Q3590 -470 3554 -456Q3517 -442 3495 -415Q3474 -387 3474 -345Q3474 -304 3493 -277Q3513 -250 3544 -233Q3574 -216 3605 -205Q3636 -194 3659 -183Q3682 -172 3695 -158Q3708 -144 3708 -124Q3708 -101 3692 -88Q3675 -75 3646 -75Q3623 -75 3600 -84Q3577 -92 3555 -110Q3532 -127 3510 -152ZM3934 -152 3871 -88Q3891 -62 3921 -39Q3950 -15 3990 -1Q4029 14 4076 14Q4152 14 4196 -25Q4241 -64 4241 -130Q4241 -172 4222 -198Q4202 -224 4170 -242Q4138 -260 4100 -274Q4072 -286 4050 -296Q4027 -306 4014 -318Q4000 -330 4000 -347Q4000 -366 4015 -376Q4030 -386 4054 -386Q4088 -386 4120 -369Q4152 -352 4174 -325L4234 -389Q4215 -412 4188 -430Q4161 -448 4127 -459Q4094 -470 4056 -470Q4014 -470 3978 -456Q3941 -442 3919 -415Q3898 -387 3898 -345Q3898 -304 3917 -277Q3937 -250 3968 -233Q3998 -216 4029 -205Q4060 -194 4083 -183Q4106 -172 4119 -158Q4132 -144 4132 -124Q4132 -101 4116 -88Q4099 -75 4070 -75Q4047 -75 4024 -84Q4001 -92 3979 -110Q3956 -127 3934 -152Z" />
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
