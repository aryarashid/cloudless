/**
 * Where a key press moves the choice in a radio group of `count` options, starting from `index`.
 * Arrows step to the next or previous option and wrap round, Home and End jump to the ends.
 * Any other key returns null and is left alone.
 */
export function radioKeyTarget(key: string, index: number, count: number): number | null {
  if (count <= 0) return null;
  switch (key) {
    case "ArrowRight":
    case "ArrowDown":
      return (index + 1) % count;
    case "ArrowLeft":
    case "ArrowUp":
      return (index - 1 + count) % count;
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * Where a key press moves the selection in a horizontal tab list of `count` tabs, starting from
 * `index`. Left and Right step and wrap round, Home and End jump to the ends. Up and Down are left
 * alone, so they still scroll whatever the tabs sit above. Any other key returns null.
 */
export function tabKeyTarget(key: string, index: number, count: number): number | null {
  if (key === "ArrowUp" || key === "ArrowDown") return null;
  return radioKeyTarget(key, index, count);
}
