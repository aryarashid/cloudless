import type { AppSettings, ConnectionSummary } from "@cloudless/shared";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { Button } from "~/components/ui/button";
import { Spinner } from "~/components/ui/spinner";
import { Switch } from "~/components/ui/switch";
import { api } from "~/lib/api";
import {
  CONNECTION_WORDS,
  connectionRowNote,
  connectionStateLabel,
  connectionsStatusLine,
} from "~/lib/connections";
import { createConnectionsSection, type ConnectionsSection, type ConnectionsSectionState } from "~/lib/connectionsSection";
import { showError } from "~/lib/toast";
import { cn } from "~/lib/utils";

import { Card, SectionHeading } from "./pieces";

/**
 * The connections other AI apps set up on this computer: whether Cloudless uses them, and for each
 * one who set it up, whether it was allowed, a switch, and a way to make Cloudless ask again. It
 * is drawn only when the server shares the list with this session. There is no form to add one:
 * a connection is set up in the app it belongs to.
 */
export function ConnectionsSettings({
  settings,
  onUpdate,
}: {
  settings: AppSettings;
  onUpdate: (patch: Partial<AppSettings>) => Promise<boolean | void> | void;
}) {
  // The working part is made once and always saves through the newest onUpdate.
  const update = useRef(onUpdate);
  update.current = onUpdate;
  const [section] = useState(() =>
    createConnectionsSection({
      list: api.listConnections,
      update: (patch) => update.current(patch),
      forget: api.forgetConnection,
      problem: showError,
    }),
  );
  const state = useSyncExternalStore(section.subscribe, section.state, section.state);

  useEffect(() => {
    void section.open();
    return section.close;
  }, [section]);

  return <ConnectionsView section={section} settings={settings} state={state} />;
}

/** The section as drawn from what it holds. It keeps nothing itself, so each of its looks can be tested. */
export function ConnectionsView({
  settings,
  state,
  section,
}: {
  settings: AppSettings;
  state: ConnectionsSectionState;
  section: Pick<ConnectionsSection, "setOn" | "toggle" | "forget">;
}) {
  const { found, rows, forgetting } = state;
  if (!found) return null;

  // The switches go by the settings, which move at once. The list catches up a moment later.
  const on = settings.connectionsEnabled !== false;
  const webAccess = settings.webAccessEnabled !== false;

  return (
    // Set apart from what is above it, as a group with its own heading.
    <section aria-label={CONNECTION_WORDS.heading} className="pt-4">
      <SectionHeading description={CONNECTION_WORDS.copy} title={CONNECTION_WORDS.heading} />
      <Card className="divide-y">
        <label className="flex cursor-pointer items-center gap-3 px-3.5 py-3">
          <span className="min-w-0 flex-1">
            <span className="block text-foreground text-sm">{CONNECTION_WORDS.switchLabel}</span>
            <span className="block text-pretty text-muted-foreground text-xs leading-relaxed">
              {connectionsStatusLine(found, on, webAccess)}
            </span>
          </span>
          <Switch checked={on} onCheckedChange={(checked) => void section.setOn(checked)} />
        </label>
        {on && rows.length > 0 && (
          <ConnectionRows
            forgetting={forgetting}
            onForget={(row) => void section.forget(row)}
            onToggle={(row, enabled) => void section.toggle(settings.hiddenConnectionIds ?? [], row, enabled)}
            rows={rows}
          />
        )}
      </Card>
    </section>
  );
}

/**
 * One line for each connection: its name, who set it up and what it runs, its state in words, a
 * way to forget that it was allowed, and its switch. A connection Cloudless cannot use yet has no
 * switch, because turning it on would change nothing.
 */
export function ConnectionRows({
  rows,
  forgetting,
  onToggle,
  onForget,
}: {
  rows: readonly ConnectionSummary[];
  forgetting: string | null;
  onToggle: (row: ConnectionSummary, enabled: boolean) => void;
  onForget: (row: ConnectionSummary) => void;
}) {
  return (
    <>
      {rows.map((row) => {
        const usable = row.state !== "unsupported";
        return (
          <div className="flex items-center gap-3 px-3.5 py-2" key={row.id}>
            <div className="min-w-0 flex-1">
              <p className="flex min-w-0 items-baseline gap-2">
                <span
                  className={cn("min-w-0 truncate text-sm", row.enabled ? "text-foreground" : "text-muted-foreground")}
                  title={row.name}
                >
                  {row.name}
                </span>
                <span
                  className={cn(
                    "shrink-0 text-xs",
                    row.state === "allowed" ? "text-success-foreground" : "text-secondary-label",
                  )}
                >
                  {connectionStateLabel(row.state)}
                </span>
              </p>
              <p className="select-text text-pretty text-muted-foreground text-xs leading-relaxed [overflow-wrap:anywhere]">
                {connectionRowNote(row)}
              </p>
            </div>
            {row.state === "allowed" && (
              <Button
                disabled={forgetting !== null}
                onClick={() => onForget(row)}
                size="xs"
                title={CONNECTION_WORDS.forgetHint}
                variant="ghost"
              >
                {forgetting === row.id && <Spinner size="xs" />}
                {CONNECTION_WORDS.forget}
              </Button>
            )}
            {usable && (
              <Switch
                aria-label={`Use ${row.name}`}
                checked={row.enabled}
                onCheckedChange={(checked) => onToggle(row, checked)}
                size="sm"
              />
            )}
          </div>
        );
      })}
    </>
  );
}
