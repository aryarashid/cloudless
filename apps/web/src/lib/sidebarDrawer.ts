// Where keyboard focus goes when the sidebar, floating over the chat in a narrow window, closes.
// While it is open the chat behind it is inert, so focus has to come back out to something usable
// when it closes, or it falls to the page and Tab starts over.

/** The parts of an element this needs, so it can be tried without a browser. */
export interface FocusableLike {
  focus(options?: FocusOptions): void;
  readonly isConnected: boolean;
}

/**
 * What had focus before the drawer opened, if it can take focus again once it closes. Null when
 * nothing did or it has since gone; the caller then puts focus in the message box.
 */
export function focusAfterDrawerCloses(opener: FocusableLike | null, body: unknown): FocusableLike | null {
  if (!opener || opener === body || !opener.isConnected) return null;
  return opener;
}
