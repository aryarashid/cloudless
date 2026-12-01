import { expect, it } from "vitest";

import { followsAfterScroll } from "../../components/chat/ChatView";

it("lets go the moment the person scrolls up, however little", () => {
  // A slow trackpad scroll moves a few pixels at a time, still close to the end.
  expect(followsAfterScroll(true, 2157, 2160.5, 4)).toBe(false);
  expect(followsAfterScroll(true, 2000, 2160.5, 160.5)).toBe(false);
});

it("keeps following when the message box loses a line and the browser pulls the view up", () => {
  // The view got 23 px taller. It was at the end, so the browser moved it up by as much, and it
  // is still at the end. Nobody scrolled.
  expect(followsAfterScroll(true, 2137.5, 2160.5, 0.5)).toBe(true);
  expect(followsAfterScroll(true, 2008, 2180, 0)).toBe(true);
});

it("follows again once the person is back at the end", () => {
  expect(followsAfterScroll(false, 2150, 1900, 10.5)).toBe(true);
  // Scrolling down, but not there yet.
  expect(followsAfterScroll(false, 1900, 1700, 260)).toBe(false);
  // A reply that grows under a view that is following changes nothing.
  expect(followsAfterScroll(true, 2160.5, 2160.5, 80)).toBe(true);
});
