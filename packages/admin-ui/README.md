# @cdl/admin-ui

The staff UI: React 19 + Vite, shadcn/ui on Base UI primitives with Tailwind CSS v4 (ADR 0030),
TanStack Query and `openapi-fetch` over the Admin API, PKCE sign-in through Cognito managed
login (ADR 0024).

```sh
npm run dev -w @cdl/admin-ui        # http://localhost:5173; CDL_UI_PROXY=<dev stage URL> for data
                                    # CDL_UI_THEME=<theme.json> previews a deployment's branding
npx vitest run --project admin-ui   # component tests with axe
npm run build -w @cdl/admin-ui
```

## UI kit

Write new screens with these pieces only; they carry the "Reading Room" look, the states every
screen needs and accessible names the tests rely on. Import app components from
`src/components/*.js` and primitives from `@/components/ui/*`.

**Shell** (`src/app/AppShell.tsx`, `src/app/context.tsx`): every route under `/` renders in it.

- `useBreadcrumbs([{ text: 'Works', href: '/works' }, { text: title, href: `/works/${id}` }])`
  sets the top bar's trail (the last one is the current page).
- `useNotify()({ type: 'success' | 'info' | 'warning' | 'error', content })` shows a toast; success
  and info close after 6 s, warnings and errors stay. Use toasts for results of an action, not
  for page state (use `ProblemAlert` there).
- `useCan('editor')` hides actions a role cannot use; `useBrand()` is the deployment's name and logo.
- The page renders inside `<main>`; give it one `<h1>` (via `PageHeader`).

**Components** (`src/components/`):

