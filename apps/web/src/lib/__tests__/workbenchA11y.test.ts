// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkspaceData } from "../../components/workbench/useWorkspace";
import type { Artifact } from "../artifacts";
import { flattenVisibleTree, treeKeyAction } from "../workbench";

const applyWorkspaceFileMock = vi.fn(async (_cid: string, path: string, _content: string) => ({
  path,
  created: false,
  diff: "",
  undoToken: "tok-1",
}));

vi.mock("~/lib/api", () => ({
  isAbortError: () => false,
  api: {
    getWorkspaceFile: vi.fn(async (_cid: string, path: string) => ({
      path,
      size: 42,
      content: "export const ok = true;\n",
    })),
    applyWorkspaceFile: (...args: [string, string, string]) => applyWorkspaceFileMock(...args),
    undoWorkspaceApply: vi.fn(async () => ({ restored: true })),
  },
}));
vi.mock("~/lib/toast", () => ({ showToast: vi.fn(), showError: vi.fn() }));

const { CodeTab, FolderTab, WorkbenchDrawer } = await import("../../components/workbench/WorkbenchDrawer");
const { TooltipProvider } = await import("../../components/ui/tooltip");

const ARTIFACT: Artifact = {
  id: "a1",
  kind: "code",
  language: "ts",
  filename: "src/timer.ts",
  named: true,
  title: "src/timer.ts",
  versions: [
    { messageId: "m1", code: "export const x = 1;\n", createdAt: 1 },
    { messageId: "m2", code: "export const x = 2;\n", createdAt: 2 },
  ],
};

const OTHER_ARTIFACT: Artifact = {
  id: "a3",
  kind: "code",
  language: "ts",
  filename: "src/other.ts",
  named: true,
  title: "src/other.ts",
  versions: [{ messageId: "m2", code: "export const y = 2;\n", createdAt: 2 }],
};

const HTML_ARTIFACT: Artifact = {
  id: "a2",
  kind: "html",
  language: "html",
  filename: "index.html",
  named: true,
  title: "Focus Timer",
  versions: [{ messageId: "m1", code: "<h1>Hi</h1>", createdAt: 1 }],
};

const WORKSPACE: WorkspaceData = {
  entries: [
    { name: "src", path: "src", kind: "dir" },
    { name: "timer.ts", path: "src/timer.ts", kind: "file", size: 420 },
    { name: "README.md", path: "README.md", kind: "file", size: 1200 },
    { name: "package.json", path: "package.json", kind: "file", size: 640 },
  ],
  git: null,
  gitFailed: false,
  info: null,
  loading: false,
  error: null,
  refresh: vi.fn(),
};

describe("flattenVisibleTree and treeKeyAction", () => {
  const nodes = [
    {
      entry: { path: "src", kind: "dir" as const },
      children: [
        { entry: { path: "src/a.ts", kind: "file" as const }, children: [] },
        { entry: { path: "src/b.ts", kind: "file" as const }, children: [] },
      ],
    },
    { entry: { path: "README.md", kind: "file" as const }, children: [] },
  ];

  it("handles expand, descend, ascend, collapse, and Up/Down/Home/End", () => {
    const collapsed = flattenVisibleTree(nodes, new Set());
    expect(collapsed.map((i) => i.path)).toEqual(["src", "README.md"]);
    expect(treeKeyAction("ArrowRight", "src", collapsed)).toEqual({ type: "toggle", path: "src" });
    expect(treeKeyAction("ArrowDown", "src", collapsed)).toEqual({ type: "focus", path: "README.md" });
    expect(treeKeyAction("ArrowDown", "README.md", collapsed)).toBeNull();
    expect(treeKeyAction("ArrowLeft", "src", collapsed)).toBeNull();

    const expanded = flattenVisibleTree(nodes, new Set(["src"]));
    expect(expanded.map((i) => i.path)).toEqual(["src", "src/a.ts", "src/b.ts", "README.md"]);
    expect(treeKeyAction("ArrowRight", "src", expanded)).toEqual({ type: "focus", path: "src/a.ts" });
    expect(treeKeyAction("ArrowLeft", "src/b.ts", expanded)).toEqual({ type: "focus", path: "src" });
    expect(treeKeyAction("ArrowLeft", "src", expanded)).toEqual({ type: "toggle", path: "src" });
    expect(treeKeyAction("End", "src", expanded)).toEqual({ type: "focus", path: "README.md" });
    expect(treeKeyAction("Home", "README.md", expanded)).toEqual({ type: "focus", path: "src" });
    expect(treeKeyAction("Tab", "src", expanded)).toBeNull();
  });
});

