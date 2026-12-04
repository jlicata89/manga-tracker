# Architecture
## Decision 1 • One TypeScript workspace
A Next.js frontend serves the browser. Fastify owns versioned JSON endpoints and validates requests. A worker consumes durable BullMQ jobs independently of HTTP. PostgreSQL 17 is authoritative. Redis uses append-only persistence for queue state. Node 24 runs the containers. The internal API and stores have no published ports. The web server accesses the API over the private network.

## Decision 2 • English edition identity
Works and aliases describe creative identity. Publication series belong to a publisher and market. Each series has editions distinguished by format and edition label. A release belongs to one edition. External product IDs are scoped by provider and format. Never merge across providers using a title alone. Retain partial dates, date kind, source URL and observation time. Separate claims and change history from canonical display fields. Manual follows and ownership have independent foreign keys. SQL migrations, PostgreSQL constraints and transactions enforce invariants; parameterized pg queries make locking, history and idempotency explicit.

Publication-date comparisons use the same day, month and year ranges as calendar queries. A later, broader publisher estimate retains an exact date within that range. A disjoint later estimate replaces the date and records both precisions in history. For an existing release, assigning or clearing its canonical date also creates a history entry. The undated side has a null date and precision. Preorders and announcements remain source claims when the canonical event is already a publication, including an undated publication.

Each ingestion transaction locks the provider, product identifier and format before resolving the release. Changed edition or series claims stay attached to the original release for reconciliation. When older data already contains two matching releases, a publisher sync reports the ambiguity and continues with the next product.

A conflict advances the time of the last observation in the same transaction as its evidence. Older snapshots cannot then change canonical metadata. When an undated publication supersedes a dated preorder, the publication date and precision become unknown and the preorder date remains available in source claims.

Older deliveries can contribute previously unseen claims and conflicts with their original timestamps and citations. A newer source-scoped series title updates the series in place and preserves its former title as a searchable alias. A conflicting manual submission commits its evidence and returns HTTP 409 with the existing release ID. An explicit ONIX indefinite postponement clears the canonical publication date and records the transition.

## Decision 3 • Source isolation
packages/providers defines capabilities and validated data. Each source owns its access policy, parser version and stable identifiers. Cache validated responses, bound requests and retry temporary failures. Source failures leave the catalog available. Credentials stay server-side. The worker records job outcomes in PostgreSQL. Synthetic test catalogs are opt-in.

The worker consumes health checks on a dedicated BullMQ queue alongside the publisher queue. PostgreSQL keeps the latest 100 terminal health samples and the publisher job history. A publisher request failure consumes a retry attempt. An active publisher cooldown moves the same job to delayed state until its retry deadline.

## Decision 4 • Deployment and safety
Single-admin deployment with loopback-only web publishing. Server-side credentials protect the internal API. Authenticate the browser before displaying private information. Restrict mutations to the application origin. Log structured operational events without secret values. No file mounts in the calendar phases. On Unraid persist postgres and Redis on appdata storage. Back up PostgreSQL before applying migrations.

## Future file pipeline
MANGA-003 adds `packages/comicinfo`: a read-only inspector for untrusted CBZ archives (structure, limits, CRC and page order, without extracting to disk) and a ComicInfo v2.0 reader, merger and copy-on-write writer that keeps every other entry's compressed bytes unchanged (docs/comicinfo.md). It has no database, network or UI dependency. Phase 3 introduces read-only discovery and incremental fingerprints. An independent staged writer will preserve original archives, validate page bytes/order and journal commit steps for restart recovery. Exact edition identity and calibrated probability at least 0.95 plus hard gates are required for automatic approval. Preserve the original and route other candidates to review.

## Decision 5 • Verified source access
Seven Seas and Kodansha share a typed transport and have separate parsers. The Seven Seas adapter reads the current and archive tables as separate pages and records the observed listing for each claim. The publisher product path and format identify a volume within that source. The schema can preserve contradictory observations while excluding a category conflict from calendar queries. Publisher backoff deadlines, validated HTTP responses and queue state persist separately. The allowed browser origin and session expiry are checked by the API regardless of the UI.
Within each listing, the worker groups observations by product and format before ingestion. It retains conflicting rows with their citation and flags the product for reconciliation. Explicit exclusions are dated so that replaying an older classification cannot undo a later correction. Scheduled HTTP jobs carry their original tick through delayed retries and revalidate each cached page at expiry.

Simple component CSS and Node's built-in test runner cover this initial application without an extra CSS compiler or test runtime. PostgreSQL integration suites create private schemas. CI disables live collectors and seeds scheduled and cancelled editions for browser checks.