| Component                                                         | Use                                                                                                                                                                                       |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PageHeader`                                                      | Page title (serif `<h1>`), `eyebrow`, `description`, `meta` facts (dot-separated), `actions`; `children` go below (tabs). `SectionTitle` is the `<h2>` of a panel.                        |
| `StatusBadge`                                                     | `tone` `success` `error` `warning` `info` `busy` `neutral` `brand`; `appearance="status"` (icon + text, table cells) or `"pill"`. `job-labels.tsx` and `labels.tsx` map API states to it. |
| `ProblemAlert`                                                    | A failed request: `describeError` text, Retry (Reload for 412) when `onRetry` is given; 503 shows as a warning.                                                                           |
| `ConfirmDialog`                                                   | An `alertdialog` before irreversible or starting actions: `title`, body, `confirmLabel`, `tone="danger"`, `busy`. `ConfirmDelete` is the delete preset.                                   |
| `EmptyState`                                                      | Nothing to show: `icon`, `title`, `description`, `action`.                                                                                                                                |
| `DataTable`                                                       | Records in a card: `columns` (`id`, `header`, `cell`, `className`), `items`, `getRowId`, `loading`, `error` + `onRetry`, `empty`, `toolbar`, `footer` (e.g. an add form), `pagination`.   |
| `CursorPager`, `useCursorPages`                                   | Previous/Next over keyset cursors: `pagination={{ pages, nextCursor: data?.nextCursor }}`; call `pages.reset()` when filters change.                                                      |
| `FormField`                                                       | Label, control, hint and error, wired by ids: `{(control) => <Input {...control} />}`; `required`, `optional`, `description`, `error`.                                                    |
| `Input`, `Textarea`, `Select`, `Combobox`, `MultiCombobox` (form) | Controls for `FormField`. `Select` for short fixed lists; `Combobox` (single) and `MultiCombobox` (chips) filter long ones; pass `onInputValueChange` for server-side search-to-add.      |
| `SectionCard`                                                     | A titled panel of a page (serif `<h2>`, `count`, `description`, `actions`); `flush` for tables that run to the edges (pass `DataTable` `className="rounded-none border-0 shadow-none"`).  |
| `RadioCards`                                                      | One of two to four options as selectable cards, under its own visible `label` (the radio group's name); options have `label`, `description`, `icon`.                                      |
| `SegmentedControl`                                                | Mutually exclusive filters as pressed toggle buttons in a group named by `label`; `segments` carry a `label` and an optional `count`.                                                     |
| `KeyValues`                                                       | Facts as a `<dl>` grid (two columns on phones, four on wider screens); `big` for count figures.                                                                                           |
| `FileDrop`                                                        | A drop zone for one file: the `buttonLabel` labels the hidden file input, `accept` refuses other files with an alert, the chosen file shows with a remove button.                         |
| `FormSection`                                                     | A form panel that opens and closes: serif `<h2>` toggle, item `count`, `problems` badge ("2 to fix"), `actions`; controlled `open`/`onOpenChange`; needs an `id`.                         |
| `SectionIndex`                                                    | "On this page" links to `FormSection`s with counts, error badges and the section in view; `onSelect(id)` opens a section before scrolling to it.                                          |
| `SaveBar`                                                         | Sticky bar at the end of an edit `<form>`: live `status` line (`dirty` dot, `tone="error"`) and the buttons; sits above the phone tab bar.                                                |
| `ButtonLink`, `TextLink`                                          | In-app links styled as a button or as text (role `link`).                                                                                                                                 |
| `DropZone`, `droppedFiles`, `folderFiles`                         | Like `FileDrop`, for many files and folders (a dropped folder gives paths below it, like the folder picker); its pickers go in `children`. `PickedFile` is `{ path, file }`.              |
| `Thumbnail`                                                       | A file set's IIIF image cropped to its box, or a placeholder.                                                                                                                             |
| `BrandMark`                                                       | The deployment's logo or short name.                                                                                                                                                      |

Screen-local pieces another screen may promote to `src/components/` when it needs them:
`src/pages/collection/parts.tsx` has `SaveBar` with `unsavedText` (the sticky "1 unsaved change:
Published" bar, above the phone tab bar), `PublishedLabel` and `FeaturedLabel`.

**Primitives** (`src/components/ui/`, shadcn/ui `base-nova`, see its README): `button` (variants
`default` `outline` `secondary` `ghost` `destructive` `destructive-outline` `link`; sizes `xs` `sm`
`default` `lg` and `icon*`), `badge`, `alert`, `card`, `table`, `tabs`, `dialog`, `alert-dialog`,
`sheet`, `dropdown-menu`, `tooltip`, `checkbox`, `radio-group`, `switch`, `progress`,
`collapsible`, `skeleton`, `separator`, `field`, `label`, `input-group`, `breadcrumb`, `sidebar`,
`empty`, `sonner`. Add more with `npx shadcn@latest add <name>` (Base UI flavor only).

**Styling rules**

- Colours come from tokens only: `bg-background`, `bg-card`, `bg-secondary`, `text-foreground`,
  `text-muted-foreground`, `text-primary-text` (primary-coloured text that keeps contrast in
  both modes), `bg-primary`, `text-success`, `text-warning`, `text-info`, `text-destructive`,
  `border` / `border-input`; `bg-viewer` / `text-viewer-foreground` for the always-dark deep-zoom
  stage. No hex values or Tailwind palette colours in screens.
- Type: `font-heading` (Source Serif 4) for titles, Inter for UI text, `font-mono` for accession
  numbers. Controls are 36 px (`h-9`); panels are `rounded-xl border bg-card shadow-xs`.
- No inline `<style>` elements, no `style` attributes in markup (the CSP blocks both); React
  `style={{ ... }}` props are fine (they go through the CSSOM).
- Tailwind's preflight is on; `src/styles/base.css` adds the brand fonts, surface colours and
  token-coloured borders and placeholders on top of it.
- Tests query by role, label and text and run `axeViolations` (see `test/render.tsx`); keep
  visible labels as the accessible names. `test/every-page.test.tsx` runs axe on every route and
  work tab as an editor and a viewer; add a row there for a new route.

**Bundle budget.** `test/bundle-budget.test.ts` fails `verify` when the gzipped JavaScript or
CSS grows past its budget (470 KB and 26 KB; 447 KB and 24 KB when Cloudscape was removed). A
new large dependency is a decision: raise the budget in the same change and say why.

## Theming

`src/styles/tokens.css` defines the light and dark tokens. A deployment can rebrand without a
build by adding `infra/ui-theme.json`, deployed as `/theme.json` (format and validation in
`src/theme/theme.ts`): `name`, `shortName`, `logo`, `signInImage`, `signInCaption`, `radius`,
`fonts` (`sans`, `heading`, `mono`) and `colors.light` / `colors.dark` keyed by token name
(`primary`, `primary-foreground`, `primary-text`, ...). Logos and images must be same-origin
paths (put them in `public/brand/`). [Theme the staff UI for your
institution](../../docs/theming/THEME-GUIDE.md) is the guide; `test/theme-file.test.ts` checks
the file and its contrast.