describe("Workbench narrow layout and keyboard focus restoration", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    applyWorkspaceFileMock.mockReset();
    applyWorkspaceFileMock.mockImplementation(async (_cid: string, path: string) => ({
      path,
      created: false,
      diff: "",
      undoToken: "tok-1",
    }));
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it("collapses inactive Workbench tab labels when 4 tabs are shown and gives subheaders a real wrap basis", () => {
    const noop = () => undefined;
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(WorkbenchDrawer, {
          open: true,
          docked: true,
          conversationId: "c1",
          artifacts: [HTML_ARTIFACT, ARTIFACT],
          tab: "code",
          artifactId: ARTIFACT.id,
          workspacePath: "/Users/me/project",
          quietTabs: [],
          onTabChange: noop,
          onSelectArtifact: noop,
          onClose: noop,
          onConnectFolder: () => Promise.resolve(true),
          onDisconnectFolder: noop,
          onAttach: noop,
        }),
      ),
    );
    expect(html).toContain('class="sr-only @[22rem]:not-sr-only"');
    expect(html).toContain("min-w-[min(100%,10rem)] flex-1");
  });

  it("keeps ConnectFolder scrollable and safely centred with a focus-within ring", () => {
    const html = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(FolderTab, {
          conversationId: "c1",
          workspacePath: null,
          workspace: WORKSPACE,
          onConnect: () => Promise.resolve(true),
          onDisconnect: () => undefined,
          onAttach: () => undefined,
        }),
      ),
    );
    expect(html).toContain("justify-center-safe");
    expect(html).toContain("overflow-y-auto");
    expect(html).toContain("focus-within:ring-[3px]");
  });

  it("handles ApplyBar Escape from any button, ignores IME composition, restores focus on submit/failure, and guards stale artifact switches", async () => {
    const renderCode = (artifact = ARTIFACT) =>
      createElement(CodeTab, {
        artifact,
        conversationId: "c1",
        workspacePath: "/Users/me/project",
        onNeedFolder: () => undefined,
        onSeeChanges: () => undefined,
        onApplied: () => undefined,
      });

    await act(async () => {
      root.render(renderCode());
    });

    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Apply to folder"]')!;
    await act(async () => {
      trigger.click();
    });
    const input = host.querySelector<HTMLInputElement>("#workbench-apply-path")!;
    expect(document.activeElement).toBe(input);

    // Escape during IME composition does not close ApplyBar.
    await act(async () => {
      const composingEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      Object.defineProperty(composingEsc, "isComposing", { value: true });
      input.dispatchEvent(composingEsc);
    });
    expect(host.querySelector("#workbench-apply-path")).toBeTruthy();

    // Pressing Escape while focused on the Cancel button closes ApplyBar and restores focus to trigger.
    const cancelBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Cancel")!;
    await act(async () => {
      cancelBtn.focus();
      cancelBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(host.querySelector("#workbench-apply-path")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Successful submit closes ApplyBar and restores focus to trigger.
    await act(async () => {
      trigger.click();
    });
    const applyBtn = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Apply")!;
    await act(async () => {
      applyBtn.focus();
      applyBtn.click();
    });
    expect(host.querySelector("#workbench-apply-path")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Failed apply keeps ApplyBar open and puts focus back into the input instead of document.body.
    applyWorkspaceFileMock.mockRejectedValueOnce(new Error("Disk full"));
    await act(async () => {
      trigger.click();
    });
    const applyBtn2 = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Apply")!;
    await act(async () => {
      applyBtn2.focus();
      // Simulate browser dropping focus to body when button becomes disabled during submit.
      applyBtn2.blur();
      applyBtn2.click();
    });
    const inputAfterError = host.querySelector<HTMLInputElement>("#workbench-apply-path")!;
    expect(inputAfterError).toBeTruthy();
    expect(document.activeElement).toBe(inputAfterError);

    // Switching artifacts while an apply is in flight does not leave a stale focus restore.
    let resolvePending!: (val: { path: string; created: boolean; diff: string; undoToken: string }) => void;
    applyWorkspaceFileMock.mockImplementationOnce(
      () => new Promise((resolve) => { resolvePending = resolve; }),
    );
    const applyBtn3 = [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === "Apply")!;
    await act(async () => {
      applyBtn3.click();
    });
    await act(async () => {
      root.render(renderCode(OTHER_ARTIFACT));
    });
    expect(host.querySelector("#workbench-apply-path")).toBeNull();
    await act(async () => {
      resolvePending({ path: "src/timer.ts", created: false, diff: "", undoToken: "tok-2" });
    });
    expect(document.activeElement).not.toBe(trigger);
  });

  it("renders valid WAI-ARIA tree nesting, scrolls focused items into view, activates via Enter/Space, and restores focus after 'Back to files'", async () => {
    const scrollSpy = vi.fn();
    const renderFolder = (workspace: WorkspaceData = WORKSPACE) =>
      createElement(
        TooltipProvider,
        null,
        createElement(FolderTab, {
          conversationId: "c1",
          workspacePath: "/Users/me/project",
          workspace,
          onConnect: () => Promise.resolve(true),
          onDisconnect: () => undefined,
          onAttach: () => undefined,
        }),
      );

    await act(async () => {
      root.render(renderFolder());
    });

    const items = () => [...host.querySelectorAll<HTMLLIElement>('[role="tree"] [role="treeitem"]')];
    expect(items().map((el) => el.dataset.treePath)).toEqual(["src", "README.md", "package.json"]);
    expect(items().map((el) => el.tabIndex)).toEqual([0, -1, -1]);
    expect(items()[0]!.getAttribute("aria-level")).toBe("1");
    expect(items()[0]!.getAttribute("aria-setsize")).toBe("3");
    expect(items()[0]!.getAttribute("aria-posinset")).toBe("1");

    // Expand src with ArrowRight: nested <ul role="group"> is a direct child of the folder treeitem.
    await act(async () => {
      items()[0]!.focus();
      items()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect(items()[0]!.getAttribute("aria-expanded")).toBe("true");
    const nestedGroup = items()[0]!.querySelector(':scope > ul[role="group"]');
    expect(nestedGroup).toBeTruthy();
    const childItem = nestedGroup!.querySelector<HTMLLIElement>('[role="treeitem"]')!;
    expect(childItem.dataset.treePath).toBe("src/timer.ts");
    expect(childItem.getAttribute("aria-level")).toBe("2");
    const childRow = childItem.querySelector<HTMLElement>(":scope > [data-tree-row]")!;
    const childLiScrollSpy = vi.fn();
    childItem.scrollIntoView = childLiScrollSpy;
    childRow.scrollIntoView = scrollSpy;

    // ArrowRight moves into first child and scrolls its direct [data-tree-row] into view (not the outer <li>).
    await act(async () => {
      items()[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    });
    expect((document.activeElement as HTMLElement)?.dataset.treePath).toBe("src/timer.ts");
    expect(scrollSpy).toHaveBeenCalledWith({ block: "nearest" });
    expect(childLiScrollSpy).not.toHaveBeenCalled();

    // ArrowLeft returns focus to expanded parent <li role="treeitem"> and scrolls its direct [data-tree-row]
    // rather than the entire expanded <li> subtree.
    const parentItem = items()[0]!;
    const parentRow = parentItem.querySelector<HTMLElement>(":scope > [data-tree-row]")!;
    const parentLiScrollSpy = vi.fn();
    const parentRowScrollSpy = vi.fn();
    parentItem.scrollIntoView = parentLiScrollSpy;
    parentRow.scrollIntoView = parentRowScrollSpy;

    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(document.activeElement).toBe(parentItem);
    expect(parentRowScrollSpy).toHaveBeenCalledWith({ block: "nearest" });
    expect(parentLiScrollSpy).not.toHaveBeenCalled();

    // ArrowLeft again collapses src.
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
    });
    expect(items().map((el) => el.dataset.treePath)).toEqual(["src", "README.md", "package.json"]);

    // ArrowDown to README.md and open via Enter; clicking Back to files restores focus to README.md.
    await act(async () => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    const readmeRow = document.activeElement as HTMLLIElement;
    expect(readmeRow.dataset.treePath).toBe("README.md");
    await act(async () => {
      readmeRow.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    const back = host.querySelector<HTMLButtonElement>('button[aria-label="Back to files"]')!;
    expect(back).toBeTruthy();

    await act(async () => {
      back.focus();
      back.click();
    });
    expect((document.activeElement as HTMLElement)?.dataset.treePath).toBe("README.md");

    // If the file disappeared before returning, focus falls back to the first visible tree item.
    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    });
    await act(async () => {
      root.render(renderFolder({ ...WORKSPACE, entries: [{ name: "package.json", path: "package.json", kind: "file", size: 640 }] }));
    });
    const back2 = host.querySelector<HTMLButtonElement>('button[aria-label="Back to files"]')!;
    await act(async () => {
      back2.focus();
      back2.click();
    });
    expect((document.activeElement as HTMLElement)?.dataset.treePath).toBe("package.json");

    // If the folder is now empty/errored on return, focus falls back to Refresh rather than document.body.
    await act(async () => {
      (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await act(async () => {
      root.render(renderFolder({ ...WORKSPACE, entries: [], error: "Folder unreadable" }));
    });
    const back3 = host.querySelector<HTMLButtonElement>('button[aria-label="Back to files"]')!;
    await act(async () => {
      back3.focus();
      back3.click();
    });
    expect((document.activeElement as HTMLElement)?.getAttribute("aria-label")).toBe("Refresh");
  });
});
