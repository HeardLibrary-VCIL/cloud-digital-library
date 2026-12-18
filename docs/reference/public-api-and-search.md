# Public API and search

## Public API

`packages/public-api` is a Hono app on its own Lambda behind an anonymous HTTP API, served
through CloudFront at the Edge stack output `PublicApiBaseUrl`
(`https://<distribution>.cloudfront.net/api/v1`): `GET /search` (keywords in web search
syntax, `f.subject`/`f.place`/`f.name`/`f.genre`/`f.language`/`f.collection`/`f.type`/`f.year`
filters, facet counts, `sort=relevance|title|date|-date|recent`, cursors; whole words),
`GET /search/facets/{facet}` (every subject, place, name or genre of a search, by count or A to
Z, filtered by word beginnings: the site's "more" dialog; [ADR 0054](../adr/0054-facets-v2.md)),
`GET /suggest?q=`
(up to 8 headings of public works for what is being typed: collections, subjects, places, names,
genres and titles, refreshed after changes and checked against the public works when read;
[ADR 0053](../adr/0053-whole-words-and-suggestions.md)), `GET /works/{id}`,
`GET /collections` (`?featured=true`), `GET /collections/{id}` (id or slug) and `GET /health`
(no database call). Only works that are published
with `visibility: public` (`PATCH /api/admin/v1/works/{id}` with `published: true`) and
published, public collections are ever visible; responses are cached at the edge for 60 s and
open to any origin (CORS). Search is PostgreSQL full-text search on `work_documents` behind
the `SearchPort` interface ([ADR 0004](../adr/0004-postgres-full-text-search.md),
[ADR 0021](../adr/0021-public-api-search-and-reads.md)).

IIIF Presentation 3 ([ADR 0022](../adr/0022-iiif-presentation-3.md)):
`GET /iiif/manifests/{workId}` (one canvas per completed access image in rank order, painted
by the IIIF image service, with thumbnails, `behavior`, `rights` and the MODS record as
`metadata`; a video or audio file's canvas has its `duration` and is painted with its HLS
stream from `/media/*`, with the poster as placeholder and its WebVTT caption tracks,
[ADR 0035](../adr/0035-av-canvases-and-players.md)) and `GET /iiif/collections/{id}`, under
the Edge stack output `IiifPresentationBaseUrl`
(`https://<distribution>.cloudfront.net/api/v1/iiif`), cached 5 minutes. Every id is absolute
on the host the request came through: CloudFront forwards its own host as `X-Forwarded-Host`.
Works with nothing to show (no finished image, page or stream) have no manifest (404).

```sh
npm run emit-openapi -w @cdl/public-api   # after changing routes or schemas: rewrites openapi/public.json
npm run bench:search -w @cdl/db           # local search benchmark on 10k synthetic works (PGlite)
```

## Content embeddings and image search

On `file-set-added`
events, `cdl-<stage>-content-embedder` renders each new access image through the IIIF Function
URL (`!1024,1024` JPEG), embeds it with Amazon Nova Multimodal Embeddings (3,072-d) and stores
the vector in `content_embeddings` (pgvector, `halfvec`); metadata is searched as text, never
embedded ([ADR 0040](../adr/0040-content-embeddings.md)). Images ingested before the embedder
was deployed need one backfill, and so does a change of model (to 3,072-d on 2026-10-28; the
backfill embeds every image without a row for the embedder's model):

```sh
npm run embed:backfill -- --stage <stage> --dry-run   # how many images have no current vector
npm run embed:backfill -- --stage <stage>             # embed them (asynchronous; logs in /cdl-<stage>/lambda/content-embedder)
```

Public search (`GET /api/v1/search?q=…`) then matches images too: for a search of plain words
the Public API embeds the query with Nova MME (cached, rate-limited, 1.5 s at most, else keyword
results with `contentSearch: "unavailable"`) and finds the nearest public images under the same
filters ([ADR 0041](../adr/0041-search-with-image-results.md)). The keyword matches (records
and what is said) come first and are the `total` and the facets; works found only by their
picture or by the meaning of what is said follow in their own band (`band: "similar"`,
`similarTotal`), which the public site labels "Looks like …"; a phrase or an operator gets no
such band ([ADR 0052](../adr/0052-keyword-first-fusion-policy.md)). Each hit says why it
matched (`match`, with every matching page). Removing `CDL_CONTENT_SEARCH` from the public-api
function switches it off.

Every list a search reads comes from one parse of the search box (words, `"phrases"` in straight
or curly quotes, `AND`, `OR`, `NOT`, `-word`, groups) and one analyzer at index and query time
(`cdl_normalize`: "Pike's Peak" and "Pikes Peak" are the same) ([ADR 0051](../adr/0051-query-model-and-analyzer.md)).
A migration that changes the analyzer does not rebuild the documents itself: the migrator
rebuilds them for 3 minutes after migrating, and on a large stage (demo's ~500k works) its log
says how many are left; finish them with (the call that rebuilds the last ones counts the browse
facets again)

```sh
npm run search:rebuild -- --stage <stage>     # invokes the migrator until no document is left
```

CU's test searches are the relevance kit ([tests/relevance](../../tests/relevance/README.md)): `npm test`
runs them over a fixture, and `npm run search:relevance -- --stage <stage>` runs them read-only
against a deployed stage.
