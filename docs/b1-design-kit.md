# B1: Shared design kit

Plan only. No kit code in this pull. H2c stays paused, approval stays frozen, and nothing in H2 changes. Reskins are B2 (staff) and B3 (portal). The report is E1. This pull does not apply a migration or Terraform, and it is not merged.

The reference is `design/tidemark/`. `README.md` is the source for tokens, fonts, and the logo. `screens/` is the source for structure. `renders/` is the picture of each screen. The folder is reference only. Nothing in it ships as-is.

Screen prefixes: `I` internal tool, `P` customer portal, `O` onboarding, `S` public site, `R` Protect, `F` larger customers, `W` emails. B1 harvests components that repeat across the `I` and `P` screens. A pattern that appears on one screen stays out, except the two items named below where the request asks for them and the screens only draw them once.

## 1. Tokens

One TypeScript module, `packages/ui/src/tokens.ts`, holds every hex value. A small generator writes the CSS custom properties from that module. Components refer to `var(--tm-…)`. A test fails if any other file under `packages/ui` contains a hex color.

Two themes, both light, set on a wrapper:

- `data-tidemark="internal"` for the staff app. Page background cream, panels white.
- `data-tidemark="portal"` for the customer portal. Page background white, bands and table headers cream.

The attribute is `data-tidemark`, so it does not collide with the staff app's existing `data-theme="light"|"dark"`.

### Brand, from the README

| Token | Hex | Use |
|---|---|---|
| Navy | `#0B2340` | Ink, header bar, primary button |
| Navy 2 | `#16365C` | Active nav item on the navy header |
| Navy 3 | `#24405F` | Secondary ink |
| Cream | `#F4EFE6` | Internal page background |
| Teal | `#2F7F74` | Accent, eyebrows, positive state |
| Header link | `#8FA6BF` | Inactive nav and the user line on navy |

### Internal theme

| Property | Hex |
|---|---|
| `--tm-bg` | `#F4EFE6` |
| `--tm-panel` | `#FFFFFF` |
| `--tm-panel-2` | `#FAF7F1` |
| `--tm-line` | `#DDD5C6` |
| `--tm-line-2` | `#ECE5D8` |
| `--tm-ink` | `#0B2340` |
| `--tm-mute` | `#5B6B7F` |
| `--tm-dim` | `#93A0B0` |
| `--tm-accent` | `#0B2340` |
| `--tm-accent-ink` | `#FFFFFF` |
| `--tm-good` | `#E4F0EE` |
| `--tm-good-ink` | `#1F5F56` |
| `--tm-warn` | `#FBF1DE` |
| `--tm-warn-ink` | `#8A5A0B` |
| `--tm-bad` | `#FBEDE8` |
| `--tm-bad-ink` | `#9A3A26` |
| `--tm-chip` | `#ECE5D8` |

### Portal theme

| Property | Hex |
|---|---|
| `--tm-bg` | `#FFFFFF` |
| `--tm-bg-2` | `#F4EFE6` |
| `--tm-line` | `#DDD5C6` |
| `--tm-line-2` | `#ECE5D8` |
| `--tm-ink` | `#0B2340` |
| `--tm-ink-2` | `#24405F` |
| `--tm-mute` | `#5B6B7F` |
| `--tm-dim` | `#93A0B0` |
| `--tm-blue` | `#0B2340` |
| `--tm-blue-bg` | `#E8EEF4` |
| `--tm-red` | `#B8472F` |
| `--tm-red-bg` | `#FBEDE8` |
| `--tm-red-bar` | `#C8553D` |
| `--tm-green` | `#2F7F74` |
| `--tm-green-bg` | `#E4F0EE` |
| `--tm-amber` | `#A86A12` |
| `--tm-amber-bg` | `#FBF1DE` |
| `--tm-free` | `#C9D3DD` |
| `--tm-charged` | `#7F98B3` |
| table header | `#FAF7F1` |

`--tm-free` and `--tm-charged` are recorded so a later container screen can use them. B1 does not build the timeline bar. It appears on the container record and the portal sign-in panel.

