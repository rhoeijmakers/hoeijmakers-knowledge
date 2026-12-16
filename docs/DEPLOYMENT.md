# Deployment

## Local checks

From a fresh checkout:

```sh
npm ci
npm test
npx wrangler deploy --dry-run
```

A dry run proves packaging only, not remote behaviour.

## GitHub Actions

The [workflow](../.github/workflows/deploy.yml) checks every pull request to `main` with the three commands above. A push to `main` runs the same checks, deploys with `npx wrangler deploy` under the `production` environment, and then checks that `/docs` returns `200`, `GET /mcp` returns `405`, and `tools/list` includes `search_blog`.

It needs:

- the secret `CLOUDFLARE_API_TOKEN`, with **Account › Workers Scripts › Edit** and **Zone › Workers Routes › Edit** for `hoeijmakers.net`;
- the variable `CLOUDFLARE_ACCOUNT_ID`.

Preview deployments stay disabled until there are separate nonproduction bindings and secrets: the write routes change Algolia, Vectorize, KV and IndexNow state.

## Verifying a release

Confirm that the Actions run succeeded and that the active Worker version in Cloudflare matches `about_server.release.versionId`. Exercise `initialize`, `server/discover`, `tools/list` and `tools/call` for all seven tools, and check `GET /docs`. A test call is not evidence of external use.

If the checks fail, follow [RECOVERY.md](RECOVERY.md). Keep the production domain, dataset, KV and indexes on the existing Worker.
