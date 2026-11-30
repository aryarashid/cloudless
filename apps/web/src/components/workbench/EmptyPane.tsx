import type { ReactNode } from "react";

/** What a Workbench tab shows when it has nothing yet: one icon, one line, and a short why. */
export function EmptyPane({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-8 py-10 text-center">
      <span className="flex size-11 items-center justify-center rounded-2xl bg-primary-soft text-primary [&_svg]:size-5">
        {icon}
      </span>
      <div className="max-w-xs">
        <p className="font-medium text-foreground text-sm">{title}</p>
        {children && <div className="mt-1 text-pretty text-muted-foreground text-[0.8125rem] leading-relaxed">{children}</div>}
      </div>
    </div>
  );
}
