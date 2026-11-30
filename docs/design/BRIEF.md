# Cloudless Brand & Design Brief

## Subject & Point of View
Cloudless is a quiet, private, local AI desktop instrument that runs on the computer already on your desk. It is not a cloud SaaS product, not a flashy AI chatbot, and not a developer toy. Its craft references are native macOS utilities (**Things 3**, **NetNewsWire**, **iA Writer**, **Transmit**, **Linear**), **Dieter Rams / Braun hardware**, and **clean editorial print**.

Every surface should feel calm, native, intentional, and unmistakably human-crafted.

## Color System (Named Tokens)

### Daylight (Light Theme)
- **Pure Canvas** `#FFFFFF` — primary reading and conversation canvas
- **Recessed Chrome** `#F5F5F7` — sidebar, quiet wells, secondary pills
- **Ink** `#111214` — primary text and monochrome mark
- **Secondary Ink** `#5A5E66` — secondary prose, labels, captions
- **Muted Slate** `#7C838C` — hints, timestamps, inactive icons
- **Clear Sky Blue** `#1B5AA6` — single restrained brand accent (primary CTA, active indicators, focus rings, chart series 1)
- **Sunlit Brass** `#B57626` — warm optical glint (sun mark accent, chart series 2, subtle takeaway rule)
- **Alpine Sage** `#2C6E58` — positive/success state, chart series 3
- **Structural Hairline** `rgba(17, 18, 20, 0.09)` — dividers and table rules only

### Twilight (Dark Theme)
- **Obsidian Canvas** `#141416` — primary canvas (neutral dark aluminum, never generic dark navy `#0A0E17`)
- **Elevated Slate** `#1C1D20` — elevated surfaces (composer, cards, charts, dialogs)
- **Deep Well** `#0E0E10` — sidebar, recessed tracks, code wells
- **Chalk Ink** `#F2F3F5` — primary text
- **Silver Ink** `#9B9FA8` — secondary prose and labels
- **Dim Pewter** `#666D76` — hints and inactive controls
- **Clear Sky Steel** `#6BA3E8` — restrained dark-mode brand accent
- **Warm Brass** `#E0A03E` — dark-mode sun accent and chart series 2
- **Pine Mist** `#59A98C` — dark-mode positive state and chart series 3
- **Structural Hairline** `rgba(255, 255, 255, 0.09)` — dividers and crisp dark surface rings

## Typography (Zero Webfont Bloat)
- **Display & UI:** Native OS system sans (`-apple-system, BlinkMacSystemFont, "SF Pro Display" / "SF Pro Text", "Segoe UI Variable", "Segoe UI", system-ui, sans-serif`), tight display tracking `-0.025em`, antialiased on macOS, `text-wrap: balance` on headings, `text-wrap: pretty` on body copy, max 66–72ch reading measure.
- **Technical / Code / Hardware Specs:** Native OS monospace (`ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace`), `font-variant-numeric: tabular-nums` on every live number (tok/s, progress, GB, timestamps).

## Brand Mark (Sun & Horizon)
A single warm brass sun disc floating in clear sky above one crisp horizon rule. No frame, no spinner ring, no hill silhouette. In macOS Dock icons (`icon.icns`), it sits on a deep anodized obsidian Apple HIG 824px squircle with true RGBA transparency outside the squircle and hand-tuned native 16px, 32px, and 64px masters.

## Surface & Interaction Craft
- **Concentric radii:** `outerRadius = innerRadius + padding` (e.g. composer `20px` outer, `8px` pad, `12px` inner controls).
- **Shadows for elevation, borders for structure:** Subtle layered `box-shadow` on elevated light-mode surfaces; crisp `1px` translucent rings in dark mode.
- **Image outlines:** `1px` inset pure black `oklch(0 0 0 / 0.1)` in light mode, pure white `oklch(1 0 0 / 0.1)` in dark mode.
- **Motion restraint:** Exact transition properties (never `transition: all`), interruptible CSS transitions, `prefers-reduced-motion` respected.

## Never List (AI Design & Copy Tells to Eliminate)
1. Never italicize or accent-color the final phrase of a headline.
2. Never use tracked-out ALL-CAPS eyebrow labels above headings.
3. Never join metadata with middle-dot chains (`A · B · C`). Use plain sentences, slashes, or structured rows.
4. Never use warm cream (`#FAF7F2` / `#F4F1EA`) paired with terracotta or bright SaaS cobalt.
5. Never chop content into 2x2 rounded SaaS starter cards with pastel icon boxes. Use clean single-column hairline lists.
6. Never use em dashes (`—`), AI hype words (`delve`, `seamless`, `elevate`, `landscape`, `vibrant`), or filler phrases.
7. Never use decorative numbered badges (`01 / 02 / 03`) unless the content is strictly a sequential procedure.
