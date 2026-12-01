import { expect, it } from "vitest";

import { followsAfterScroll, type ScrollState } from "../../components/chat/ChatView";

/** A view 600 px tall, at the end of 2,760.5 px of conversation. */
const atEnd: ScrollState = { top: 2160.5, height: 600, contentHeight: 2760.5 };

it("lets go the moment the person scrolls up, however little", () => {
  // A slow trackpad scroll moves a few pixels at a time, still close to the end.
  expect(followsAfterScroll(true, { ...atEnd, top: 2157 }, atEnd)).toBe(false);
  expect(followsAfterScroll(true, { ...atEnd, top: 2000 }, atEnd)).toBe(false);
  // The reply grew meanwhile. That does not explain a view that moved up.
  expect(followsAfterScroll(true, { ...atEnd, top: 2157, contentHeight: 2789 }, atEnd)).toBe(false);
});

it("keeps following when the message box loses a line and the browser pulls the view up", () => {
  // The view got 23 px taller. It was at the end, so the browser moved it up by as much, and it
  // is still at the end. Nobody scrolled.
  expect(followsAfterScroll(true, { ...atEnd, top: 2137.5, height: 623 }, atEnd)).toBe(true);
  // Several lines at once.
  expect(followsAfterScroll(true, { ...atEnd, top: 1988.5, height: 772 }, atEnd)).toBe(true);
});

it("keeps following when a new line of the reply arrives before that pull is seen", () => {
  // The same 23 px pull. By the time the scroll is looked at, the reply is 28.5 px longer, so
  // the view is no longer at the end. It still was not the person who moved it.
  expect(followsAfterScroll(true, { top: 2137.5, height: 623, contentHeight: 2789 }, atEnd)).toBe(true);
});

it("keeps following when the conversation gets shorter and the browser pulls the view up", () => {
  expect(followsAfterScroll(true, { ...atEnd, top: 2120.5, contentHeight: 2720.5 }, atEnd)).toBe(true);
});

it("lets go when the view moved up further than the browser would pull it", () => {
  // The message box lost a line, 23 px, and the view is 80 px higher. The person scrolled as well.
  expect(followsAfterScroll(true, { ...atEnd, top: 2080.5, height: 623 }, atEnd)).toBe(false);
});

it("follows again once the person is back at the end", () => {
  const up: ScrollState = { ...atEnd, top: 1900 };
  expect(followsAfterScroll(false, { ...atEnd, top: 2150 }, up)).toBe(true);
  // Scrolling down, but not there yet.
  expect(followsAfterScroll(false, { ...atEnd, top: 1900 }, { ...atEnd, top: 1700 })).toBe(false);
  // A reply that grows under a view that is following changes nothing.
  expect(followsAfterScroll(true, { ...atEnd, contentHeight: 2840.5 }, atEnd)).toBe(true);
});
