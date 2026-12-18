# @cdl/public-ui

The public site: a single-page app in the staff UI's "Reading Room" design, on the anonymous
Public API. React 19 + Vite, Tailwind CSS v4, shadcn/ui on Base UI primitives, react-router,
TanStack Query and `openapi-fetch`.

```sh
npm install                          # in the repository: once, at the root
PUBLIC_UI_API=https://<STAFF_UI_DOMAIN>/api/v1 \
PUBLIC_UI_SITE=examples/demo.site.json \
  npm run dev                        # http://localhost:5174 against Cdl-demo, over CORS
npm test                             # component tests with axe, on recorded answers
npm run lint && npm run typecheck && npm run format:check
npm run build                        # dist/: static files for any host
npm run pull-out                     # the standalone test (below)
```

In the repository, run these from `packages/public-ui` or with `-w @cdl/public-ui` from the root;
root `npm run verify` runs the tests, lint, types and the pull-out test.

## Standalone

The site can be pulled out of this repository and keep working. It meets the backend only at
URLs, and it depends on npm packages only:

- **No repository imports.** ESLint (`eslint.config.mjs`, `eslint.boundary.mjs`) refuses
  `@cdl/*` (`no-restricted-imports`), relative paths that leave the package, absolute paths, and
  npm packages this `package.json` does not declare (a hoisted copy from another workspace would
  vanish once the package stands alone). The root `npm run lint` applies the same config: ESLint
  looks it up from each file's directory.
- **Own copies of everything shared.** The design tokens, fonts, base styles, the `theme.json`
  loader and the shadcn/ui components were copied from `packages/admin-ui` when this package was
  created (same repository, MIT) and evolve on their own. Its own `tsconfig.json`, Prettier and
  ESLint settings mirror the repository's.
- **A vendored API document.** `src/api/public-api.openapi.json` is the Public API's OpenAPI
  document; `src/api/schema.d.ts` is generated from it (`test/generated.test.ts` fails while they
  disagree). Refresh both with `npm run api:update -- <URL or file>`, inside the repository
  `npm run api:update -- ../../openapi/public.json`. The site never imports API code.
- **The pull-out test.** `npm run pull-out` copies the package (without `node_modules`) to a
  temporary folder, installs it from the npm registry with no lockfile and runs lint, typecheck,
  format check, tests and build there. `--keep` leaves the copy.
- **TypeScript 5.9 here, 6 at the root**: `openapi-typescript` still wants TypeScript 5 as a peer,
  so the package declares it and npm nests it under `packages/public-ui/node_modules`.

## Deployment files

One build serves any deployment. The host serves three JSON files next to `index.html`; the
dev server takes them from the environment (`vite.config.ts`).

