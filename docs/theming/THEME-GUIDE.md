# Theme the staff UI for your institution

One build of the staff UI serves every deployment. A deployment brands it with one JSON file,
`infra/ui-theme.json`: the product name, a logo, colours for light and dark mode, the corner
radius and the fonts. No code changes and no separate build are needed
([ADR 0030](../adr/0030-staff-ui-on-shadcn-base-ui-and-tailwind.md)).

## How it works

1. `npm run deploy` publishes `infra/ui-theme.json` as `/theme.json` next to `/config.json` on
   the stage's CloudFront (`infra/lib/constructs/admin-ui-site.ts`). Without the file the stage
   serves `{}`.
2. At startup the UI fetches `/theme.json` and validates it (`packages/admin-ui/src/theme/theme.ts`).
3. Each colour becomes a `--brand-<token>` CSS variable on `<html>` (`--brand-<token>-dark` for
   dark mode), set through the CSSOM. The stage's Content-Security-Policy allows no inline
   styles, and none are needed.
4. `packages/admin-ui/src/styles/tokens.css` reads each `--brand-*` variable before its default,
   so every token you leave out keeps the Cloud Digital Library default.

A file that fails validation is logged in the browser console and ignored, and the default look
applies. A broken theme must not lock staff out. `npm run verify` catches the mistake before it
is deployed (see [Check it](#check-it)).

## The file

```json
{
  "name": "CU Boulder Libraries",
  "shortName": "CU",
  "logo": "/brand/cu-logo.svg",
  "signInImage": "/brand/old-main.jpg",
  "signInCaption": "Old Main, University of Colorado Boulder, 1876",
  "radius": "0.375rem",
  "fonts": { "heading": "'Source Serif 4 Variable', Georgia, serif" },
  "colors": {
    "light": {
      "primary": "#000000",
      "primary-foreground": "#ffffff",
      "primary-text": "#000000",
      "ring": "#cfb87c"
    },
    "dark": {
      "primary": "#cfb87c",
      "primary-foreground": "#111111",
      "primary-text": "#e3d3a3",
      "ring": "#cfb87c"
    }
  }
}
```

Every field is optional; the file refuses unknown fields.

| Field          | Meaning                                                                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `name`         | Product name in the sidebar, on the sign-in and signed-out pages and in the document title (up to 80 characters).           |
| `shortName`    | Two to four letters for the brand mark when there is no logo. Defaults to the initials of `name`.                           |
| `logo`         | Same-origin path of a square logo image, e.g. `/brand/logo.svg`.                                                            |
| `signInImage`  | Same-origin image beside the sign-in and signed-out pages; `signInCaption` describes it (up to 200 characters).             |
| `radius`       | Base corner radius in `rem` or `px` (default `0.5rem`); panels, buttons and inputs scale from it.                           |
| `fonts`        | `sans` (interface text), `heading` (titles) and `mono` (accession numbers) as CSS font-family lists.                        |
| `colors.light` | Token colours for light mode, keyed by token name (below).                                                                  |
| `colors.dark`  | The same for dark mode. Set both: staff switch modes from the top bar, and the operating system's preference applies first. |

**Images.** Paths must start with `/` and point at files the UI serves itself. Put them in
`packages/admin-ui/public/brand/`; they deploy with the UI. Absolute URLs are refused: the CSP
loads images from the UI's own origin only.

**Fonts.** The CSP allows fonts from the UI's own origin only. The build ships Inter Variable,
Source Serif 4 Variable and JetBrains Mono Variable, and you can always name system fonts
(`Georgia, serif`). A new web font is a code change: add its `@fontsource-variable/<font>`
package to `packages/admin-ui` and import it in `src/main.tsx`, as the three shipped fonts are,
then list it in `THIRD_PARTY_LICENSES.md`.

**Colours.** Use hex (`#1f4e5f`) or `rgb()`, `hsl()`, `oklch()`, `oklab()`, `lch()` or `lab()`
with plain numbers. `var()`, `url()` and named colours are refused.

## Tokens

The defaults are in `packages/admin-ui/src/styles/tokens.css`. Most institutions change only the
primary colours and leave the warm neutrals.

| Token                                           | Where it shows                                                                       |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| `primary`, `primary-foreground`                 | Main buttons, the brand mark without a logo and selected tabs, and the text on them. |
| `primary-text`                                  | Links and primary-coloured text on cards and the page; keep it readable on both.     |
| `ring`                                          | Keyboard focus outline.                                                              |
| `background`, `foreground`                      | The page and its text.                                                               |
| `card`, `card-foreground`                       | Panels and tables.                                                                   |
| `popover`, `popover-foreground`                 | Menus, dialogs and dropdowns.                                                        |
| `secondary`, `secondary-foreground`             | Secondary buttons, hovered rows and buttons, image placeholders.                     |
| `muted`, `muted-foreground`                     | Quiet surfaces and hints, descriptions and metadata text.                            |
| `accent`, `accent-foreground`                   | The focused menu item; hovered secondary buttons.                                    |
| `destructive`, `destructive-foreground`         | Delete buttons and error text.                                                       |
| `success`, `warning`, `info`                    | Status text and icons; badges use them over a 10% tint of the same colour.           |
| `border`, `input`                               | Panel borders and form control borders.                                              |
| `sidebar`, `sidebar-foreground`                 | The sidebar and its text.                                                            |
| `sidebar-primary`, `sidebar-primary-foreground` | Reserved by shadcn/ui's sidebar; no current screen uses them.                        |
| `sidebar-accent`, `sidebar-accent-foreground`   | The current and hovered sidebar item.                                                |
| `sidebar-border`, `sidebar-ring`                | Sidebar borders and focus outline.                                                   |

The deep-zoom viewer's stage stays dark in both modes and cannot be themed.

## Preview it locally

Run the UI against a deployed stage (see [`packages/admin-ui/README.md`](../../packages/admin-ui/README.md))
and point `CDL_UI_THEME` at your file. The dev server then serves it as `/theme.json` instead
of the stage's own theme:

```sh
CDL_UI_PROXY=https://<stage>.cloudfront.net CDL_UI_THEME=infra/ui-theme.json \
  npm run dev -w @cdl/admin-ui
```

Reload the page after editing the file. Check both modes with the top bar's light/dark switch.

## Check it

Text must keep WCAG AA contrast (4.5:1) on the surfaces it sits on, in both modes. When
`infra/ui-theme.json` exists, `npm run verify` runs `packages/admin-ui/test/theme-file.test.ts`,
which:

- validates the file as the UI does, so a typo fails here instead of silently falling back on
  the stage;
- checks that `logo` and `signInImage` exist in `packages/admin-ui/public/`;
- lays your colours over the defaults and checks the contrast of each text token on its surface
  (`primary-foreground` on `primary`, `primary-text` and `muted-foreground` on `card` and
  `background`, the status colours on `card`, and so on). Hex colours only; pairs with another
  colour form are skipped.

The end-to-end tests (`npm run test:e2e`) run axe with colour contrast on the deployed stage,
which also covers badges on their tints and non-hex colours.

## Not covered yet

- Cognito's managed sign-in page keeps its own branding; reusing the theme's logo and primary
  colour there is follow-up work.
- The favicon is `packages/admin-ui/public/favicon.svg`; replace the file to change it.
