// scripts/reconcile.mjs
//
// Ghost is the source of truth. This script computes what Algolia and
// Vectorize *should* contain for every published post (using the exact
// same lib/schema.js functions write.js uses to build records — so
// reconcile can never define "correct" differently than the write path
// does) and diffs that against what's actually there. Report mode only by
// default; --fix calls the target Worker's /ingest and /delete to correct
// drift, reusing the same write path as everything else.
//
// Usage:
//   ALGOLIA_APP_ID=... ALGOLIA_API_KEY=... ALGOLIA_INDEX=hoeijmakers-scratch \
//   VECTORIZE_INDEX=hoeijmakers-content-scratch \
//   node scripts/reconcile.mjs [--verbose] [--fix --worker-url=... --ingest-secret=...]
//
// ALGOLIA_API_KEY needs browse rights (the admin key works; a plain search
// key usually does not — Algolia's browse endpoint requires the `browse`
// ACL, which most search-only keys don't carry).
//
// Vectorize is inspected via `wrangler vectorize` subcommands (no public
// REST read API exists outside a Worker binding), so this must run with
// wrangler authenticated against the same account as the target index.

import { execFileSync } from "node:child_process";
import {
  toAlgoliaRecords,
  postIdFromAlgoliaId,
  toVectorizeChunks,
  vectorizeChunkId,
  INDEXED_PAGE_SLUGS,
  PAGE_TYPE,
} from "../lib/schema.js";

const GHOST_URL = "https://hoeijmakers.net";
const GHOST_KEY = process.env.GHOST_API_KEY || "836c792701be39a7430eaed72d";
const ALGOLIA_APP_ID = process.env.ALGOLIA_APP_ID;
const ALGOLIA_API_KEY = process.env.ALGOLIA_API_KEY;
const ALGOLIA_INDEX = process.env.ALGOLIA_INDEX;
const VECTORIZE_INDEX = process.env.VECTORIZE_INDEX;
const VERBOSE = process.argv.includes("--verbose");
const FIX = process.argv.includes("--fix");
const WORKER_URL = process.argv
  .find((a) => a.startsWith("--worker-url="))
  ?.split("=")[1];
const INGEST_SECRET = process.argv
  .find((a) => a.startsWith("--ingest-secret="))
  ?.split("=")[1];

for (const [name, value] of [
  ["ALGOLIA_APP_ID", ALGOLIA_APP_ID],
  ["ALGOLIA_API_KEY", ALGOLIA_API_KEY],
  ["ALGOLIA_INDEX", ALGOLIA_INDEX],
  ["VECTORIZE_INDEX", VECTORIZE_INDEX],
]) {
  if (!value) {
    console.error(`Set ${name}.`);
    process.exit(1);
  }
}
if (FIX && (!WORKER_URL || !INGEST_SECRET)) {
  console.error("--fix requires --worker-url=<origin> --ingest-secret=<value>");
  process.exit(1);
}

// -------------------------
// Ghost — source of truth
// -------------------------
async function fetchAllPosts() {
  let posts = [];
  let page = 1;
  while (true) {
    const url = `${GHOST_URL}/ghost/api/content/posts/?key=${GHOST_KEY}&limit=15&page=${page}&include=tags`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Ghost API error: ${res.status}`);
    const data = await res.json();
    posts = posts.concat(data.posts);
    if (!data.meta.pagination.next) break;
    page++;
    await new Promise((r) => setTimeout(r, 150));
  }
  return posts;
}

// -------------------------
// Algolia — browse the whole index, paginated by cursor
// -------------------------
async function browseAlgolia() {
  const records = new Map();
  let cursor;
  do {
    const res = await fetch(
      `https://${ALGOLIA_APP_ID}.algolia.net/1/indexes/${ALGOLIA_INDEX}/browse`,
      {
        method: "POST",
        headers: {
          "X-Algolia-Application-Id": ALGOLIA_APP_ID,
          "X-Algolia-API-Key": ALGOLIA_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(cursor ? { cursor } : {}),
      },
    );
    if (!res.ok) {
      throw new Error(`Algolia browse failed (${res.status}): ${await res.text()}`);
    }
    const data = await res.json();
    for (const hit of data.hits) records.set(hit.objectID, hit);
    cursor = data.cursor;
  } while (cursor);
  return records;
}