Shared semantic names (`--tm-ink`, `--tm-mute`, `--tm-good`, `--tm-warn`, `--tm-bad`, `--tm-line`) exist in both themes, so a component reads one name. Where the README uses two names for the same role, the portal value is the one the portal screens paint:

- Portal positive pills use teal `#2F7F74` on `#E4F0EE`. Internal positive pills use `#1F5F56` on `#E4F0EE`.
- Portal warning pills use amber `#A86A12` on `#FBF1DE`. Internal warning pills use `#8A5A0B` on `#FBF1DE`.
- Portal danger pills use `#B8472F` on `#FBEDE8`. Internal danger pills use `#9A3A26` on `#FBEDE8`.

### Fonts

| Use | Family | Weights |
|---|---|---|
| Headings, page titles, headline money and counts | Fraunces | 300, 400, 600 |
| Body, tables, forms, buttons, nav | Inter | 300, 400, 500, 600, 700 |
| Container numbers, invoice numbers, ids | `ui-monospace, monospace` | 400 |

Headings are Fraunces 400 with letter-spacing `-0.01em`. The wordmark is Fraunces 600 at 20px. Eyebrows are Inter 600, 11px, uppercase, letter-spacing `0.12em`, color teal `#2F7F74`. The screen CSS paints eyebrows in mute `#5B6B7F` at weight 500. The kit follows the README. Section 3 records that teal on cream misses AA.

The woff2 files already in `design/tidemark/fonts/` are copied into `packages/ui/fonts/` and loaded with `next/font/local` from a module the Next apps import. That keeps the files on our origin. The portal content-security policy already allows fonts only from `'self'`. The kit does not call `next/font/google` and does not add a font stylesheet URL. Fraunces and Inter are under the SIL Open Font License. The license text ships beside the files.

The root layouts of `dd-web` and `dd-portal` keep the Inter and IBM Plex Mono they load today. The gallery applies Fraunces, Inter, and the monospace stack on its own wrapper. Codes use the system monospace stack from the README, so the kit does not load a third webfont.

### Shape

Buttons are pills: `border-radius: 999px`. Cards use `0 6px 24px rgba(11, 35, 64, .15)` where the README shows a soft shadow. The `rgba()` is derived from navy in the token module, so the component file still has no hex literal.

## 2. Components

Each component is a React component in `packages/ui`. Props below are the public props. `className` is available on each for layout only. Color, type size, and radius come from the theme.

### Logo

Cream circle, navy wave, teal wave, navy mast, from the README SVG. On a dark surface the colors invert: navy circle, cream strokes.

Screens: every `I13`–`I18` header and every `P` header draw the cream-circle mark on the navy bar. The inverted mark is described in the README and is not drawn on an `I` or `P` screen.

| Prop | Type |
|---|---|
| `variant` | `"on-dark"` (cream circle) or `"on-light"` (navy circle, cream strokes) |
| `wordmark` | boolean, default true. Fraunces 600, 20px |
| `label` | optional string after the wordmark, such as `STAFF` on the internal header |

### Header

Navy bar, 56px, logo, nav, user cluster. Inactive links are `#8FA6BF`. The current item is navy 2 with white text and a pill radius. Portal headers add the company name and an Upload pill in the user cluster. Internal headers from `I13` on show the STAFF label.

Screens: `I02`–`I12` (wordmark only, older bar) and `I13`–`I18`, `P01`–`P15`.

| Prop | Type |
|---|---|
| `items` | `{ href: string; label: string; current?: boolean; count?: number }[]` |
| `user` | React node. Name, company, sign out |
| `mark` | `"staff"` or `"portal"` |

`count` renders the small count chip used on the internal nav.

### Page title

Eyebrow, then a Fraunces title. Optional meta line and a slot for actions on the right.

Screens: the eyebrow plus `h1` pair is on `I13`–`I18` and `P01`–`P15`. `I02`–`I12` use the older title row (Fraunces title, meta, actions) without an eyebrow. One component covers both. Omit `eyebrow` and the eyebrow is absent.

| Prop | Type |
|---|---|
| `eyebrow` | string, optional |
| `title` | string |
| `meta` | string, optional |
| `actions` | React node, optional |

