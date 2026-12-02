import { expect, it } from "vitest";

import { FOLDER_DIALOG_TITLE_LIMIT, folderDialogOptions } from "./folderDialog";

const home = "/home/tester";
const today = { properties: ["openDirectory"], title: "Choose a folder for Cloudless" };

it("gives today's dialog when nothing is asked for", () => {
  expect(folderDialogOptions(undefined, home)).toEqual(today);
  expect(folderDialogOptions({}, home)).toEqual(today);
  expect(folderDialogOptions({ startAtHome: false, showHidden: false }, home)).toEqual(today);
});

it("gives today's dialog for anything that is not a set of options", () => {
  for (const input of [null, true, 1, "/etc", ["showHidden"], [{ showHidden: true }], () => ({ showHidden: true })]) {
    expect(folderDialogOptions(input, home), String(input)).toEqual(today);
  }
});

it("shows hidden folders when asked", () => {
  expect(folderDialogOptions({ showHidden: true }, home)).toEqual({
    properties: ["openDirectory", "showHiddenFiles"],
    title: "Choose a folder for Cloudless",
  });
});

it("opens at the home folder when asked", () => {
  expect(folderDialogOptions({ startAtHome: true }, home)).toEqual({ ...today, defaultPath: home });
});

it("gives the dialog the Settings button asks for", () => {
  const asked = { startAtHome: true, showHidden: true, title: "Choose a folder with workflows" };
  expect(folderDialogOptions(asked, home)).toEqual({
    properties: ["openDirectory", "showHiddenFiles"],
    title: "Choose a folder with workflows",
    message: "Choose a folder with workflows",
    defaultPath: home,
  });
});

it("takes a short plain title and trims it", () => {
  expect(folderDialogOptions({ title: "  Pick a folder  " }, home).title).toBe("Pick a folder");
  const longest = "a".repeat(FOLDER_DIALOG_TITLE_LIMIT);
  expect(folderDialogOptions({ title: longest }, home).title).toBe(longest);
});

it("puts a title the window gives inside the dialog too, where a Mac shows it", () => {
  // On a Mac the dialog slides down from the window and has no title bar, so the title alone is never seen.
  expect(folderDialogOptions({ title: "  Pick a folder  " }, home)).toEqual({
    ...today, title: "Pick a folder", message: "Pick a folder",
  });
  // The plain dialog stays as it was, and the window cannot send words of its own for that line.
  expect("message" in folderDialogOptions(undefined, home)).toBe(false);
  expect("message" in folderDialogOptions({ message: "Pick /etc" }, home)).toBe(false);
  expect(folderDialogOptions({ title: "Pick a folder", message: "Pick /etc" }, home).message).toBe("Pick a folder");
});

it("ignores a title that is too long, not text, empty, more than one line or a path", () => {
  const titles = [
    "a".repeat(FOLDER_DIALOG_TITLE_LIMIT + 1), 42, true, null, {}, ["Pick a folder"], "", "   ",
    "Pick a folder\nthen press Open", "Pick\ta folder", "Pick a\u0000folder", "Pick a\u200Bfolder", "\u202Eredlof a kciP",
    "Pick a\u2028folder", "/etc/ssh", "C:\\Windows", "Open ~/secrets",
  ];
  for (const title of titles) {
    expect(folderDialogOptions({ title }, home), JSON.stringify(title)).toEqual(today);
  }
});

it("counts a flag only when it is exactly true, so a path in its place is ignored", () => {
  for (const value of ["/etc", "true", 1, {}, [true], home]) {
    expect(folderDialogOptions({ startAtHome: value, showHidden: value }, home), String(value)).toEqual(today);
  }
});

it("never lets the window choose where the dialog opens", () => {
  const inputs: unknown[] = [
    { defaultPath: "/etc" },
    { defaultPath: "/etc", startAtHome: true },
    { startAtHome: "/etc" },
    { startAtHome: true, homeDir: "/etc", home: "/etc" },
    { startAtHome: { defaultPath: "/etc" } },
    { title: "/etc", startAtHome: true },
  ];
  for (const input of inputs) {
    const { defaultPath } = folderDialogOptions(input, home);
    expect(defaultPath === undefined || defaultPath === home, JSON.stringify(input)).toBe(true);
  }
});

it("returns only the options it knows, whatever else is sent", () => {
  const input = {
    startAtHome: true, showHidden: true, title: "Pick a folder",
    properties: ["openFile", "multiSelections", "createDirectory"], buttonLabel: "Delete", message: "Pick /etc",
    filters: [{ name: "All", extensions: ["*"] }], securityScopedBookmarks: true,
  };
  const options = folderDialogOptions(input, home);
  expect(Object.keys(options).sort()).toEqual(["defaultPath", "message", "properties", "title"]);
  expect(options.properties).toEqual(["openDirectory", "showHiddenFiles"]);
  expect(options.message).toBe("Pick a folder");
});

it("opens where it was last when the home folder is not known", () => {
  for (const unknown of ["", "relative/home", undefined as unknown as string]) {
    expect(folderDialogOptions({ startAtHome: true }, unknown)).toEqual(today);
  }
});
