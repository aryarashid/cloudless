import { expect, it } from "vitest";

import { externalUrl } from "./externalUrl";

it("opens web links", () => {
  expect(externalUrl("https://example.com/a?b=1#c").href).toBe("https://example.com/a?b=1#c");
  expect(externalUrl("http://example.com").href).toBe("http://example.com/");
});

it("opens email links", () => {
  expect(externalUrl("mailto:a@b.co").href).toBe("mailto:a@b.co");
  expect(externalUrl("mailto:a@b.co?subject=Hello").href).toBe("mailto:a@b.co?subject=Hello");
});

it("refuses every other kind of link", () => {
  for (const value of [
    "file:///etc/hosts", "javascript:alert(1)", "data:text/html,<p>hi</p>", "vscode://file/etc/hosts",
    "tel:+15550100", "smb://server/share", "ftp://example.com/file", "about:blank", "blob:https://example.com/id",
  ]) {
    expect(() => externalUrl(value), value).toThrow("Only web and email links can be opened.");
  }
});

it("refuses web links that carry a sign-in name or password", () => {
  expect(() => externalUrl("https://user:pass@example.com")).toThrow();
  expect(() => externalUrl("https://user@example.com")).toThrow();
});

it("refuses anything that is not a link", () => {
  for (const value of [undefined, null, 42, {}, ["https://example.com"]]) {
    expect(() => externalUrl(value)).toThrow("Expected a URL.");
  }
  expect(() => externalUrl("not a link")).toThrow();
  expect(() => externalUrl("")).toThrow();
});