### Button

Pill, 36px tall, Inter 500, 13px.

| Variant | Look | Screens |
|---|---|---|
| `primary` | Navy fill, white text | `I01`–`I04`, `I06`, `I08`–`I10`, `I12`, `I14`, `I16`–`I18`, `P04`, `P07`, `P09` |
| `secondary` | White fill, line border, navy text | `I03`–`I06`, `I08`–`I10`, `I12`, `I13`, `I15`, `I18`, `P01`, `P06`, `P07`, `P09`–`P12`, `P15` |
| `quiet` | Transparent background, navy text | `I06`, `I08` (previous and next page) |
| `destructive` | See the note under this table | The screens do not draw one |

`disabled` maps to the faded approve control on `I06` (opacity 0.45). Inactive text is exempt from the contrast minimum. The faded look stays, and the gallery shows it.

The teal filled button appears only on `P08`. It stays out.

Destructive is included because the request names it, and because later screens need a remove or withdraw action. It uses the existing bad pair: bad ink `#9A3A26` on bad background `#FBEDE8`, which passes AA (section 3). White text on the portal red `#B8472F` also passes (5.28:1) if a stronger fill is preferred. The gallery shows the soft pair. This is an addition, called out so it can be rejected before any reskin uses it.

| Prop | Type |
|---|---|
| `variant` | `"primary"` \| `"secondary"` \| `"quiet"` \| `"destructive"` |
| `disabled` | boolean |
| `type` | `"button"` \| `"submit"`, default `"button"` |
| `children` | React node |

### Stat tiles

A row of tiles. Label in small caps, value in Fraunces, optional unit, optional detail in mute.

Internal screens `I02`, `I03`, `I11`, `I12` use a full-bleed row with hairline dividers. Portal screens `P07`, `P09`, `P10` use the same content inside a white rounded strip. `appearance` selects the frame. The numbers are the same component.

| Prop | Type |
|---|---|
| `tiles` | `{ label: string; value: string; unit?: string; detail?: string }[]` |
| `appearance` | `"rule"` (internal) or `"strip"` (portal) |

`value` is text the caller already formatted. The tile does not parse or add numbers.

### Table

Full width. Header row is mute text on `#FAF7F1`, 12px, weight 500. Body cells have a line-2 divider. The last row has no divider. Numeric columns align right. A selected row uses panel 2 plus a 3px navy inset, in the same position as the selected element row on `I06` and `I07`.

The reference CSS for that selected row is still the old dark `#22221E`. The light-theme override at the bottom of those files does not replace it. Copying `#22221E` onto a cream page would paint a dark bar the light renders were not given a new color for. The proposed selected row uses only existing light tokens. It is marked in the gallery so it can be corrected before B2.

Empty: when `rows` is empty, one cell spanning the columns shows `empty`. The screens use dim for a dash inside a filled table (`I02`, `I03`, `I05`, `I09`, `I11`, `I12`). Dim fails AA (section 3), so the empty sentence uses mute, which passes. The dash inside a filled cell stays dim, and the gallery labels that failure.

| Prop | Type |
|---|---|
| `columns` | `{ key: string; header: string; align?: "left" \| "right" }[]` |
| `rows` | `{ key: string; cells: Record<string, React node>; state?: "plain" \| "selected" }[]` |
| `empty` | string |

Screens with a table: `I02`, `I03`, `I05`, `I07`, `I09`, `I11`–`I16`, `I18`, `P01`, `P03`–`P13`.

### Status pill

12px, weight 500, pill radius, padding 3px 10px.

| Tone | Internal pair | Portal pair |
|---|---|---|
| `good` | `#1F5F56` on `#E4F0EE` | `#2F7F74` on `#E4F0EE` |
| `warn` | `#8A5A0B` on `#FBF1DE` | `#A86A12` on `#FBF1DE` |
| `bad` | `#9A3A26` on `#FBEDE8` | `#B8472F` on `#FBEDE8` |
| `neutral` | mute on `#ECE5D8` | mute on `#ECE5D8` |