// -------------------------
// Vectorize — via wrangler CLI (no public read API outside a Worker binding)
// -------------------------
function wranglerVectorize(args) {
  return execFileSync("npx", ["wrangler", "vectorize", ...args], {
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 64,
  });
}

async function listAllVectorizeIds() {
  const ids = new Set();
  let cursor;
  do {
    const args = ["list-vectors", VECTORIZE_INDEX, "--count", "1000", "--json"];
    if (cursor) args.push("--cursor", cursor);
    const out = JSON.parse(wranglerVectorize(args));
    for (const v of out.vectors) ids.add(v.id);
    cursor = out.isTruncated ? out.nextCursor : undefined;
  } while (cursor);
  return ids;
}

// Only fetches metadata for the *first* chunk of each post (total_chunks
// lives in every chunk's metadata) — enough to catch a missing post or a
// wrong chunk count without pulling every chunk's embedding vector, which
// get-vectors always includes and which is expensive at scale.
function getFirstChunkMetadata(postIds) {
  const results = new Map();
  const BATCH = 20; // Vectorize get_by_ids caps at 20 ids per request
  for (let i = 0; i < postIds.length; i += BATCH) {
    const batchIds = postIds.slice(i, i + BATCH).map((id) => vectorizeChunkId(id, 0));
    const out = wranglerVectorize(["get-vectors", VECTORIZE_INDEX, "--ids", ...batchIds]);
    const parsed = JSON.parse(out.slice(out.indexOf("[")));
    for (const v of parsed) {
      results.set(v.id.split("#")[0], v.metadata);
    }
  }
  return results;
}

// -------------------------
// KV — informational only. A single last_success timestamp is a liveness
// heartbeat, not a per-post manifest, so it can't be diffed like the other
// three backends — it's reported here so staleness is visible, not silent.
// -------------------------
function readLastSuccess(namespaceId) {
  if (!namespaceId) return null;
  try {
    const out = execFileSync(
      "npx",
      ["wrangler", "kv", "key", "get", "last_success", "--namespace-id", namespaceId],
      { encoding: "utf8" },
    ).trim();
    return out || null;
  } catch {
    return null;
  }
}

// Indexed pages are expected in Algolia only (see INDEXED_PAGE_SLUGS in lib/schema.js).
async function fetchIndexedPages() {
  const url = `${GHOST_URL}/ghost/api/content/pages/?key=${GHOST_KEY}&filter=slug:[${INDEXED_PAGE_SLUGS.join(",")}]&limit=all&include=tags`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Ghost API error: ${res.status}`);
  return (await res.json()).pages;
}

// -------------------------
// Fix mode
// -------------------------
async function fixIngest(id, type) {
  const res = await fetch(`${WORKER_URL}/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Ingest-Secret": INGEST_SECRET },
    body: JSON.stringify(type ? { id, type } : { id }),
  });
  if (!res.ok) throw new Error(`ingest ${id}: HTTP ${res.status} ${await res.text()}`);
}

