# Hoeijmakers Knowledge

Public, read-only MCP search for [Rob Hoeijmakers' published articles](https://hoeijmakers.net).

- MCP endpoint: <https://search.hoeijmakers.net/mcp>
- Public guide: <https://search.hoeijmakers.net/docs>
- Publisher and maintainer: Rob Hoeijmakers

The Worker offers `search_blog`, `about_server`, `about_author`, `about_collection`, `browse_articles`, `fetch_article`, and `list_tags` through Streamable HTTP. `search_blog` combines Algolia keyword retrieval and Cloudflare Vectorize semantic retrieval with Reciprocal Rank Fusion, giving newer articles [a small boost](docs/RELEVANCE.md#recency-and-author-questions). A question about the author returns the author profile. If neither finds anything, the keyword search is repeated [accepting partial matches](docs/ARCHITECTURE.md#partial-matching-when-nothing-matches). Returned passages are excerpts; cite the original article URL in each result. `browse_articles` lists published posts directly from Ghost with pagination, inclusive UTC publication-date bounds (`from` and `to`), an optional tag slug, and oldest/newest order. `list_tags` discovers public tag slugs and post counts. `fetch_article` returns a complete published article by slug from Ghost, independently of either search index. The search indexes are automatically synchronised with Ghost via publication webhooks when articles are published, edited, unpublished or deleted. Browsing and full article retrieval use Ghost directly as the corpus source. `about_server` returns structured service details and reads the active Worker version ID and creation timestamp from Cloudflare's version metadata binding. The creation date is a proxy for the deployed release date; it is not the exact traffic activation time. `about_author` separately returns a sourced public biography, interests, affiliations, languages, profiles, and attribution guidance.

The Worker accepts MCP `2026-07-28` discovery and tool calls and preserves handshake versions used by existing clients, including `2024-11-05`. Its [registry descriptor](server.json) can be published separately; publication requires registry namespace verification. The descriptor's semantic version is listing metadata, while the live `about_server` response is the source of truth for the Worker version serving a request.

## Repository and operations

GitHub [`rhoeijmakers/hoeijmakers-knowledge`](https://github.com/rhoeijmakers/hoeijmakers-knowledge) is the canonical source. The root `wrangler.toml` targets the existing production Worker `hoeijmakers-search`. See [architecture](docs/ARCHITECTURE.md), [deployment](docs/DEPLOYMENT.md), and [recovery](docs/RECOVERY.md). [AGENTS.md](AGENTS.md) gives coding agents the repository rules.

## Develop and verify

```sh
npm ci
npm test
npx wrangler deploy --dry-run
```

GitHub Actions (`.github/workflows/deploy.yml`) runs `npm test` and a Wrangler dry run on every pull request to `main`, so a failing change shows on the pull request before it is merged. Every push or merge to `main` runs the same checks, deploys to production with `npx wrangler deploy`, and then checks the live `/docs`, `GET /mcp` and `tools/list` responses. Use a pull request to review changes before merging. After a deployment, verify `initialize`, `tools/list`, and `tools/call` for all seven tools at the public endpoint, plus `server/discover` and `/docs`. Compare `about_server.release.versionId` with the Cloudflare deployment's version ID.

## Full refresh of the search indexes

Publication webhooks keep single articles up to date. They do not rebuild existing records when the indexing code changes, so run a full refresh after a change to record text, chunking or the embedding model (mainly `lib/schema.js`) is deployed.

The About page (`INDEXED_PAGE_SLUGS` in `lib/schema.js`) is also indexed, in Algolia only and marked `type: "page"`, so the website search box and Algolia Query Rules can return it for a name search. The MCP search skips it; agents get the profile from `about_author`. To keep it in sync, register the Ghost webhooks `page.published`, `page.published.edited`, `page.unpublished` and `page.deleted` to the same URL as the post webhooks. `scripts/ingest.mjs` includes it in a full run, or alone with `--slug=about`, and `scripts/reconcile.mjs` expects it in Algolia rather than reporting it as an orphan. A new embedding model with a different vector size also needs a new Vectorize index.

Run these from the repository root, in one terminal session, with Wrangler logged in to the right Cloudflare account. Cloudflare cannot show an existing secret again, so the first two commands set a new `INGEST_SECRET` on the live Worker. If you still have the current value, assign it to `INGEST_SECRET` and skip the second command.

```sh
export INGEST_SECRET=$(openssl rand -hex 32)
printf '%s' "$INGEST_SECRET" | npx wrangler secret put INGEST_SECRET
WORKER_URL=https://search.hoeijmakers.net node scripts/ingest.mjs
```

The run should end with `0 failed`. It is safe to repeat. Add `--slug=<post-slug>` to try a single post first. If every request returns `401`, wait a minute for the new secret to take effect and run the last command again.

The refresh covers published posts, not pages, and does not remove records for deleted or unpublished posts. `scripts/reconcile.mjs` reports those (see its header for the required keys). It does not detect outdated body text, so it is not a substitute for a refresh.

## Operations review before wider promotion

- **Usage measurement:** the Worker records usage events in the existing `hoeijmakers_mcp_usage` Analytics Engine dataset, laid out as in [docs/USAGE-EVENTS.md](docs/USAGE-EVENTS.md). The dashboard that reads them is a separate, private Worker.
- **Privacy:** the events include literal search terms, browse filters, IP address, user agent, origin, approximate location and network, kept for up to three months. Raw MCP request bodies and authorization headers are not stored. The public wording is on `/docs`. The separate `GET /search` route places queries in URLs, which may be captured by infrastructure logs. Cloudflare, Algolia, and Workers AI/Vectorize process query or request data. Inspect account-level Workers Logs, Logpush, and retention settings before making a stronger privacy claim.
- **Safeguards:** `/mcp` validates browser `Origin` against an allowlist, limits search results to 10, and exposes read-only tools. The Worker has no MCP write path. Browser clients from unlisted origins may be blocked; non-browser clients normally omit `Origin`. The Worker also contains separate authenticated indexing and webhook routes that are not MCP capabilities.
- **Retrieval:** Do not change index contents, embeddings, ranking, or fusion as part of service metadata work. One backend can fail while the other still returns results; monitor failure logs.

## Licence

The code is MIT licensed, see [LICENSE](LICENSE). The article content served by this service is © Rob Hoeijmakers and is not covered by that licence.