| File          | Required | Holds                                                                                                                          | Dev server                           |
| ------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| `config.json` | yes      | `apiBaseUrl` (the Public API, e.g. `https://host/api/v1`); optional `iiifImageBaseUrl` (default `/iiif/3` on the API's origin) | `PUBLIC_UI_API=<apiBaseUrl>`         |
| `site.json`   | no       | Content: tagline, description, hero, search suggestions, featured collections, about, contact, the 404 image, footer links     | `PUBLIC_UI_SITE=<path to site.json>` |
| `theme.json`  | no       | Branding in the staff UI's format: name, short name, logo, radius, fonts, light/dark colours                                   | `PUBLIC_UI_THEME=<path>`             |

- `src/config/config.ts` loads `config.json`; without it the site shows "The library could not
  start" with the reason.
- `src/config/site.ts` defines and validates `site.json` (the comment at the top is an example;
  `examples/demo.site.json` is Cdl-demo's, `examples/share.site.json` Cdl-share's: the same
  page with the share stage's work and image ids). Links are site paths, `https:` or `mailto:` only.
  Without a file, or with an invalid one (logged and ignored), the defaults apply.
- `src/theme/theme.ts` loads `theme.json` into `--brand-*` CSS variables on `<html>` (CSSOM, so
  the CSP needs no inline styles); see the staff UI's `docs/theming/THEME-GUIDE.md`. The same
  file brands both UIs.

## Hosting

`npm run build` writes `dist/`: `index.html`, hashed `assets/`, `robots.txt` (indexing allowed),
`favicon.svg` and `third-party-licenses.txt`. A host serves it with the three deployment files
and:

- **SPA routing:** every path without a file extension gets `index.html` (the site shows its own
  "not found" for unknown routes, marked `noindex`); a missing file may get `index.html` with a 404.
- **Caching:** `assets/*` for a year, `immutable`, and kept across deploys (an open page may
  still load its lazy chunks); everything else `no-cache`.
- **CSP:** `default-src 'self'; script-src 'self'; style-src 'self'` plus the SHA-256 hashes of
  the `<style>` elements OpenSeadragon and sonner inject; `img-src 'self' data: blob: <API
origin>`; `connect-src 'self' <API origin>`; `font-src 'self'` (the build keeps fonts as files,
  `vite.config.ts`); `worker-src 'self' blob:`; `object-src 'none'; base-uri 'self';
form-action 'self'; frame-ancestors 'none'`.
- **Link-preview card:** unfurlers do not run JavaScript, so every shared link gets one card. The
  build writes it into `index.html` (`<title>`, description, `og:*`) when it is given the
  deployment's files: `PUBLIC_UI_THEME` (name), `PUBLIC_UI_SITE` (hero title or tagline,
  description) and `PUBLIC_UI_PREVIEW_IMAGE` (an `https:` image URL), as in
  `scripts/preview-card.ts`.

In this repository the PublicSite stack does all of this (`infra/lib/stacks/public-site-stack.ts`,
ADR 0031), and `tests/public-site` (Playwright, `npm run test:public-site` at the root) checks the
site in Chrome with those headers: locally against Cdl-demo's API (`PUBLIC_SITE_API`, else the
root `cdl.local.json`, else the Cdl-demo-Edge stack's outputs), or a deployed site with
`PUBLIC_SITE_URL`.

## Building screens

Slices P1 (search), P2 (work page) and P3 (home, collections, about) each replace their own
placeholder page in `src/pages/` and add components beside it; `src/app/App.tsx` already routes
to them. Promote a piece to `src/components/` when a second page needs it.

**Routes** (`src/app/App.tsx`): `/` `HomePage`, `/search` `SearchPage`, `/works/:id` `WorkPage`,
`/collections` `CollectionsPage`, `/collections/:slug` `CollectionPage`, `/about` `AboutPage`,
anything else `NotFound`. A route's `handle` (`RouteHandle`) turns off the header's search box
(`headerSearch: false`, the home page) or the footer (`footer: false`, the search page).

**Shell** (`src/app/Shell.tsx`): the skip link, the header (brand and tagline, main navigation
with `aria-current`, the search box with its `/` shortcut, the light/dark toggle, the phone
menu sheet), `<main id="main">` (focused after each navigation to another page), the footer from
`site.json`, the toaster and scroll restoration. `useSearchNavigation()(q)` goes to
`/search?q=…`; on the search page the header's box refines the current search instead
(`useSearchRefinement()`, keeping filters, sort and view) and searches as the visitor types.

**Search** (`src/pages/search/`, slice P1): `SearchScreen` is the search and browse screen
(Filters panel from lg up and a bottom sheet below it, removable chips, sort, grid or list, "Show
more" in pages of 24); `scope={{ collection: id }}` fixes a collection, hides its facet and makes
the count an `<h2>` under the page's own `<h1>`. All of its state is in the URL
(`/search?q&f.collection&f.subject&f.name&f.genre&f.language&f.year&sort&view`, `state.ts`, which
drops values the API would refuse). Several values of one facet narrow together (the API's AND);
the decade takes one. The date and "recently added" sorts appear only when the hits carry the
optional additions (B1); an API that refuses one (400) falls back to the default sort.

**Data** (`src/api/`):

- `useSearch(params)` (`q`, `filters` as `f.*`, `sort`, `limit`, `facetLimit`, `cursor`),
  `fetchSearch(api, params)` for infinite queries, `searchQuery(params)` for the raw parameters;
  `useWork(id)` (the MODS record), `useManifest(id)` (IIIF Presentation 3.0),
  `useCollections()` (all of them; resolve slugs from it), `useCollection(id)`.
- `useApi()` is the typed client; `unwrap()` turns an answer into data or an `ApiError`
  (`status`, `problem`, `retryAfter`); `isWaking(error)` (503) and `isNotFound(error)` (404).
- `useIiif()` builds IIIF URLs from `config.json`: `image(fileSetId, size)`, `info(fileSetId)`,
  `manifest(workId)`, `collection(collectionId)`.
- **Optional API additions (B1).** Hit `creators`, `genres` and `snippet`, collection
  `thumbnailFileSetIds` and the `date`, `-date` and `recent` sorts are in the vendored document,
  but a deployed API may predate them: `client.ts` types those fields as optional, so screens
  show them only when present (`WorkCard` shows the first genre, else the first collection).
  Collection slugs are still resolved from the list, which works with either API.
- The query client retries a 503 (the database resuming from auto-pause, about 15 s) after its
  `Retry-After` for about three minutes, network failures three times, and other API errors
  never. CORS hides `Retry-After` from the browser, so 15 s is the fallback.

**Components** (`src/components/`):

| Component                                  | Use                                                                                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `QueryState`                               | One query's states in a page region: `children(data)`; "waking up" for 503s; `notFound` for a 404 when given; `ProblemAlert` with Try again; `loading` (a skeleton by default). |
| `WakingUp`                                 | "The library is waking up" with the countdown to the next attempt and "Try now" (`QueryState` renders it).                                                                      |
| `ProblemAlert`, `describeError`            | A failed request in a visitor's words, with an optional "Try again".                                                                                                            |
| `NotFound`                                 | "We're not in Kansas anymore": title, `noindex`, a search box and ways back, the `site.json` image. Render it for an API 404 too.                                               |
| `Container`, `PageTitle`, `SectionHeading` | The 1240 px page column; the page's one serif `<h1>` with a description; a serif `<h2>` with an optional "see all" link.                                                        |
| `SearchBox`                                | A `search` landmark (`landmark` names it) with a labelled input; `size` `sm`/`default`/`lg`, `button`, `shortcut`, `value` follows the URL, `onType` searches as you type.      |
| `WorkCard`, `WorkGridSkeleton`             | A hit as a grid card (image, serif title, years · collection), linking to the work; its loading grid. `workTitle()`, `workFacts()`.                                             |
| `IiifImage`                                | A file set's IIIF image scaled to `size` and cropped by `className`, or a placeholder.                                                                                          |
| `EmptyState`                               | Nothing to show: icon, title, description, action.                                                                                                                              |
| `ButtonLink`, `TextLink`, `SiteAnchor`     | In-site links styled as a button or as an underlined text link; a `site.json` link (router for paths, plain anchor for `https:`/`mailto:`).                                     |
| `BrandMark`                                | The `theme.json` logo or short name.                                                                                                                                            |

Primitives (`src/components/ui/`, shadcn/ui `base-nova` copied from the staff UI, see its
README): `button`, `badge`, `alert`, `card`, `tabs`, `dialog`, `sheet`, `dropdown-menu`,
`tooltip`, `checkbox`, `collapsible`, `select`, `input`, `input-group`, `textarea`, `label`,
`separator`, `skeleton`, `breadcrumb`, `empty`, `sonner`.

**Helpers** (`src/lib/`): `readableEdtf('1938~')` → "about 1938", `yearsLabel(start, end)`,
`decadeLabel('1890-1899')` → "1890s"; `languageName('fre')` → "French";
`useDocumentTitle('Search')` → "Search · <name>"; `useNoIndex()`; `cn()`.

**Work page** (`src/pages/WorkPage.tsx`, its pieces in `src/pages/work/`): `/works/:id?page=n`
from the work record (MODS) and its IIIF manifest. `WorkPage` fetches both and loads
`WorkDetail` (everything below) lazily meanwhile, so the first page of the site does not carry it.

- `Reader`: the dark viewer frame with page turns, the Page/Spread switch for `paged` works (the
  cover alone, then facing pages; spreads on `lg` screens, one page on phones), zoom, fit,
  rotate, full screen (the Fullscreen API, else the frame fills the window), the zoom level and
  the page strip. The stage is one tab stop: `+`/`-` zoom, arrows pan, `0` fits, `R` rotates,
  Page Up/Down, Home and End turn pages, and so do ←/→ while not zoomed in. `DeepZoom` is
  OpenSeadragon, loaded lazily, with no chrome or keyboard of its own; tests get
  `test/openseadragon-mock.ts` instead (`test/setup.ts`).
- `manifest.ts`: canvases as pages, spreads, `?page=`, the labelled record (manifest `metadata`,
  without Rights and Collection) with names, genres, subjects, places and languages linked to
  `/search?f.<facet>=<value>` from the matching MODS values, the byline and the rights.
- `WorkActions`: Download (IIIF sizes of the page on the stage, the manifest), Share (a popover
  with the link, optionally to the page; the system share sheet on touch screens), Cite and IIIF
  (copy the manifest URL, open it in Mirador, Theseus or Clover). `citations.ts` builds APA,
  MLA, Chicago, BibTeX and RIS from MODS (`test/citations.test.ts` holds the goldens).
- `WorkCards`: the Rights, Contents, Part of and IIIF cards. "More from" searches the first
  collection (`f.collection`).
- `src/components/ui/popover.tsx` is shadcn/ui `base-nova` `popover` from the registry.

**Rules**

- Colours come from tokens only (`bg-background`, `bg-card`, `text-muted-foreground`,
  `text-primary-text`, `bg-viewer` for the always-dark deep-zoom stage, ...): no hex values or
  Tailwind palette colours in screens. `font-heading` (Source Serif 4) for titles, Inter for
  text, `font-mono` for accession numbers.
- No `<style>` elements or `style` attributes in markup (the site's CSP blocks both); React
  `style={{ … }}` props are fine. Base UI runs with `CSPProvider disableStyleElements`.
- One `<h1>` per page; visible labels are the accessible names. `test/routes.test.tsx` runs axe
  on every route; add a row for each new route and state. Tests use `renderSite(path, { api,
site, theme })` (`test/render.tsx`) on `FakePublicApi` (`test/fake-api.ts`), which answers
  from `test/fixtures/` recorded from Cdl-demo (`npm run fixtures:record -- <apiBaseUrl>`);
  `api.on('/works/:id', () => notFound())` overrides one route.
- **Bundle budget.** `test/bundle.test.ts` fails when the JavaScript or CSS a browser loads
  before the first page grows past 240 KB or 22 KB gzipped (P0 with placeholder pages: 184 KB
  and 17 KB). Load large page-only code lazily (the work page's OpenSeadragon, declared here
  for P2); a new large dependency is a decision: raise the budget in the same change and say
  why. The build also emits `third-party-licenses.txt`, and the test checks every bundled
  package ships a license text.
