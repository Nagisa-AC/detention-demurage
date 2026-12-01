# Tidemark design: direction AD (updated Nov 28, 2026)

Reference for the design kit (B1) and every later reskin. This folder is reference only. Nothing here ships as-is.

- `Tidemark - Every Screen (Nov 28).pdf`: all 68 screens and report pages, with launch / after-attorney / later tags and "Updated" notes.
- `renders/`: one image per screen, same names as `screens/`.
- `screens/`: the HTML each render was made from. Read these for exact spacing, sizes and structure.
- `fonts/`: the woff2 files the screens use (SIL Open Font License).

Screen prefixes: `S` public site, `O` onboarding, `P` customer portal, `R` Protect (premium), `F` larger customers, `I` internal tool, `W` emails and alerts.

## Typography

| Use | Font | Weights |
|---|---|---|
| Headings, page titles, big numbers (money, counts, KPIs) | Fraunces (serif) | 300, 400, 600 |
| Everything else: body, tables, forms, buttons, nav | Inter | 300, 400, 500, 600, 700 |
| Codes: container numbers, invoice numbers, ids | monospace (`ui-monospace, monospace`) | 400 |

- Headings: Fraunces 400, letter-spacing -0.01em. The logo wordmark is Fraunces 600, 20px.
- Eyebrow labels (small caps above a section): Inter 600, 11px, uppercase, letter-spacing 0.12em. The kit uses teal `#2D796E`. Drawn as `#2F7F74`.

## Color

The blocks below are what the screens were drawn with. The kit applies a different value where the drawn pair misses WCAG AA. Each applied value is listed as "applied", with the drawn value beside it.

### Applied in the kit

| Use | Applied | Drawn as | Why |
|---|---|---|---|
| Neutral pill and chip text | `#59687C` | `#5B6B7F` on `#ECE5D8` | The drawn mute on the chip background is 4.35:1. |
| Portal good text | `#2C776D` | `#2F7F74` on `#E4F0EE` | The drawn teal on the green background is 4.08:1. |
| Portal warn text | `#9B6211` | `#A86A12` on `#FBF1DE` | The drawn amber on the amber background is 3.96:1. |
| Eyebrow | `#2D796E` | `#2F7F74` | Teal on cream is 4.16:1. Inter 600, 11px, letter-spacing 0.12em. |
| Placeholder and helper text | `#5F6E82` | `#93A0B0` | Drawn dim is 2.66:1 on white, 2.32:1 on cream and 2.49:1 on `#FAF7F1`. `#5F6E82` is 5.20:1 on white, 4.54:1 on cream and 4.86:1 on `#FAF7F1`, so this text can sit on any of the three. |
| Empty-cell dash | `#93A0B0` | `#93A0B0` | Decorative. It stays the drawn dim. |
| Card, panel, and divider line | `#DDD5C6` | `#DDD5C6` | Kept. It is not a control boundary. |
| Control border | `#75869B` | none | Inputs, selects, checkboxes, and secondary buttons. Navy gray, the same hue family as mute `#5B6B7F`. 3.72:1 on white, 3.48:1 on `#FAF7F1`, 3.25:1 on cream. |

Internal good text stays `#1F5F56` on `#E4F0EE`. Internal warn text stays `#8A5A0B` on `#FBF1DE`. Internal bad text stays `#9A3A26` on `#FBEDE8`. Portal bad text stays `#B8472F` on `#FBEDE8`. Those drawn pairs already pass. The destructive button uses the internal bad pair, with the control border for its edge. A selected table row, when the table is built, uses the light panel `#FAF7F1` with a navy inset.

### Brand

| Name | Hex | Use |
|---|---|---|
| Navy | `#0B2340` | Ink, the header bar, primary buttons |
| Navy 2 | `#16365C` | Active nav item on the navy header |
| Navy 3 | `#24405F` | Secondary ink |
| Cream | `#F4EFE6` | Page background (internal tool), section backgrounds |
| Teal | `#2F7F74` | Accent, eyebrows, positive state |
| Header link | `#8FA6BF` | Inactive nav links on navy |

### Customer portal theme (`PORTAL`)

```
--bg:#FFFFFF  --bg2:#F4EFE6  --line:#DDD5C6  --line2:#ECE5D8
--ink:#0B2340  --ink2:#24405F  --mute:#5B6B7F  --dim:#93A0B0
--blue:#0B2340  --blueBg:#E8EEF4
--red:#B8472F  --redBg:#FBEDE8  --redBar:#C8553D
--green:#2F7F74  --greenBg:#E4F0EE
--amber:#A86A12  --amberBg:#FBF1DE
--free:#C9D3DD  --charged:#7F98B3
table header background: #FAF7F1
```

### Internal tool theme (`INTERNAL`)

```
--bg:#F4EFE6  --panel:#FFFFFF  --panel2:#FAF7F1  --line:#DDD5C6  --line2:#ECE5D8
--ink:#0B2340  --mute:#5B6B7F  --dim:#93A0B0
--accent:#0B2340  --accentInk:#FFFFFF
--good:#E4F0EE  --goodInk:#1F5F56
--warn:#FBF1DE  --warnInk:#8A5A0B
--bad:#FBEDE8  --badInk:#9A3A26
--chip:#ECE5D8
```

`--free` and `--charged` are the free-time and charged-day bars on container timelines.

## Shape

- Buttons are pills: `border-radius: 999px`.
- Screenshots and cards sit on a soft shadow: `0 6px 24px rgba(11,35,64,.15)`.

## Logo

A cream circle with two waves (navy over teal) and a short vertical mast, beside the Fraunces wordmark "Tidemark". On dark backgrounds the colors invert (navy circle, cream strokes).

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 46 46">
  <circle cx="23" cy="23" r="22" fill="#F4EFE6"/>
  <path d="M8 26c5-4 10 4 15 0s10 4 15 0" stroke="#0B2340" stroke-width="2.6" fill="none" stroke-linecap="round"/>
  <path d="M8 32c5-4 10 4 15 0s10 4 15 0" stroke="#2F7F74" stroke-width="2.6" fill="none" stroke-linecap="round"/>
  <path d="M23 9v12" stroke="#0B2340" stroke-width="2.6" stroke-linecap="round"/>
</svg>
```
