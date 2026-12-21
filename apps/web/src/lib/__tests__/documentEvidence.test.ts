import { LIBRARY_MIME, type ChatMessage } from "@cloudless/shared";
import { expect, test } from "vitest";
import { documentReport, lastDocumentTurn, matchingText } from "../documentEvidence";

const passage = { kind: "document" as const, mimeType: LIBRARY_MIME, name: "[1] Oak · passage 1", content: "Notice is 24 hours.", size: 19 };
const turn: ChatMessage = {
  id: "1", conversationId: "a", role: "user", content: "How long?", attachments: [passage],
  reasoning: null, reasoningDurationMs: null, createdAt: 0, modelId: null, tokensPerSecond: null, aborted: false,
};

test("only carry library passages from the last question of the open conversation", () => {
  const history = [turn, { ...turn, id: "2", role: "assistant" as const, attachments: null }];
  expect(lastDocumentTurn(history, "a")).toBe(turn);
  expect(lastDocumentTurn(history, "b")).toBeUndefined();
  expect(lastDocumentTurn(history, null)).toBeUndefined();
  expect(lastDocumentTurn([...history, { ...turn, attachments: null }], "a")).toBeUndefined();
  expect(lastDocumentTurn([{ ...turn, attachments: [passage, { ...passage, mimeType: "text/plain" }] }], "a")).toBeUndefined();
});

test("highlights preserve original Unicode and punctuation and ignore reference numbers", () => {
  const source = "1. Échéance: 24 hours. 124 hours.";
  const parts = matchingText(source, "[1] échéance 24");
  expect(parts.map(p => p.text).join("")).toBe(source);
  expect(parts.filter(p => p.match).map(p => p.text)).toEqual(["Échéance", "24"]);
});

test("a plain text report preserves the answer and the saved evidence in source order", () => {
  const report = documentReport("24 hours [1]", [passage, { ...passage, name: "[2] Draft", content: "<div>old</div>" }]);
  expect(report).toContain("24 hours [1]\n\nSaved excerpts\n\n[1] Oak · passage 1\nNotice is 24 hours.\n\n[2] Draft\n<div>old</div>");
});
