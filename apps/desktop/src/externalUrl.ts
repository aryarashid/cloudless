/**
 * The gate every link passes before the system opens it: links clicked in a reply, new windows and
 * navigations away from the app. Web links open in the browser and email links open the mail app.
 * Anything else is refused.
 */
export function externalUrl(value: unknown): URL {
  if (typeof value !== "string") throw new Error("Expected a URL.");
  const url = new URL(value);
  if (!["http:", "https:", "mailto:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Only web and email links can be opened.");
  }
  return url;
}
