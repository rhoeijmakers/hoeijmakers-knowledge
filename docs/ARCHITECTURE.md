# Architecture

`hoeijmakers-search` is one existing Cloudflare Worker. Its production custom domain is `search.hoeijmakers.net`; Ghost remains at `hoeijmakers.net`. The root `wrangler.toml` is the production configuration.

## Request paths

| Path | Implementation | Dependencies |
| --- | --- | --- |
| `POST /mcp` | `src/read.js`, `src/discovery.js` | Ghost Content API, Algolia, Workers AI, Vectorize, Analytics Engine |
| `GET /search` | `src/read.js` | Algolia, Workers AI, Vectorize |
| `GET /docs` | `src/documentation.js` | None |
| `POST /webhooks/ghost` | `src/write.js` | Ghost HMAC secret, Ghost Content API, Algolia write key, Workers AI, Vectorize, status KV |
| `POST /ingest`, `POST /delete` | `src/write.js` | Ingest secret and the indexing dependencies |
| `/indexNow/*` | `src/indexnow.js` | IndexNow and path secrets, Ghost redirect for the verification file |

`src/usage-events.js` records usage events into Analytics Engine, laid out as in `docs/USAGE-EVENTS.md`. This Worker only writes them; a separate private Worker reads them for the maintainer's dashboard.

`src/entry.js` is the Worker's entry module. It also exports `InternalSearch`, a named entrypoint that other Workers in the account (the dashboard) can call through a service binding to run a search without recording a usage event. It has no HTTP route.

`src/index.js` routes requests. MCP offers `search_blog`, `about_server`, `about_author`, `browse_articles`, and `list_tags`. Search combines Algolia keyword hits with Vectorize semantic hits using reciprocal rank fusion, with a small recency boost (`docs/RELEVANCE.md`). Browsing and tags read directly from Ghost. `about_author` returns a sourced public author profile from `src/author.js`; it does not depend on the search backends. `lib/schema.js` defines shared indexing record and chunk formats. `scripts/ingest.mjs` and `scripts/reconcile.mjs` are manual maintenance tools; `reconcile` reports only unless `--fix` is used.

## Partial matching when nothing matches

Algolia requires every query word to match, so a long question often finds nothing by keyword. Semantic search usually covers that, but not when it is unavailable, for example after the free Workers AI daily allocation is used up (it resets at 00:00 UTC). Both search surfaces therefore retry with all words optional (`removeWordsIfNoResults: "allOptional"`, English stop words removed):

| Surface | Code | When it retries |
|---|---|---|
| `search_blog` (MCP) and `GET /search` | `searchBlog()` in `src/read.js` | Algolia and Vectorize both return nothing |
| Website `/search/` | `theme/assets/js/search.js` in [`rhoeijmakers/Ghost-Blog`](https://github.com/rhoeijmakers/Ghost-Blog) | Algolia returns nothing; the page says "No exact match" |

The website queries Algolia directly and has no semantic search, so a change to one surface does not reach the other. This is a query parameter in both places, not an index setting: an index-wide setting would also change the Worker's first, strict query and so the fused ranking.

Partial matches can be loose, so the Worker filters them: a retried hit must match at least 60% of the query's words (`MIN_KEYWORD_COVERAGE`; `0` disables), and Vectorize matches must score above 0.64 (`VECTORIZE_MIN_SCORE`). An unrelated question then returns an explicit "no relevant articles" response instead of weak matches. The website's search has no such filter. See `docs/RELEVANCE.md`. In the Worker, a single strict keyword hit is enough to skip the retry. Each retry costs one extra Algolia search.

## Production bindings

Vectorize holds chunks of 300 words. Each is embedded together with the article title and public tags, because the model reads at most 512 tokens and drops the rest. Search queries get the model's query prefix (`QUERY_PREFIX` in `lib/schema.js`); indexed text does not.

A post is one or more Algolia records, because the free plan caps a record at 10KB. The first has the post id as `objectID`, later ones `<post-id>#<n>`, and all carry `postId`. The index (not this repository) must have `attributeForDistinct` set to `postId` and `distinct` enabled, otherwise the website's search, which queries Algolia directly, lists long posts more than once. In the dashboard this is under the index's Configuration, "Deduplication and Grouping". Set it again if the index is recreated.

The root Wrangler configuration declares Workers AI (`AI`), Vectorize (`VECTORIZE`, index `hoeijmakers-content`), KV (`STATUS_KV`), Analytics Engine (`MCP_USAGE`, dataset `hoeijmakers_mcp_usage`), version metadata, and the public Ghost Content API key and Algolia index name. Seven Worker secret bindings are present in Cloudflare: `INGEST_SECRET`, `GHOST_WEBHOOK_SECRET`, `ALGOLIA_APP_ID`, `ALGOLIA_SEARCH_KEY`, `ALGOLIA_WRITE_KEY`, `INDEXNOW_KEY`, and `WEBHOOK_PATH_SECRET`. Secret values are not in Git and should not be copied into build variables.

The analytics dataset is an external resource, not recreated by deployment. Keep its identifier and data intact.

## Ownership

GitHub is the canonical source and GitHub Actions is the build and deployment system. Worker runtime secrets and connected resources remain in Cloudflare. The production deployment credential is the `CLOUDFLARE_API_TOKEN` GitHub Actions secret; it never goes in the repository.
