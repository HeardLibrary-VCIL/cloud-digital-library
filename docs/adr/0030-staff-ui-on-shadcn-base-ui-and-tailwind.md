# 0030. Build the staff UI with shadcn/ui on Base UI and Tailwind CSS, moving off Cloudscape slice by slice

- **Status:** Accepted (supersedes the Cloudscape part of [0024](0024-staff-ui-hosting-and-sign-in.md))
- **Date:** 2026-10-09
- **Deciders:** project lead (design board round 1, direction A "Reading Room"); core team (slices U0, U1)
- **Slice:** U0, U1; completed in U8

## Context

ADR 0024 built the staff UI on Cloudscape, AWS's design system. It reads as an AWS console,
is most of the bundle (about 870 KB of 1,878 KB JS, nearly all of 1,230 KB CSS) and cannot be
re-branded per institution. The design scout (`cdl-ui-design`) compared three Tailwind stacks
with mockups of every screen; the project lead chose direction A: shadcn/ui on Base UI primitives,
Tailwind CSS v4, a warm "Reading Room" look (Source Serif 4 headings, Inter, a petrol primary),
plus a home dashboard, works facets, a field-level history diff and drag-and-drop reorder.

The stage's CSP allows no inline styles but hashed ones. The scout measured that shadcn's Radix
flavor injects a scroll-lock `<style>` whose content varies per open dialog or menu, so it
cannot be hashed; the Base UI flavor injects only static styles.

## Decision

We will build the staff UI with **shadcn/ui (style `base-nova`, Base UI primitives), Tailwind
CSS v4 (`@tailwindcss/vite`) and lucide icons**, copying the components into
`packages/admin-ui/src/components/ui` as owned code, and move the screens off Cloudscape in
independent slices (U2 to U7) before removing it (U8). The data layer, PKCE session, MODS form
model, OpenSeadragon and the role- and label-based tests stay.

- **Coexistence.** Until U8, Cloudscape's global styles sat in the lowest cascade layer and
  Tailwind's preflight was off; `styles/base.css` applied a preflight subset only to elements
  outside Cloudscape components (`:not([class*='awsui_'], [class*='awsui_'] *)`). Cloudscape
  screens rendered inside the new shell, and the light/dark switch also set Cloudscape's mode.
- **Completion (U8).** `@cloudscape-design/*` is gone from the app and the lockfile, Tailwind's
  preflight is on and `styles/base.css` only adds the brand's fonts, surfaces and token colours
  on top of it. A component test runs axe on every route and work tab as an editor and as a
  viewer.
- **Bundle budget.** `packages/admin-ui/test/bundle-budget.test.ts` builds the UI and fails
  `verify` when its JavaScript or CSS passes 470 KB or 26 KB gzipped (447 KB and 24 KB when
  Cloudscape went; it was 531 KB and 245 KB with Cloudscape). A new large dependency raises the
  budget in the same change, with the reason.
- **CSP.** Base UI's one inline style is turned off (`<CSPProvider disableStyleElements>`) and
  its rule ships in our stylesheet. Toasts use sonner, whose injected `<style>` (empty, then
  filled) is allowed by two SHA-256 hashes; an infra test recomputes them, like OpenSeadragon's.
  Fonts are self-hosted (`@fontsource-variable`), as `font-src` is `'self'`.
- **Theming.** Brand tokens are CSS variables (`styles/tokens.css`, light and dark). A deployment
  may serve `/theme.json` (from an optional `infra/ui-theme.json`) with its name, logo, colours,
  radius and fonts; the UI validates it at startup and sets `--brand-*` variables through the
  CSSOM, so one build serves every institution and no stylesheet is generated at run time.
  [docs/theming/THEME-GUIDE.md](../theming/THEME-GUIDE.md) is the guide for deployers; `verify`
  validates the file and the contrast of its colours.
- **Shared pieces.** The shell (sidebar, breadcrumbs, toasts, dark mode) and the components
  every slice reuses (PageHeader, StatusBadge, ProblemAlert, ConfirmDialog, EmptyState,
  DataTable with cursor pages, FormField, Select, Combobox, MultiCombobox, Thumbnail) are listed
  in `packages/admin-ui/README.md`.
- **Home.** `/` is a dashboard instead of a redirect to Works, fed by one new Admin API route,
  `GET /dashboard` (counts, what needs attention, recent works and collections, in one SQL
  statement).

## Alternatives considered

- **shadcn/ui on Radix** — the scroll-lock style breaks the strict CSP (measured: five
  violations); allowing it would need `'unsafe-inline'` for styles.
- **Headless UI with a Catalyst-style shell** (direction B) — about ten widgets; the combobox
  with chips, data table and sidebar would be hand-built.
- **daisyUI themes** (direction C) — strongest theming but ships no behaviour or ARIA.
- **Replace Cloudscape in one change** — one large, risky diff; slices let six screens move in
  parallel and ship independently.

## Consequences

- About 30 shadcn files are ours to maintain; the registry version is recorded in
  `src/components/ui/README.md`, and `npx shadcn@latest add` keeps working (`components.json`).
- Until U8 the bundle carried both libraries. Without Cloudscape it is 1,514 KB of JavaScript
  and 142 KB of CSS (447 KB and 24 KB gzipped), down from 1,878 KB and 1,230 KB; OpenSeadragon
  (about a fifth of the JavaScript) is the next candidate, loaded only with the viewer.
- A sonner upgrade that changes its CSS fails `verify` until the hashes are updated.
- Cognito managed login keeps its own page; branding it with the theme's logo and colours is
  follow-up work.
