# `src/components/ui`: shadcn/ui components (Base UI flavor)

Copied on 2026-10-10 from the staff UI (`packages/admin-ui/src/components/ui`), which took them
from the [shadcn/ui](https://github.com/shadcn-ui/ui) registry, style `base-nova` on
[Base UI](https://base-ui.com) primitives (`shadcn` CLI 4.21.4, registry commit
`2d3f1cd436b18ea12f24130de4df781355925b08`). They are MIT-licensed ([LICENSE.md](LICENSE.md),
Copyright (c) 2023 shadcn) and belong to this package from here on; changes in the staff UI do
not flow here, and the other way round.

The staff UI's changes from the registry versions came along:

- Imports `cn` from `@/lib/utils` (clsx + tailwind-merge) instead of the `cn` package.
- "Reading Room" density and tones: 36 px controls on the card colour (`button`, `input`,
  `textarea`, `select`, `input-group`); `button` adds `destructive-outline` and a solid
  `destructive`; `badge` adds `success`, `warning`, `info`, `busy` and `neutral`; `alert` adds
  tinted `destructive`, `success`, `warning` and `info`; `card` uses a border and a hairline
  shadow.
- `sonner.tsx` reads the site's light/dark mode (`@/theme/color-mode`) instead of next-themes.
- `dialog` overlays use a darker tint with a 1 px blur.

Add more with `npx shadcn@latest add <name>` from `packages/public-ui` (it reads
`components.json`), or copy the file from the staff UI, then run Prettier and `npm run lint`. Never use the Radix flavor: its scroll lock injects a `<style>` per open
dialog or menu, which the site's CSP blocks.
