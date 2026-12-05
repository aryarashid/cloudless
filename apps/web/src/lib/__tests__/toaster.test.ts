import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { ToastRow } from "../../components/ui/toaster";
import type { Toast } from "../toast";

const LONG = "Downloading now. Pick it from the model menu in the message box once it's ready.";
const row = (patch: Partial<Toast> = {}) =>
  renderToStaticMarkup(createElement(ToastRow, { toast: { id: 1, message: "Added a model", tone: "neutral", ...patch } }));

/** The class list of the element that holds `text`. */
const classOf = (html: string, text: string) => {
  const at = html.indexOf(text);
  const open = html.lastIndexOf("<span", at);
  return /class="([^"]*)"/.exec(html.slice(open, at))?.[1] ?? "";
};

it("wraps a long second line instead of cutting it off with an ellipsis", () => {
  const html = row({ detail: LONG });
  expect(html).toContain(LONG.replace("'", "&#x27;"));
  const classes = classOf(html, "Downloading now.");
  // A single clipped line hid the instruction ("…once it's ready") in a 448px toast, with no way to read it.
  expect(classes).not.toMatch(/\btruncate\b|\bwhitespace-nowrap\b|\boverflow-hidden\b/);
  expect(classes).toContain("[overflow-wrap:anywhere]");
});

it("keeps errors announced at once and other news announced politely", () => {
  expect(row({ tone: "error", message: "Could not save" })).toContain('role="alert"');
  expect(row({ tone: "success" })).toContain('role="status"');
  expect(row()).toContain('aria-label="Dismiss"');
});
