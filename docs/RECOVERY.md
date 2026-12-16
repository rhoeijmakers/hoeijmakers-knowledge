# Recovery and rollback

## Before a change

Record the active Worker version ID, deployment ID, timestamp, and traffic percentages in Cloudflare Workers & Pages → `hoeijmakers-search` → Deployments. Compare the public `about_server.release.versionId` with the 100% version. Keep the Git commit that produced the candidate release and the previous known good commit. Confirm that the domain still points to the existing Worker.

## Roll back code

If a new production version breaks MCP, pause further deployments (disable the workflow under GitHub **Actions**, or avoid merging to `main`), then select the previous known good version in Cloudflare Deployments and roll back traffic to it. The CLI alternative is `npx wrangler rollback <version-id>` from an authenticated checkout. Confirm the active deployment is 100% on the selected version and repeat the MCP, `/docs`, and webhook health checks from `DEPLOYMENT.md`.

A rollback restores a Worker version, not mutations already made to Algolia, Vectorize, KV, Analytics Engine, or Ghost. It cannot restore a deleted binding or external resource. If data changed, inspect it separately and use `scripts/reconcile.mjs` in report-only mode before any repair. Do not run `--fix` without reviewing the target and required secrets. Cloudflare retains only recent versions, so check that a version is still available before relying on it.

## Rebuild from GitHub

If a version is unavailable, restore the known good GitHub commit through a reviewed pull request. Every push to `main`, including a revert, automatically deploys to production after tests and the dry run pass. Preserve the existing Worker name, custom domain, bindings, and secrets.