async function fixDelete(id) {
  const res = await fetch(`${WORKER_URL}/delete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Ingest-Secret": INGEST_SECRET },
    body: JSON.stringify({ id }),
  });
  if (!res.ok) throw new Error(`delete ${id}: HTTP ${res.status} ${await res.text()}`);
}

// -------------------------
// Main
// -------------------------
async function main() {
  console.log(`Reconciling against Algolia index "${ALGOLIA_INDEX}" and Vectorize index "${VECTORIZE_INDEX}"...`);

  const [posts, pages, algoliaRecords, vectorizeIds] = await Promise.all([
    fetchAllPosts(),
    fetchIndexedPages(),
    browseAlgolia(),
    listAllVectorizeIds(),
  ]);
  console.log(`Ghost: ${posts.length} posts, ${pages.length} indexed page(s). Algolia: ${algoliaRecords.size} records. Vectorize: ${vectorizeIds.size} vectors.`);

  const postIds = posts.map((p) => p.id);
  const vectorizeMeta = getFirstChunkMetadata(postIds);

  const drift = {
    algoliaMissing: [],
    algoliaWrong: [],
    algoliaOrphans: [],
    vectorizeMissing: [],
    vectorizeWrong: [],
    vectorizeOrphans: [],
  };

  const algoliaIdsByPost = new Map();
  for (const objectID of algoliaRecords.keys()) {
    const postId = postIdFromAlgoliaId(objectID);
    algoliaIdsByPost.set(postId, [...(algoliaIdsByPost.get(postId) || []), objectID]);
  }

  const pageIds = new Set(pages.map((p) => p.id));
  for (const post of [...posts, ...pages]) {
    const isPage = pageIds.has(post.id);
    const expectedAlgolia = toAlgoliaRecords(post, isPage ? { type: PAGE_TYPE } : {});
    const actualIds = algoliaIdsByPost.get(post.id);
    if (!actualIds) {
      drift.algoliaMissing.push(post.slug);
    } else if (
      actualIds.length !== expectedAlgolia.length ||
      expectedAlgolia.some((expected) => {
        const actual = algoliaRecords.get(expected.objectID);
        return (
          !actual?.publishedAt ||
          actual.title !== expected.title ||
          actual.url !== expected.url ||
          actual.totalRecords !== expected.totalRecords
        );
      })
    ) {
      drift.algoliaWrong.push(post.slug);
    }
    if (isPage) continue; // pages have no Vectorize chunks

    const expectedChunks = toVectorizeChunks(post);
    const expectedCount = expectedChunks.length;
    const meta = vectorizeMeta.get(post.id);
    if (!meta) {
      drift.vectorizeMissing.push(post.slug);
    } else if (meta.totalChunks !== expectedCount) {
      drift.vectorizeWrong.push(
        `${post.slug} (expected ${expectedCount} chunks, metadata says ${meta.totalChunks})`,
      );
    } else if (!vectorizeIds.has(vectorizeChunkId(post.id, expectedCount - 1))) {
      drift.vectorizeWrong.push(`${post.slug} (last chunk #${expectedCount - 1} missing)`);
    }
  }

  const ghostIdSet = new Set(postIds);
  for (const postId of algoliaIdsByPost.keys()) {
    if (!ghostIdSet.has(postId) && !pageIds.has(postId)) drift.algoliaOrphans.push(postId);
  }
  const vectorizePostIds = new Set([...vectorizeIds].map((id) => id.split("#")[0]));
  for (const postId of vectorizePostIds) {
    if (!ghostIdSet.has(postId)) drift.vectorizeOrphans.push(postId);
  }

  const totalDrift = Object.values(drift).reduce((sum, arr) => sum + arr.length, 0);

  console.log("");
  for (const [label, items] of Object.entries(drift)) {
    console.log(`${label}: ${items.length}`);
    if (VERBOSE && items.length) items.forEach((item) => console.log(`  - ${item}`));
  }

  const namespaceId = process.env.STATUS_KV_NAMESPACE_ID;
  const lastSuccess = readLastSuccess(namespaceId);
  if (namespaceId) {
    console.log(
      `\nKV last_success: ${lastSuccess || "(not set)"} — heartbeat only, not diffed against the above.`,
    );
  }

  if (totalDrift === 0) {
    console.log("\nZero drift.");
    return;
  }

  console.log(`\n${totalDrift} total drifted record(s).`);

  if (!FIX) {
    console.log("Report mode only — re-run with --fix --worker-url=... --ingest-secret=... to correct.");
    process.exit(1);
  }

  console.log("\nApplying fixes...");
  const toReingest = new Set([
    ...drift.algoliaMissing,
    ...drift.algoliaWrong,
    ...drift.vectorizeMissing,
    ...drift.vectorizeWrong.map((s) => s.split(" ")[0]),
  ]);
  const slugToId = new Map(posts.map((p) => [p.slug, p.id]));
  const pageSlugToId = new Map(pages.map((p) => [p.slug, p.id]));
  for (const slug of toReingest) {
    const isPage = pageSlugToId.has(slug);
    const id = isPage ? pageSlugToId.get(slug) : slugToId.get(slug);
    try {
      await fixIngest(id, isPage ? PAGE_TYPE : undefined);
      console.log(`  re-ingested ${slug}`);
    } catch (e) {
      console.error(`  FAILED re-ingest ${slug}: ${e.message}`);
    }
  }
  for (const objectID of new Set([...drift.algoliaOrphans, ...drift.vectorizeOrphans])) {
    try {
      await fixDelete(objectID);
      console.log(`  removed orphan ${objectID}`);
    } catch (e) {
      console.error(`  FAILED remove ${objectID}: ${e.message}`);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