The portal good pair and the portal warn pair fail AA. The neutral pair fails by a small margin. Section 3 lists the closest passing values. The kit paints the design colors and the gallery prints the ratio beside each failing pill.

Screens: internal `.st` on `I02`–`I09`, `I11`, `I12`. Portal `.pill` on `P01`, `P04`, `P07`, `P09`–`P13`.

| Prop | Type |
|---|---|
| `tone` | `"good"` \| `"warn"` \| `"bad"` \| `"neutral"` |
| `children` | React node |

### Chip

Smaller than a status pill. Used for a nav count, the Premium mark, a file tag, and the carrier / terminal / trucker marks.

| Tone | Look | Screens |
|---|---|---|
| `count` | 11px on the chip background | Internal nav, `I02`–`I12`, and the tab counts |
| `premium` | 10px uppercase, white on teal | Every portal header |
| `tag` | 11.5px, mute on chip | `I02`, `I05`, and the other internal name tags |
| `carrier` | `#24405F` on `#E8EEF4` | Portal party marks, eight `P` screens |
| `terminal` | `#8A5A0B` on `#FBF1DE` | Same |
| `trucker` | `#1F5F56` on `#E4F0EE` | Same |

| Prop | Type |
|---|---|
| `tone` | `"count"` \| `"premium"` \| `"tag"` \| `"carrier"` \| `"terminal"` \| `"trucker"` |
| `children` | React node |

White on teal for Premium passes at 4.76:1. The three party tones pass.

### Tabs

One component, two drawings of the same keyboard behavior.

- `appearance="segment"` fills the selected item with navy and white text. This is the control on `I03`, `I05`, `I09`, and `I11` (Waiting, Needs manual entry, Approved today).
- `appearance="underline"` draws a navy 2px bar under the selected item. This drawing is on `P04` only. It stays because the request asks for tabs and for segmented controls, and they are the same interaction with two frames.

Arrow keys move the selected tab. Home selects the first. End selects the last. The selected tab is in the tab order. The others are not. The markup is `tablist` and `tab`.

| Prop | Type |
|---|---|
| `appearance` | `"segment"` \| `"underline"` |
| `tabs` | `{ id: string; label: string; count?: number }[]` |
| `value` | string, the selected id |
| `onChange` | `(id: string) => void` |
| `label` | string, the accessible name of the tab list |

### Field

Text input, select, and checkbox, each with a label. The label is Inter 500, 12.5px, navy 3. The control is 42px, white, 8px radius, line border. A select is a native `<select>` painted to match the closed control on `I02`, `I03`, `I05`, and `I12`, so the browser supplies the keyboard list. A checkbox is a native checkbox. The filter row on `I03` and the approve rows on `P08` are the two places a checkbox is drawn.

Error text sits under the control in bad ink, which passes on white and on cream. The `I` and `P` screens show the label and the empty placeholder. They do not draw an error sentence. The slot is here because the request asks for error text, and the color is an existing token. `aria-invalid` and `aria-describedby` point at the error.

Placeholder text uses dim. Dim fails AA. The design color stays. The label carries the name of the field, so the placeholder is a hint.

| Prop | Type |
|---|---|
| `label` | string |
| `name` | string |
| `kind` | `"text"` \| `"select"` \| `"checkbox"` |
| `value` | string, or boolean for a checkbox |
| `options` | `{ value: string; label: string }[]`, for a select |
| `error` | string, optional |
| `onChange` | the matching change handler |

### Card and panel

Card: white, 1px line, 12px radius, optional header row (the `.ch` bar). Used on `I02`, `I03`, `I05`, `I09`, `I11`–`I18`, and `P01`–`P15`.

Panel: the same frame with an 8px radius and a header that has a title and an optional side note. Used on `I04`, `I06`–`I10`.

`PanelRow` is the row inside that panel: a label, a mute detail, and an optional trailing pill. It repeats on `I04`, `I06`, `I07`, and `I10`.

`DefinitionList` is the label and value grid inside a panel. It repeats on `I04`, `I07`, and `I10`.

