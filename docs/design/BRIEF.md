# Cloudless Brand & Design Brief

## Subject & Point of View
Cloudless is a quiet, private, local AI desktop instrument that runs on the computer already on your desk. It is not a cloud SaaS product, not a flashy AI chatbot, and not a developer toy. Its craft references are native macOS utilities (**Things 3**, **NetNewsWire**, **iA Writer**, **Transmit**, **Linear**), **Dieter Rams / Braun hardware**, and **clean editorial print**.

Every surface should feel calm, native, intentional, and unmistakably human-crafted.

## Color System (Named Tokens)

### Daylight (Light Theme)
- **Pure Canvas** `#FFFFFF` — primary reading and conversation canvas
- **Recessed Chrome** `#F5F5F7` — sidebar, quiet wells, secondary pills
- **Ink** `#111214` — primary text and monochrome mark
- **Secondary Ink** `#555961` — secondary prose, labels, captions
- **Muted Slate** `#686D76` — hints, timestamps, inactive icons
- **Clear Sky Blue** `#184687` — single restrained brand accent (primary CTA, active indicators, focus rings, chart series 1)
- **Sunlit Brass** `#C6811E` — warm optical glint (sun mark accent, chart series 2, subtle takeaway rule)
- **Alpine Sage** `#247254` — positive/success state, chart series 3
- **Structural Hairline** `rgba(17, 18, 20, 0.09)` — dividers and table rules only

### Twilight (Dark Theme)
- **Obsidian Canvas** `#141416` — primary canvas (neutral dark aluminum, never generic dark navy `#0A0E17`)
- **Elevated Slate** `#1B1B1E` — elevated surfaces (composer, cards, charts, dialogs)
- **Deep Well** `#0E0E10` — sidebar, recessed tracks, code wells
- **Chalk Ink** `#F2F2F4` — primary text
- **Silver Ink** `#9A9EA8` — secondary prose and labels
- **Dim Pewter** `#858A95` — hints and inactive controls
- **Clear Sky Steel** `#5E9CF0` — restrained dark-mode brand accent
- **Warm Brass** `#E0A347` — dark-mode sun accent and chart series 2
- **Pine Mist** `#52A885` — dark-mode positive state and chart series 3
- **Structural Hairline** `rgba(255, 255, 255, 0.09)` — dividers and crisp dark surface rings

## Typography (Zero Webfont Bloat)
- **Display & UI:** Native OS system sans (`-apple-system, BlinkMacSystemFont, "SF Pro Display" / "SF Pro Text", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif`), tight display tracking `-0.025em`, antialiased on macOS, `text-wrap: balance` on headings, `text-wrap: pretty` on body copy, max 66–72ch reading measure.
- **Technical / Code / Hardware Specs:** Native OS monospace (`ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace`), `font-variant-numeric: tabular-nums` on every live number (tok/s, progress, GB, timestamps).

## Brand Mark (Sun & Horizon)
A single warm brass sun disc floating in clear sky above one crisp horizon rule. No frame, no spinner ring, no hill silhouette. The app icon puts it in a dawn sky: night at the top of the tile, warm light at the horizon, dark ground below the rule. On macOS (`icon.icns`) the tile is the Apple HIG 824px squircle with true RGBA transparency outside it and hand-tuned native 16px, 32px, and 64px masters. `scripts/generate-icons.mjs` draws every size.

## Word-mark
The drawn Cloudless word-mark uses Jost Medium outlines (SIL Open Font License 1.1), with the letter o replaced by a brass sun disc. Letters follow the ink colour; the sun follows the light or dark brass token. Never set it in live text. Minimum height is 14 px; below that use the glyph mark alone.

## Motion
- **Sunrise:** The horizon draws from the centre outwards, then the sun rises from behind it and settles without a bounce. Brand moments use `cubic-bezier(0.22, 1, 0.36, 1)` over 900 to 1600 ms.
- **Launch:** While the app starts, the word-mark stands alone. Its letters are there at once, and the sun comes up from under the baseline into the o in under a second. If the app is still starting after that, the sun dims and brightens slowly. No spinner beside it, and one sun on the screen: never the mark and the word-mark together.
- **Empty chat:** A faint wash of Clear Sky at the top of the pane and warm light around the mark's sun. Both go once the chat has a message.
- **Waiting:** The sun rests on the horizon and breathes from scale 0.94 to 1 with a soft halo, on a 2.4 s cycle.
- **Placement:** One orchestrated moment per screen. Keep brand motion to connecting, new chat and the wait before a reply starts. Ordinary controls keep 150 to 250 ms ease-out; no fade-and-slide on every block.
- **Website chapters:** Each chapter opens on a full-width band of sky at its own hour. Daylight runs from late morning to golden hour down the page, and Twilight from deep night towards dusk. The title rises out of the band's horizon rule as it scrolls in, and screenshots tilt up from the rule. These are tied to scroll, so they stop when the reader stops. Paper and text surfaces are never tinted.
- **Website demos:** Three small ones, each driven by the reader. The step limits count up once. The memory picker lights every catalog model that fits, left to right, and names the three picks. The Wi-Fi switch strikes out every outside request while a sample reply keeps writing. Without scripts the page reads the same without them.
- **Reduced motion:** Show the final state at once, with no movement. Reserve the mark's box and animate only transform and opacity.

## Surface & Interaction Craft
- **Concentric radii:** `outerRadius = innerRadius + padding` (e.g. composer `20px` outer, `8px` pad, `12px` inner controls).
- **Shadows for elevation, borders for structure:** Subtle layered `box-shadow` on elevated light-mode surfaces; crisp `1px` translucent rings in dark mode.
- **Image outlines:** `1px` inset pure black `oklch(0 0 0 / 0.1)` in light mode, pure white `oklch(1 0 0 / 0.1)` in dark mode.
- **Motion restraint:** Purposeful brand motion at the moments above; exact transition properties (never `transition: all`), interruptible CSS transitions, and `prefers-reduced-motion` respected.

## Never List (AI Design & Copy Tells to Eliminate)
1. Never italicize or accent-color the final phrase of a headline.
2. Never use tracked-out ALL-CAPS eyebrow labels above headings.
3. Never join metadata with middle-dot chains (`A · B · C`). Use plain sentences, slashes, or structured rows.
4. Never use warm cream (`#FAF7F2` / `#F4F1EA`) paired with terracotta or bright SaaS cobalt.
5. Never chop content into 2x2 rounded SaaS starter cards with pastel icon boxes. Use clean single-column hairline lists.
6. Never use em dashes (`—`), AI hype words (`delve`, `seamless`, `elevate`, `landscape`, `vibrant`), or filler phrases.
7. Never use decorative numbered badges (`01 / 02 / 03`) unless the content is strictly a sequential procedure.
