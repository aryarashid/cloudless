import type { ReactNode } from "react";

import { Button, type ButtonSize, type ButtonVariant } from "./button";
import { Kbd } from "./kbd";
import { Tooltip, TooltipPopup, TooltipTrigger } from "./tooltip";

type IconButtonProps = Omit<React.ComponentProps<typeof Button>, "aria-label" | "children"> & {
  /** Names the button for screen readers and labels its tooltip. */
  label: string;
  /** A key chord shown beside the label, for example "⌘N". */
  shortcut?: string;
  children: ReactNode;
  size?: ButtonSize;
  variant?: ButtonVariant;
  tooltipSide?: "top" | "bottom" | "left" | "right";
};

/** An icon-only button with a tooltip that says what it does. */
export function IconButton({
  label,
  shortcut,
  children,
  size = "icon-sm",
  variant = "ghost",
  tooltipSide = "bottom",
  ...props
}: IconButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={<Button aria-label={label} size={size} variant={variant} {...props} />}
      >
        {children}
      </TooltipTrigger>
      <TooltipPopup side={tooltipSide}>
        <span className="flex items-center gap-2">
          {label}
          {shortcut && <Kbd className="-me-1 h-4.5 min-w-4.5 text-[11px]">{shortcut}</Kbd>}
        </span>
      </TooltipPopup>
    </Tooltip>
  );
}
