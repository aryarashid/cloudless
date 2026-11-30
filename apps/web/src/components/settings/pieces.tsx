import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

export function SectionHeading({ title, description }: { title: string; description?: ReactNode }) {
  return (
    <div className="mb-3">
      <h3 className="font-semibold text-foreground text-sm">{title}</h3>
      {description && (
        <p className="mt-0.5 text-pretty text-muted-foreground text-[0.8125rem] leading-relaxed">
          {description}
        </p>
      )}
    </div>
  );
}

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn("overflow-hidden rounded-xl border bg-card", className)}>{children}</div>;
}
