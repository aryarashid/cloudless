/**
 * The port the bundled server asks for first. Unsent drafts and the window's layout are stored
 * under the address the window loads, port included, so they only survive a restart when the
 * port stays the same.
 */
export const preferredServerPort = 24317;

/**
 * Port settings for the bundled server. It takes the preferred port when it is free and any free
 * port when it is busy, and reports the one it got. The window loads the address it reports.
 */
export function serverPortEnv(): { CLOUDLESS_PORT: string; CLOUDLESS_PORT_FALLBACK: string } {
  return { CLOUDLESS_PORT: String(preferredServerPort), CLOUDLESS_PORT_FALLBACK: "1" };
}
