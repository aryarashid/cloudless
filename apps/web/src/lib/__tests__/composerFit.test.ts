import { expect, it } from "vitest";

import { fitField } from "../../components/chat/Composer";

/** The toolbar and borders around the field, and the field's own smallest height, in pixels. */
const CHROME = 46;
const ONE_LINE = 52;

/**
 * A stand-in for the browser's layout, which these tests do not have. The card is as tall as its
 * field plus its own chrome, and never under its min-height. A field set to "auto" falls back to
 * one line. Reading a size lays everything out, as it does in a browser, and the card's height at
 * each of those moments is kept: that is the height the conversation above was laid out against.
 */
function fakeComposer(textHeight: number, fieldHeight: number) {
  const laidOut: number[] = [];
  const cardStyle = { minHeight: "" };
  const fieldStyle = { height: `${fieldHeight}px`, overflowY: "hidden" };
  const field = () => (fieldStyle.height === "auto" ? ONE_LINE : Number.parseFloat(fieldStyle.height));
  const layout = () => {
    const height = Math.max(Number.parseFloat(cardStyle.minHeight) || 0, field() + CHROME);
    laidOut.push(height);
    return height;
  };
  const card = {
    style: cardStyle,
    get offsetHeight() {
      return layout();
    },
  };
  const element = {
    style: fieldStyle,
    parentElement: card,
    get scrollHeight() {
      layout();
      return Math.max(textHeight, field());
    },
  };
  return { element: element as unknown as HTMLTextAreaElement, card, fieldStyle, laidOut };
}

it("keeps the message box at its height while it measures a longer message", () => {
  // Three lines are showing and a fourth was just typed.
  const { element, card, fieldStyle, laidOut } = fakeComposer(122, 98);
  const before = card.offsetHeight;
  fitField(element);

  // The box never got shorter on the way, so the conversation above it was never resized and
  // its scroll position was never pulled away from the bottom.
  expect(Math.min(...laidOut)).toBe(before);
  // It ends at the height of its text, and is free to shrink again later.
  expect(fieldStyle.height).toBe("122px");
  expect(card.style.minHeight).toBe("");
  expect(card.offsetHeight).toBe(122 + CHROME);
});

it("still shrinks when lines are deleted, without dipping under where it ends", () => {
  const { element, card, fieldStyle, laidOut } = fakeComposer(75, 144);
  fitField(element);
  expect(fieldStyle.height).toBe("75px");
  expect(card.style.minHeight).toBe("");
  expect(card.offsetHeight).toBe(75 + CHROME);
  expect(Math.min(...laidOut)).toBe(75 + CHROME);
});

it("stops growing at its limit and scrolls from there", () => {
  const { element, fieldStyle } = fakeComposer(400, 98);
  fitField(element);
  expect(fieldStyle.height).toBe("224px");
  expect(fieldStyle.overflowY).toBe("auto");

  const short = fakeComposer(75, 98);
  fitField(short.element);
  expect(short.fieldStyle.overflowY).toBe("hidden");
});
