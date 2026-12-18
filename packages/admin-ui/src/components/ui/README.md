# `src/components/ui`: shadcn/ui components (Base UI flavor)

These files come from the [shadcn/ui](https://github.com/shadcn-ui/ui) registry, style `base-nova`
on [Base UI](https://base-ui.com) primitives, as `shadcn` CLI 4.21.4 generated them on
2026-10-09 (registry at commit `2d3f1cd436b18ea12f24130de4df781355925b08`). They are MIT-licensed
([LICENSE.md](LICENSE.md), Copyright (c) 2023 shadcn) and owned by this repository from here on.

Changes from the registry versions:

- Imports `cn` from `@/lib/utils` (clsx + tailwind-merge) instead of the `cn` package.
- Reformatted with the repository's Prettier settings; fixed for its lint rules
  (`field.tsx`, `sidebar.tsx`); `hooks/use-mobile.ts` uses `useSyncExternalStore`.
- "Reading Room" density and tones: 36 px controls on the card colour (`button`, `input`,
  `textarea`, `select`, `combobox`, `input-group`); `button` adds `destructive-outline` and a solid
  `destructive`; `badge` adds `success`, `warning`, `info`, `busy` and `neutral`; `alert` adds
  tinted `destructive`, `success`, `warning` and `info`; `card` uses a border and a hairline
  shadow; `table` uses small uppercase headings and wider cell padding.
- `sonner.tsx` reads the app's light/dark mode (`@/theme/color-mode`) instead of next-themes.
- `sidebar.tsx` names its phone sheet "Navigation"; `combobox.tsx` gives chip remove buttons a
  `removeLabel` and the input's list button the name "Show options" and its clear button "Clear"; `dialog` and `alert-dialog` overlays use a darker tint with a 1 px blur.

Add components with `npx shadcn@latest add <name>` from `packages/admin-ui` (it reads
`components.json`), then run Prettier and `npm run lint`. Never use the Radix flavor: its scroll
lock injects a `<style>` per open dialog or menu that the stage's CSP blocks.
