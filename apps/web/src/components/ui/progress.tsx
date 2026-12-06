import { cn } from "~/lib/utils";

const clamp = (value: number) => Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));

/** A slim bar. The fill is scaled, not resized, so progress updates never trigger layout. */
export function ProgressBar({
  value,
  className,
  label,
}: {
  /** From 0 to 1. */
  value: number;
  className?: string;
  label?: string;
}) {
  const fraction = clamp(value);
  return (
    <div
      aria-label={label}
      aria-valuemax={100}
      aria-valuemin={0}
      aria-valuenow={Math.round(fraction * 100)}
      className={cn("h-1.5 w-full overflow-hidden rounded-full bg-foreground/8", className)}
      data-slot="progress-bar"
      role="progressbar"
    >
      <div
        className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-300 ease-out"
        data-slot="progress-fill"
        style={{ transform: `scaleX(${fraction})` }}
      />
    </div>
  );
}

/** A small circular gauge for a download that is running in the background. */
export function ProgressRing({
  value,
  size = 16,
  strokeWidth = 2,
  className,
}: {
  /** From 0 to 1. */
  value: number;
  size?: number;
  strokeWidth?: number;
  className?: string;
}) {
  const fraction = clamp(value);
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  return (
    <svg
      aria-hidden="true"
      className={cn("shrink-0 -rotate-90", className)}
      data-slot="progress-ring"
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      width={size}
    >
      <circle
        className="stroke-foreground/12"
        cx={size / 2}
        cy={size / 2}
        data-slot="progress-ring-track"
        fill="none"
        r={radius}
        strokeWidth={strokeWidth}
      />
      <circle
        className="stroke-primary transition-[stroke-dashoffset] duration-300 ease-out"
        cx={size / 2}
        cy={size / 2}
        data-slot="progress-ring-fill"
        fill="none"
        r={radius}
        strokeDasharray={circumference}
        strokeDashoffset={circumference * (1 - fraction)}
        strokeLinecap="round"
        strokeWidth={strokeWidth}
      />
    </svg>
  );
}
