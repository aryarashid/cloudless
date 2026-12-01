import type { WorkspaceGitStatus } from "@cloudless/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import {
  BranchBadge,
  DiffTab,
  GitBadge,
  WorkbenchDrawer,
  type WorkbenchProps,
} from "../../components/workbench/WorkbenchDrawer";
import type { WorkspaceData } from "../../components/workbench/useWorkspace";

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

const GIT_FOLDER: WorkspaceGitStatus = { isGitRepo: true, branch: "main", changedFiles: [], diff: "" };
const PLAIN_FOLDER: WorkspaceGitStatus = { isGitRepo: false, branch: null, changedFiles: [], diff: "" };
const folderChanges = (patch: Partial<WorkspaceData>) =>
  renderToStaticMarkup(
    createElement(DiffTab, {
      artifact: undefined,
      hasFolder: true,
      onShowFolder: noop,
      workspace: { entries: [], git: null, gitFailed: false, info: null, loading: false, error: null, refresh: noop, ...patch },
    }),
  );

it("keeps Git and toast wording out of the Changes tab and the connect screen", () => {
  // Nothing has been read yet, which is neither a failure nor a verdict on the folder.
  const waiting = panel({ tab: "diff" });
  expect(waiting).not.toContain("Git repository");
  expect(waiting).not.toContain("from their toast");
  expect(waiting).not.toContain("Uncommitted changes");
  expect(waiting).not.toMatch(/couldn(&#x27;|')t be read|can(&#x27;|')t be listed/);
  expect(panel({ workspacePath: null })).not.toContain("shows a diff");
});

it("tells a folder it could not read from one whose changes it cannot list", () => {
  const text = (html: string) => html.replaceAll("&#x27;", "'");

  // The folder itself could not be read. What was read before is not shown as if it were current.
  const unread = text(folderChanges({ error: "The folder has moved.", git: GIT_FOLDER }));
  expect(unread).toContain("This folder couldn't be read");
  expect(unread).toContain("The folder has moved.");
  expect(unread).toContain("Try again");
  expect(unread).not.toContain("Nothing has changed");
  expect(unread).not.toMatch(/0 changed|>main</);

  // The folder was read, its changes were not.
  const failed = text(folderChanges({ gitFailed: true }));
  expect(failed).toContain("These changes couldn't be read");
  expect(failed).toContain("Try again");
  expect(failed).not.toContain("can't be listed");

  // A folder without Git: said in plain words, with somewhere to go from here.
  const plain = text(folderChanges({ git: PLAIN_FOLDER }));
  expect(plain).toContain("Changes can't be listed for this folder");
  expect(plain).toContain("Undo these changes");
  expect(plain).toContain("Show the files");
  expect(plain).not.toContain("Try again");
  expect(plain).not.toMatch(/Git repository|toast|commit/i);
  expect(plain.match(/\bGit\b/g)?.length ?? 0).toBeLessThanOrEqual(1);

  // A folder with Git still gets its count and its own empty state.
  const clean = text(folderChanges({ git: GIT_FOLDER }));
  expect(clean).toContain("0 changed");
  expect(clean).toContain("Nothing has changed");
  expect(clean).not.toContain("Try again");
});

it("hides the branch badge when no branch is checked out", () => {
  const git = { isGitRepo: true, branch: null, changedFiles: [], diff: "" } as unknown as WorkspaceGitStatus;
  expect(renderToStaticMarkup(createElement(BranchBadge, { git }))).toBe("");
  expect(renderToStaticMarkup(createElement(BranchBadge, { git: { ...git, branch: "main" } }))).toContain("main");
});