| Component | Props |
|---|---|
| `Card` | `title?: string`, `children` |
| `Panel` | `title: string`, `side?: string`, `children` |
| `PanelRow` | `label: string`, `detail?: string`, `trailing?: React node`, `selected?: boolean` |
| `DefinitionList` | `items: { label: string; value: React node }[]` |

### Notice

A full-width bar with an icon slot, a sentence, and an optional action. Tones use the same good, warn, bad, and neutral pairs as the status pills.

The `I` and `P` screens do not share a notice bar. The current staff app has a banner, in the old peach colors, on the settings page. The kit provides the bar so B2 can replace that banner without inventing a color. Failing portal pairs are the same ones flagged on the pills. The internal good, warn, and bad pairs all pass.

| Prop | Type |
|---|---|
| `tone` | `"good"` \| `"warn"` \| `"bad"` \| `"neutral"` |
| `children` | React node |
| `action` | React node, optional |

### Money

The amount and the currency, as strings. Headline size is Fraunces 400. Body size is Inter, for a table cell. Optional tone colors a headline with the good or bad ink (the recovered totals on `P10` and the disputed amounts on `P08`).

The component does not parse the amount and does not do arithmetic. Callers keep using the existing money formatting.

Screens: the Fraunces figure with a small USD unit is on `I02`, `I03`, `I11`, `I12`. The Fraunces dollar figure is on `P01`, `P07`, `P09`, `P10`, `I14`.

| Prop | Type |
|---|---|
| `amount` | string |
| `currency` | string, optional, drawn in mute beside a headline |
| `size` | `"body"` \| `"headline"` |
| `tone` | `"default"` \| `"good"` \| `"bad"` |

### Code

Container numbers and invoice numbers. `ui-monospace, monospace`, 12.5px, navy.

Screens: `I13`, `I15`, `I18`, and the portal tables that show a container or an invoice number (`P03`–`P12`).

| Prop | Type |
|---|---|
| `children` | string |

### Left out

| Pattern | Where it appears |
|---|---|
| Free-time and charged-day bar | `P04`, portal sign-in |
| Upload drop zone | `P12` |
| One-time-code boxes | `I01` |
| First-batch progress steps | `P02` |
| Teal filled button | `P08` |
| Public-site sections, onboarding steps, Protect, larger-customer screens, emails | Outside `I` and `P` |

## 3. Accessibility

Ratios use the WCAG 2.1 relative luminance. Normal text needs 4.5:1. Large text, Fraunces at 30px and 40px, needs 3:1. A control boundary needs 3:1. The closest passing color keeps the hue and saturation of the design color and moves lightness until the ratio clears. None of these replacements are applied. The gallery shows the design color and prints the ratio.

### Pairs that pass

| Text | Background | Ratio | Where |
|---|---|---|---|
| Navy `#0B2340` | Cream `#F4EFE6` | 13.80 | Body, headings, stat numbers |
| Navy `#0B2340` | White | 15.81 | Body on a card or the portal page |
| Navy 3 `#24405F` | White | 10.64 | Secondary ink, field labels |
| Navy 3 `#24405F` | Cream | 9.29 | Same on the internal page |
| Mute `#5B6B7F` | Cream | 4.76 | Meta, table body notes |
| Mute `#5B6B7F` | White | 5.45 | Same on a card |
| Mute `#5B6B7F` | `#FAF7F1` | 5.10 | Table header |
| White | Navy `#0B2340` | 15.81 | Primary button, wordmark on the header |
| White | Navy 2 `#16365C` | 12.24 | Active nav item |
| Header link `#8FA6BF` | Navy | 6.30 | Inactive nav, user line |
| Good ink `#1F5F56` | `#E4F0EE` | 6.36 | Internal good pill, trucker chip |
| Warn ink `#8A5A0B` | `#FBF1DE` | 5.28 | Internal warn pill, terminal chip |
| Bad ink `#9A3A26` | `#FBEDE8` | 6.11 | Internal bad pill, proposed destructive button |
| Red `#B8472F` | `#FBEDE8` | 4.62 | Portal bad pill |
| Teal `#2F7F74` | White | 4.76 | Eyebrow on a white card, Premium is the reverse and also 4.76 |
| White | Teal `#2F7F74` | 4.76 | Premium chip |
| Navy 3 `#24405F` | `#E8EEF4` | 9.10 | Carrier chip |
| `#2A4C8E` | `#E3EAF7` | 6.89 | The blue count chip drawn on `I06` |
| Bad ink `#9A3A26` | White | 6.98 | Error text |
| Bad ink `#9A3A26` | Cream | 6.10 | Error text on the internal page |
| White | Red `#B8472F` | 5.28 | Unused stronger destructive fill |

