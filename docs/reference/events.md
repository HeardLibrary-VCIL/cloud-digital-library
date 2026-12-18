# Events

Every write's outbox event ([ADR 0020](../adr/0020-work-write-path.md)) reaches the stage
event bus `cdl-<stage>` through `cdl-<stage>-outbox-relay` (`packages/events`): writers nudge
it after they commit, and a daily sweep publishes anything left, prunes published rows after 30
days and reports the backlog ([ADR 0039](../adr/0039-outbox-relay.md)). A collection's
rename, slug, publish, visibility change or delete reaches every member's search document
through `cdl-<stage>-collection-cascade` (500 per transaction, whatever the collection's size;
up to 500 are also rebuilt in the write itself), and `cdl-<stage>-cache-invalidator` (Edge stack)
invalidates the CloudFront answers each edit made stale: reads, IIIF manifests and collections,
and search after a cascade ([ADR 0042](../adr/0042-collection-cascade-and-cache-invalidation.md)).
Their dead-letter queues alarm.

What the content embedder does with `file-set-added` events is in
[Public API and search](public-api-and-search.md#content-embeddings-and-image-search).
