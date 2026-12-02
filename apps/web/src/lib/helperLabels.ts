import { LOOK_AT_PICTURE_STEP } from "@cloudless/shared";

/**
 * The words for a step Cloudless runs itself before a reply is written, such as reading a picture
 * for a chat that cannot see one. Plain words only: a line never says what did the work or what it
 * runs on.
 */

/** How such a step is going: under way, finished, or it did not work. */
export type HelperState = "live" | "done" | "failed";

export const LOOKING_AT_PICTURE = "Looking at your picture";
export const LOOKED_AT_PICTURE = "Looked at your picture";
export const COULD_NOT_LOOK_AT_PICTURE = "Couldn't look at your picture";

/** Every line, by the step's name and how it is going. */
export const HELPER_LABELS: Readonly<Record<string, Readonly<Record<HelperState, string>>>> = {
  [LOOK_AT_PICTURE_STEP]: {
    live: LOOKING_AT_PICTURE,
    done: LOOKED_AT_PICTURE,
    failed: COULD_NOT_LOOK_AT_PICTURE,
  },
};

/** The line for a step by its name and state. Null for a step that has no line here. */
export function helperLine(name: string, state: HelperState): string | null {
  return Object.hasOwn(HELPER_LABELS, name) ? (HELPER_LABELS[name]?.[state] ?? null) : null;
}
