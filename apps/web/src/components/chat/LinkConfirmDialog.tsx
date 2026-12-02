import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Button } from "~/components/ui/button";
import { answerPendingLink, LINK_QUESTION, usePendingLink } from "~/lib/externalLinks";

/**
 * Asks before a link opens, in a browser tab. The desktop app asks in its own window, so there this
 * never shows. It names the site and shows the whole address, and Cancel is where the focus starts,
 * so the Return key never opens the link.
 */
export function LinkConfirmDialog() {
  const link = usePendingLink();
  return (
    <AlertDialog
      onOpenChange={(open) => {
        if (!open) answerPendingLink(false);
      }}
      open={link !== null}
    >
      <AlertDialogPopup className="max-w-md">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-lg">{LINK_QUESTION.title}</AlertDialogTitle>
          <AlertDialogDescription>
            {link && (
              <span className="block text-foreground [overflow-wrap:anywhere]">
                {link.site ? `${LINK_QUESTION.site}: ${link.site}` : LINK_QUESTION.email}
              </span>
            )}
            {/* The whole address, however long: it wraps, and a very long one scrolls inside its box. */}
            <span className="mt-1.5 block max-h-48 overflow-y-auto rounded-lg border bg-inset px-2.5 py-1.5 font-mono text-[0.75rem] text-foreground leading-[1.55] [overflow-wrap:anywhere]">
              {link?.address}
            </span>
            <span className="mt-3 block text-pretty">{LINK_QUESTION.why}</span>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>{LINK_QUESTION.cancel}</AlertDialogClose>
          <Button onClick={() => answerPendingLink(true)}>{LINK_QUESTION.open}</Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
