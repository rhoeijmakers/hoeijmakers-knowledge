# CLAUDE.md

Guidance for Claude Code in this repository. `AGENTS.md` holds the repository rules and applies to you too.

## What this is

One Cloudflare Worker, `hoeijmakers-search`, on `search.hoeijmakers.net`: the public, read-only MCP server for the articles on hoeijmakers.net, plus the indexing behind it. Ghost webhooks write to Algolia (keyword) and Vectorize (semantic); IndexNow submission is served under `/indexNow/*`.

MCP tools: `search_blog`, `fetch_article`, `browse_articles`, `list_tags`, `about_server`, `about_author`, `about_collection`.

## Commands

```bash
npm ci
npm test
npx wrangler deploy --dry-run
```

There is no build step. Do not deploy by hand: GitHub Actions deploys on merge to `main`.

Index maintenance: `scripts/ingest.mjs` (re-index) and `scripts/reconcile.mjs` (report drift). See `README.md` for how to run them.

## Code

| File | Role |
| --- | --- |
| `src/entry.js` | Worker entry: the router plus the `InternalSearch` service-binding entrypoint |
| `src/index.js` | Routing and CORS only |
| `src/read.js` | `GET /search`, `POST /mcp`, hybrid search |
| `src/discovery.js` | Browse, tags, article retrieval, collection details |
| `src/write.js` | Webhook, `/ingest`, `/delete` |
| `src/usage-events.js` | Records usage events |
| `src/documentation.js` | `/docs`, including the privacy note |
| `lib/schema.js` | Record and chunk shapes shared by every writer and reader |

## Things to keep true

- The usage event layout is a contract with a separate, private dashboard: change `src/usage-events.js`, `docs/USAGE-EVENTS.md` and `test/usage-events.test.js` together, and only add fields at the end.
- If what is recorded changes, update the privacy note in `src/documentation.js`.
- Workers AI quota is shared with production; bulk embedding runs can take live semantic search down.

See `docs/ARCHITECTURE.md`, `docs/DEPLOYMENT.md`, `docs/RECOVERY.md` and `docs/RELEVANCE.md`.
