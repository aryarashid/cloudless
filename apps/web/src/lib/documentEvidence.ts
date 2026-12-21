import { LIBRARY_MIME, type ChatAttachment, type ChatMessage } from "@cloudless/shared";

/** Keep the immutable excerpts that the answer actually used, even if the library changes. */
export function lastDocumentTurn(messages: readonly ChatMessage[], conversationId: string | null | undefined) {
  if (!conversationId) return;
  const turn = messages.findLast(m => m.role === "user");
  if (!turn || turn.conversationId !== conversationId || !turn.attachments?.length) return;
  if (!turn.attachments.every(a => a.kind === "document" && a.mimeType === LIBRARY_MIME)) return;
  return turn;
}

// Show exact overlaps only. Highlighting is a reading aid, never a claim of entailment.
export function matchingText(source: string, answer: string) {
  const tokens = new Set(answer.slice(0, 32000).replace(/\[\d+\]/g, "").toLowerCase().match(/[\p{L}\p{N}]+/gu));
  return source.split(/([\p{L}\p{N}]+)/gu).map((text, index) => ({
    text, match: index % 2 === 1 && (text.length > 3 || /\d/.test(text)) && tokens.has(text.toLowerCase()),
  }));
}

export function documentReport(answer: string, files: readonly ChatAttachment[]) {
  return ["Cloudless document comparison", answer.trim(), "Saved excerpts", ...files.map(f => f.name + "\n" + f.content)].join("\n\n") + "\n";
}
