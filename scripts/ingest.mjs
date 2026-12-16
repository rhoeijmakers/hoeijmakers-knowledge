// scripts/ingest.mjs
//
// Walks every post in Ghost and calls POST {WORKER_URL}/ingest { id } for
// each one. All the actual indexing logic — chunking, embedding, Algolia +
// Vectorize upsert — lives in src/write.js's handleIngest, so this script
// stays a thin driver: it can never disagree with the webhook about what
// "indexing a post" means, because it's the same code.
//
// Usage:
//   WORKER_URL=https://hoeijmakers-search-scratch.rob-hoeijmakers.workers.dev \
//   INGEST_SECRET=<value> \
//   node scripts/ingest.mjs [--slug=<post-or-page-slug>]
//
// A full run also indexes the Ghost pages in INDEXED_PAGE_SLUGS (lib/schema.js).
//
// WORKER_URL has no default on purpose — there are now two live targets
// (production and scratch) and picking one implicitly is how you ingest
// into the wrong place without noticing.

import { INDEXED_PAGE_SLUGS } from "../lib/schema.js";

const GHOST_URL = "https://hoeijmakers.net";
const GHOST_KEY = process.env.GHOST_API_KEY || "836c792701be39a7430eaed72d";
const WORKER_URL = process.env.WORKER_URL;
const INGEST_SECRET = process.env.INGEST_SECRET;

if (!WORKER_URL) {
  console.error("Set WORKER_URL (e.g. the scratch or production Worker origin).");
  process.exit(1);
}
if (!INGEST_SECRET) {
  console.error("Set INGEST_SECRET to the Worker's configured value.");
  process.exit(1);
}

async function fetchAllPosts() {
  let posts = [];
  let page = 1;
  while (true) {
    const url = `${GHOST_URL}/ghost/api/content/posts/?key=${GHOST_KEY}&limit=15&page=${page}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Ghost API error: ${res.status}`);
    const data = await res.json();
    posts = posts.concat(data.posts);
    if (!data.meta.pagination.next) break;
    page++;
    await new Promise((r) => setTimeout(r, 200));
  }
  return posts;
}

async function fetchPostBySlug(slug) {
  const url = `${GHOST_URL}/ghost/api/content/posts/?key=${GHOST_KEY}&filter=slug:${slug}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Ghost API error: ${res.status}`);
  const data = await res.json();
  if (!data.posts.length) throw new Error(`No post found with slug: ${slug}`);
  return data.posts;
}

// The pages in INDEXED_PAGE_SLUGS that are published, marked so /ingest treats them as pages.
async function fetchIndexedPages(slugs = INDEXED_PAGE_SLUGS) {
  const url = `${GHOST_URL}/ghost/api/content/pages/?key=${GHOST_KEY}&filter=slug:[${slugs.join(",")}]&limit=all`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Ghost API error: ${res.status}`);
  return (await res.json()).pages.map((page) => ({ ...page, type: "page" }));
}

async function ingestOne(post) {
  const res = await fetch(`${WORKER_URL}/ingest`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Ingest-Secret": INGEST_SECRET,
    },
    body: JSON.stringify(post.type === "page" ? { id: post.id, type: "page" } : { id: post.id }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`${post.slug}: HTTP ${res.status} ${JSON.stringify(body)}`);
  }
  return body;
}

async function main() {
  const slugArg = process.argv.find((a) => a.startsWith("--slug="))?.split("=")[1];

  const posts = slugArg
    ? INDEXED_PAGE_SLUGS.includes(slugArg) ? await fetchIndexedPages([slugArg]) : await fetchPostBySlug(slugArg)
    : [...(await fetchAllPosts()), ...(await fetchIndexedPages())];
  console.log(`Found ${posts.length} post(s) in Ghost. Target: ${WORKER_URL}`);

  let done = 0;
  let failed = 0;
  for (const post of posts) {
    try {
      const result = await ingestOne(post);
      done++;
      process.stdout.write(
        `\r  ${done + failed}/${posts.length} — last: ${post.slug} (${result.chunks} chunks)` +
          " ".repeat(10),
      );
    } catch (e) {
      failed++;
      console.error(`\n  FAILED ${post.slug}: ${e.message}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  console.log(`\nDone. ${done} indexed, ${failed} failed, out of ${posts.length}.`);
  if (failed > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