### Pairs that fail

| Text | Background | Ratio | Needs | Closest passing text | Closest passing background |
|---|---|---|---|---|---|
| Mute `#5B6B7F` | Chip `#ECE5D8` | 4.35 | 4.5 | `#59687C` (4.54) | `#EFE9DD` (4.51) |
| Dim `#93A0B0` | Cream `#F4EFE6` | 2.32 | 4.5 | `#5F6E82` (4.54) | A dark background, which would abandon the page color |
| Dim `#93A0B0` | White | 2.66 | 4.5 | `#67788D` (4.52) | Same |
| Dim `#93A0B0` | `#FAF7F1` | 2.49 | 4.5 | `#637387` (4.53) | Same |
| Teal `#2F7F74` | Green bg `#E4F0EE` | 4.08 | 4.5 | `#2C776D` (4.54) | `#F5FAF9` (4.52) |
| Amber `#A86A12` | Amber bg `#FBF1DE` | 3.96 | 4.5 | `#9B6211` (4.52) | A dark background |
| Teal `#2F7F74` | Cream `#F4EFE6` | 4.16 | 4.5 | `#2D796E` (4.50) | `#FBF9F5` (4.53) |
| Line `#DDD5C6` | White | 1.46 | 3.0 | `#A7926C` (3.01) | A mid gray, which would abandon the page |
| Line `#DDD5C6` | Cream | 1.27 | 3.0 | `#9D875E` (3.03) | Same |
| Line `#DDD5C6` | `#FAF7F1` | 1.36 | 3.0 | About the same step darker as the white pair | Same |

What each failure means:

- Neutral pills and the chip background are just short of 4.5. The internal good, warn, and bad inks already pass on those same backgrounds. The neutral text is the one to decide.
- Dim is the placeholder and the dash in an empty cell. It is far from 4.5 on every light surface. The field label and the column header carry the meaning. The dash stays dim until you pick a replacement.
- Portal good and warn pills fail. The internal inks for those same backgrounds pass. Using the internal ink on the portal pill would meet AA and would change the color the portal screens paint.
- The README eyebrow is teal. Teal on cream fails. Teal on white passes. The screen CSS uses mute for the eyebrow, and mute passes on cream. The kit follows the README and shows the failure.
- The line color is a boundary, not text. It fails 3:1 on white, cream, and the table header. Cards, inputs, and secondary buttons use it. A focus ring in navy is a separate cue, so a keyboard user can see the control when the border itself is faint.

Focus: every button, link, tab, input, select, and checkbox uses `:focus-visible`. The ring is a 2px navy outline with a 2px offset. On a navy button the ring is cream, so it stays visible on the fill. Both colors are existing tokens, and both clear 3:1 against the surfaces they sit on. Mouse clicks do not draw the ring.

## 4. Gallery

One page in the staff app, `apps/dd-web/src/app/(signed-in)/design/page.tsx`, at `/design`.

The signed-in layout already calls `requireSession` on a full load. The page calls `requireSession` again, the same way the other staff pages do, because the layout does not re-run on a client navigation. A visitor with no session is sent to `/sign-in`. The page does not render the current staff shell, so the old header and the old theme toggle are not wrapped around the kit.

The page stacks two regions. The first is `data-tidemark="internal"`. The second is `data-tidemark="portal"`. Every component is in each region, in every state: each button variant, disabled, each pill and chip tone, empty table, selected row, tab appearances, a field with an error, a field without one, headline and body money, both logo variants. Failing pairs show their ratio next to the specimen.

`dd-portal` does not grow a gallery. It only gains the dependency, with no import, so a customer page cannot reach the specimens.

