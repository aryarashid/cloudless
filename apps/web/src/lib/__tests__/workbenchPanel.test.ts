import type { WorkspaceGitStatus } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { BranchBadge, GitBadge, WorkbenchDrawer, type WorkbenchProps } from "../../components/workbench/WorkbenchDrawer";

const noop = () => undefined;
const panel = (patch: Partial<WorkbenchProps> = {}) =>
  renderToStaticMarkup(
    createElement(WorkbenchDrawer, {
      open: true, docked: true, conversationId: "c1", artifacts: [], tab: "folder", artifactId: null,
      workspacePath: "/Users/me/site", onTabChange: noop, onSelectArtifact: noop, onClose: noop,
      onConnectFolder: () => Promise.resolve(true), onDisconnectFolder: noop, onAttach: noop, ...patch,
    }),
  );

it("names its tabs plainly and keeps unused views in a small menu", () => {
  const html = panel({ quietTabs: [] });
  expect(html).toContain("Changes");
  expect(html).toContain('aria-label="Close panel"');
  expect(html).toContain('aria-label="More views"');
  expect(html).toContain('aria-label="Side panel"');
  expect(html).not.toMatch(/>Diff<|>Browser<|>Device<|Workbench/);

  // Once the browser is in use it joins the row, and the menu holds only what is left.
  const browsing = panel({ quietTabs: ["browser"] });
  expect(browsing).toMatch(/>Browser</);
  expect(browsing).toContain('aria-label="More views"');
  const everything = panel({ quietTabs: ["browser", "device"] });
  expect(everything).not.toContain('aria-label="More views"');
});

it("shows how a file changed as a dot with its word, never a Git letter", () => {
  const html = renderToStaticMarkup(createElement(GitBadge, { status: " M" }));
  expect(html).toContain('title="Edited"');
  expect(html).toContain('<span class="sr-only">Edited</span>');
  expect(html).not.toMatch(/>M</);
  expect(renderToStaticMarkup(createElement(GitBadge, { status: "??" }))).toContain("New");
});

it("starts the folder's path under its name, and still clips a long one on the left", () => {
  const tag = /<p[^>]*dir="rtl"[^>]*>/.exec(panel())?.[0] ?? "";
  expect(tag).toMatch(/\btruncate\b/);
  expect(tag).toMatch(/\btext-left\b/);
});

it("hides the branch badge when no branch is checked out", () => {
  const git = { isGitRepo: true, branch: null, changedFiles: [], diff: "" } as unknown as WorkspaceGitStatus;
  expect(renderToStaticMarkup(createElement(BranchBadge, { git }))).toBe("");
  expect(renderToStaticMarkup(createElement(BranchBadge, { git: { ...git, branch: "main" } }))).toContain("main");
});
