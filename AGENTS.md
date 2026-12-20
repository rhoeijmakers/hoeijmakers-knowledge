# Repository instructions

This repository contains the production `hoeijmakers-search` Cloudflare Worker. Read `README.md`, `docs/ARCHITECTURE.md`, `docs/DEPLOYMENT.md`, and `docs/RECOVERY.md` before changing deployment or bindings.

- Use GitHub `rhoeijmakers/hoeijmakers-knowledge` as the source repository. Use a `codex/` branch and a draft pull request for changes. Preserve commit history.
- The root `wrangler.toml` is production configuration. Do not create a replacement Worker, KV namespace, Vectorize index, analytics dataset, custom domain, or Access app to update this service.
- Never commit tokens, private keys, `.env*`, `.dev.vars*`, `.npmrc`, or Wrangler state. The Ghost Content API key in `wrangler.toml` is a public read-only Content API key by design; all write keys and webhook secrets stay in Cloudflare Worker secrets.
- Run `npm ci`, `npm test`, and `npx wrangler deploy --dry-run` for relevant changes. A dry run proves packaging only, not remote behavior.
- Use the Cloudflare Worker version ID and the checks in `docs/DEPLOYMENT.md` to verify a release. Treat the live version as independent of Git until checked.
- GitHub Actions (`.github/workflows/deploy.yml`) runs the tests and dry run on every pull request, and on every push or merge to `main` deploys the current Worker to production and checks the live endpoints. Update `docs/DEPLOYMENT.md` when the workflow, credentials or bindings change. Use a pull request for review; do not push unreviewed changes directly to `main`. Preview deployments remain disabled and need separate nonproduction bindings and secrets before being enabled. The write and indexing paths can alter Algolia, Vectorize, KV, and IndexNow state.
- Keep infrastructure and functional changes in separate commits or pull requests. Review the public source URLs in `src/author.js` before changing the `about_author` profile; keep author facts distinct from `about_server` release metadata and preserve usage instrumentation.
- The usage dashboard is a separate, private Worker; this repository only records events. The layout in `docs/USAGE-EVENTS.md` is a contract with it: change the code, that file and `test/usage-events.test.js` together, and only add fields at the end. Never add the dashboard, real visitor queries or personal data here.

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
