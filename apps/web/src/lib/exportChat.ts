import type { ChatMessage } from "@cloudless/shared";

import { api, resolveApiUrl } from "./api";
import { showError, showToast } from "./toast";
import { errorMessage, isDesktop } from "./utils";

/** A safe `<title>.md` file name on every platform. */
export function markdownFilename(title: string): string {
  const stem =
    title
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/gi, "-")
      .slice(0, 80)
      .replace(/^-+|-+$/g, "") || "cloudless-chat";
  const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(stem);
  return `${reserved ? "_" : ""}${stem}.md`;
}

function longestFence(text: string): number {
  let longest = 2;
  for (const match of text.matchAll(/`{3,}/g)) longest = Math.max(longest, match[0].length);
  return longest;
}

/** Builds the same document the server would, for the rare case the server cannot. */
function buildMarkdown(title: string, messages: readonly ChatMessage[]): string {
  // One block per heading, speaker, message and file, with a blank line between each.
  const blocks = [`# ${title}`];
  for (const message of messages) {
    if (message.role === "system") continue;
    blocks.push(`**${message.role === "user" ? "You" : "Cloudless"}**`);
    const text = message.content.trim();
    if (text) blocks.push(text);
    for (const image of message.images ?? []) {
      const prompt = image.prompt.replace(/\s+/g, " ").replace(/[\\\[\]<>]/g, "\\$&");
      if (isDesktop) {
        blocks.push(`[Generated image: ${prompt}]`);
      } else {
        const url = new URL(resolveApiUrl("/api/images/" + encodeURIComponent(image.id)), window.location.origin);
        blocks.push(`[Generated image: ${prompt}](${url.href})`);
      }
    }
    for (const file of message.attachments ?? []) {
      // A picture has no text to quote, so it is named and nothing more.
      if (file.kind === "image") {
        blocks.push(`*${file.name}* (picture)`);
        continue;
      }
      const fence = "`".repeat(longestFence(file.content) + 1);
      blocks.push(`*${file.name}*`, `${fence}\n${file.content.replace(/\n+$/, "")}\n${fence}`);
    }
  }
  return `${blocks.join("\n\n")}\n`;
}

function saveTextFile(fileName: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.style.display = "none";
  document.body.append(link);
  link.click();
  link.remove();
  // The download reads the blob after the click returns, so let it go a little later.
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const exporting = new Set<string>();

/** Saves a conversation as `<title>.md`. */
export async function exportConversation(conversationId: string, title: string): Promise<void> {
  if (exporting.has(conversationId)) return;
  exporting.add(conversationId);
  const name = title.trim() || "New chat";
  try {
    let markdown: string;
    let filename = markdownFilename(name);
    try {
      const document = await api.exportConversation(conversationId);
      markdown = document.markdown;
      filename = document.filename ?? filename;
    } catch {
      // Put the file together here from the saved messages instead.
      const { messages } = await api.getConversation(conversationId);
      if (!messages.some((message) => message.role !== "system")) {
        showToast("There's nothing to export in this chat yet.");
        return;
      }
      markdown = buildMarkdown(name, messages);
    }
    if (!markdown.trim()) {
      showToast("There's nothing to export in this chat yet.");
      return;
    }
    saveTextFile(filename, markdown);
  } catch (error) {
    showError(errorMessage(error, "This chat couldn't be exported. Please try again."));
  } finally {
    exporting.delete(conversationId);
  }
}
