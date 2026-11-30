# Cloudless Brand & Design Brief

## Subject & Point of View
Cloudless is a quiet, private, local AI desktop instrument that runs on the computer already on your desk. It is not a cloud SaaS product, not a flashy AI chatbot, and not a developer toy. Its physical references are **Dieter Rams / Braun hardware**, **Leica optical instruments**, **Things 3**, **iA Writer**, and **fine Japanese mineral stationery**.

Every surface should feel calm, tactile, intentional, and unmistakably human-crafted.

## Color System (Named Tokens)

### Clear Air (Daylight — Light Theme)
- **Mineral Paper** `#F5F6F4` — primary canvas (cool limestone daylight, never warm beige `#FAF7F2` or harsh `#FFFFFF`)
- **Pure Sheet** `#FFFFFF` — elevated surfaces (composer, active tabs, dialogs, charts)
- **Recessed Stone** `#ECEEEB` — sidebar, quiet wells, secondary pills
- **Carbon Ink** `#141618` — primary text and monochrome mark
- **Graphite Ink** `#525860` — secondary prose, labels, captions
- **Muted Slate** `#7C838C` — hints, timestamps, inactive icons
- **Horizon Ultramarine** `#1A4B8C` — single restrained brand accent (primary CTA, active indicators, focus rings, chart series 1)
- **Sunlit Brass** `#B57626` — warm optical glint (zenith mark accent, chart series 2, subtle takeaway rule)
- **Alpine Sage** `#2C6E58` — local/private status dot, positive/success state, chart series 3
- **Structural Hairline** `rgba(20, 22, 24, 0.09)` — dividers and table rules only

### Observatory (Twilight — Dark Theme)
- **Obsidian Graphite** `#111214` — primary canvas (anodized black aluminum, never generic dark navy `#0A0E17`)
- **Anodized Slate** `#181A1D` — elevated surfaces (composer, cards, charts, dialogs)
- **Deep Well** `#0C0D0F` — sidebar, recessed tracks, code wells
- **Chalk Ink** `#ECEEF0` — primary text
- **Silver Ink** `#9CA3AC` — secondary prose and labels
- **Dim Pewter** `#666D76` — hints and inactive controls
- **Clear Sky Steel** `#6BA3E8` — restrained dark-mode brand accent
- **Warm Brass** `#D9A154` — dark-mode optical warmth and chart series 2
- **Pine Mist** `#59A98C` — dark-mode local status dot and chart series 3
- **Structural Hairline** `rgba(255, 255, 255, 0.08)` — dividers and crisp dark surface rings

## Typography
- **Display / Editorial Voice:** `Instrument Serif` (upright 400, tight tracking `-0.02em` to `-0.03em`, `text-wrap: balance`). Used sparingly: hero headline, manifesto heading, and the quiet app welcome greeting. **Never** italicize or color-accent the last two words of a headline.
- **UI & Long-Form Body:** `IBM Plex Sans` (400, 500, 600), antialiased on macOS, `text-wrap: pretty` on short-to-medium paragraphs, max 66–72ch reading measure.
- **Technical / Code / Hardware Specs:** `IBM Plex Mono` (400, 500), `font-variant-numeric: tabular-nums` on every live number (tok/s, progress, GB, timestamps).

## Brand Mark (Optical Horizon Monogram)
A precision geometric aperture frame containing a crisp open sky arc, a quiet horizontal plane, and a single restrained brass zenith dot (or pure monochrome in 16px chrome). Works identically at 16px in a macOS sidebar, 32px in a browser favicon, and 1024px as a sculpted macOS app icon.

## Surface & Interaction Craft (`make-interfaces-feel-better`)
- **Concentric radii:** `outerRadius = innerRadius + padding` (e.g. composer `20px` outer, `8px` pad, `12px` inner controls).
- **Shadows for elevation, borders for structure:** Layered translucent `box-shadow` on elevated light-mode surfaces (`0 0 0 1px oklch(0 0 0 / 0.06), 0 1px 2px -1px oklch(0 0 0 / 0.06), 0 4px 12px oklch(0 0 0 / 0.04)`); single crisp `0 0 0 1px oklch(1 0 0 / 0.08)` ring in dark mode.
- **Image outlines:** `1px` inset pure black `oklch(0 0 0 / 0.1)` in light mode, pure white `oklch(1 0 0 / 0.1)` in dark mode. Never tinted neutrals.
- **Tactile press:** `active:scale-[0.96]` on interactive buttons; optical padding adjustment on icon+text buttons (`icon side = text side - 2px`).
- **Motion restraint:** Exact transition properties (never `transition: all`), interruptible CSS transitions, single calm entrance where hierarchy benefits, `prefers-reduced-motion` respected.

## Never List (AI Design & Copy Tells to Eliminate)
1. Never italicize or accent-color the final phrase of a headline.
2. Never use tracked-out ALL-CAPS eyebrow labels above headings.
3. Never join metadata with middle-dot chains (`A · B · C`). Use clean spacing or structured specification rows.
4. Never use warm cream (`#FAF7F2` / `#F4F1EA`) paired with terracotta or bright SaaS cobalt.
5. Never chop content into identical rounded SaaS starter cards with pastel icon boxes.
6. Never use em dashes (`—`), AI hype words (`delve`, `seamless`, `elevate`, `landscape`, `vibrant`), or filler phrases.
7. Never use decorative numbered badges (`01 / 02 / 03`) unless the content is strictly a sequential procedure.