## 5. Dark mode

Drop dark mode from the kit. Leave the staff app's current Light / Dark toggle where it is until B2.

The November 28 reference defines two light themes. The older `I` files still contain the charcoal and peach variables, and then a block at the end replaces them with the cream theme. That charcoal set is the theme the staff app ships today. It is not a second Tidemark theme.

A dark theme derived from the navy palette would be new design. Several light pairs already fail, and the derivation would need still more colors the README does not list. The header is already the dark surface in both light themes: navy bar, cream mark, white wordmark.

B1 does not remove the toggle and does not change `html[data-theme]`. Existing screens keep the behavior they have. B2 is the pull that retires the toggle, once the staff screens use the kit.

## 6. Fit with the current code

Both apps style screens with one global stylesheet and shared class names. There are no CSS modules and no Tailwind.

- `apps/dd-web/src/app/globals.css` sets the light and dark variables on `html[data-theme]`, then styles `header`, `.btn`, `.card`, `.title`, `.pill`, `.banner`, and the rest as global classes. The light values are the older warm gray and peach set (`--accent: #E8A87C`), which is the set the reference files override.
- `apps/dd-portal/src/app/globals.css` does the same with a smaller set of those classes. Portal primary buttons are peach. The header is a white bar with a peach square, not the navy Tidemark bar.
- Both root layouts load Inter and IBM Plex Mono through `next/font/google` and set them on `<html>` and `<body>`. `next/font/google` downloads at build time and then serves the files from the app. The kit does not replace those layout calls.
- `dd-web` transpiles the `dd-core` package. `dd-portal` transpiles `portal`. A new `ui` package is added to both `transpilePackages` lists so the apps can import it. That line does not change a rendered page.

The kit cannot use those global class names. A `.btn` rule in an imported stylesheet would restyle every current screen. Kit styles are CSS modules, plus one token stylesheet whose selectors all begin with `.tidemark`. Importing the token stylesheet without the wrapper class changes nothing. The gallery is the only file that imports them in B1.

Yes. The kit can be added with no visible change to any current screen:

- `globals.css`, both root layouts, and every existing page stay as they are.
- The new package is a dependency of both apps. Only the gallery imports it.
- The gallery is a new URL. Opening an existing staff or portal URL renders the same tree it renders today.
- The portal content-security policy already allows styles and fonts from `'self'`, which covers CSS modules and `next/font/local`.

## 7. Size

About 2,100 lines, including tests. That is over 1,500, so the implementation is two pulls after this plan is approved.

### First pull, about 1,150 lines

Tokens, the font module, the logo, button, status pill, chip, field, money, code, card, and panel. The contrast test, the test that forbids a hex color outside `tokens.ts`, and render tests for label, error, and button variants. The gallery shows this set in both themes. Both apps gain the dependency. No existing screen imports it.

| Piece | Lines |
|---|---|
| Tokens and generated properties | 180 |
| Font module and license | 40 |
| Logo, button, pill, chip, field, money, code, card, panel | 480 |
| Tests | 250 |
| Gallery for this set | 200 |

### Second pull, about 950 lines

Header, page title, stat tiles, table, tabs, definition list, panel row, and notice. Keyboard tests for tabs. The gallery gains those sections.

| Piece | Lines |
|---|---|
| Components | 520 |
| Tests, including the key handler | 180 |
| Gallery sections | 250 |

## Decisions waiting on review

1. Drop dark mode from the kit, and leave the current toggle in place until B2.
2. Keep every failing design color as specified, and show the ratio in the gallery, until you pick a replacement from section 3.
3. Eyebrows follow the README (teal, Inter 600). The screen CSS uses mute. Teal on cream fails AA. Mute on cream passes.
4. The destructive button uses the internal bad pair. The screens do not draw that button.
5. The selected table row uses panel 2 and a navy inset. The reference CSS still has the old dark `#22221E` for that state.
6. Implementation is split into the two pulls in section 7.

## Out of scope

Reskinning any screen (B2 and B3). The report (E1). Screens for features that do not exist yet. All H2c work. Applying migrations or Terraform. Merging.
