import type { ChatMessage } from "@cloudless/shared";

import type { WorkflowDraft } from "./api";

/**
 * How long each part of a workflow may be. These are the server's own limits, so anything it has
 * saved can be opened and saved again here without being cut short. The description may be empty.
 */
export const WORKFLOW_NAME_MAX = 60;
export const WORKFLOW_DESCRIPTION_MAX = 160;
export const WORKFLOW_INSTRUCTIONS_MAX = 8_000;

export const WORKFLOW_LIMITS = {
  name: WORKFLOW_NAME_MAX,
  description: WORKFLOW_DESCRIPTION_MAX,
  instructions: WORKFLOW_INSTRUCTIONS_MAX,
} as const;

/** How many of the person's own messages are folded into the suggested steps. */
const MAX_STEPS = 8;
const STEP_LENGTH = 600;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Cuts at a word where it can, and says so with an ellipsis. */
function clip(text: string, length: number): string {
  if (text.length <= length) return text;
  const cut = text.slice(0, length - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > length * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The first sentence, or the first line when there is no full stop to end one. */
function firstSentence(text: string): string {
  const line = oneLine(text.split("\n").find((entry) => entry.trim()) ?? "");
  const end = /[.!?](?=\s|$)/.exec(line);
  return end ? line.slice(0, end.index + 1) : line;
}

/**
 * A starting point for saving a conversation as a workflow: what the person asked for, in their own
 * words and in order. Nothing of the replies is included. It is only ever a draft to edit.
 */
export function suggestWorkflow(title: string | null | undefined, messages: readonly ChatMessage[]): WorkflowDraft {
  const asked = messages
    .filter((message) => message.role === "user")
    .map((message) => message.content.trim())
    .filter(Boolean);
  const first = asked[0] ?? "";
  const named = oneLine(title ?? "");
  const name = clip(named && named !== "New chat" ? named : firstSentence(first).replace(/[.!?]$/, ""), WORKFLOW_LIMITS.name);
  const description = clip(firstSentence(first), WORKFLOW_LIMITS.description);

  const steps = asked.slice(0, MAX_STEPS).map((text) => clip(text, STEP_LENGTH));
  const instructions =
    steps.length <= 1 ? (steps[0] ?? "") : steps.map((text, index) => `${index + 1}. ${text}`).join("\n");

  return { name, description, instructions: instructions.slice(0, WORKFLOW_LIMITS.instructions) };
}

/** A draft tidied for saving, or the reason it cannot be saved yet. */
export function checkWorkflow(draft: WorkflowDraft): { draft: WorkflowDraft; problem: string | null } {
  const tidy: WorkflowDraft = {
    name: oneLine(draft.name),
    description: oneLine(draft.description),
    instructions: draft.instructions.trim(),
  };
  let problem: string | null = null;
  if (!tidy.name) problem = "Give the workflow a name.";
  else if (!tidy.instructions) problem = "Say what Cloudless should do.";
  else if (tidy.name.length > WORKFLOW_LIMITS.name) problem = "That name is a little long.";
  else if (tidy.description.length > WORKFLOW_LIMITS.description) problem = "That description is a little long.";
  else if (tidy.instructions.length > WORKFLOW_LIMITS.instructions) problem = "Those instructions are too long to save.";
  return { draft: tidy, problem };
}
