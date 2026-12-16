// src/write.js
//
// Write path: Ghost webhook handler + indexing. Three entry points, all
// funneling through the same upsertPost/removePost core so the webhook,
// the ingest script, and the reconcile script can never disagree about
// what "indexing a post" means:
//
//   POST /webhooks/ghost
//     Ghost's push webhook — register it for post.published, post.published.edited,
//     post.unpublished and post.deleted, all pointing at this same URL. Register the
//     same four page.* events too, for the pages in INDEXED_PAGE_SLUGS.
//     HMAC-verified. Fire-and-forget (202 immediately, indexes in the
//     background) because Ghost expects a fast ack.
//
//   POST /ingest        { id, type? } — X-Ingest-Secret protected. Used by scripts/ingest.
//     `type: "page"` indexes a Ghost page (see INDEXED_PAGE_SLUGS in lib/schema.js).
//   POST /delete        { id }   — X-Ingest-Secret protected. Used by scripts/reconcile.
//     Both synchronous (caller waits for the real result) since they need to
//     know whether it actually worked to be resumable/trustworthy.
//
// Ghost's Content API only ever serves published content, so post.unpublished
// and post.deleted can't be re-fetched — they carry the id from the webhook
// payload directly and go straight to removal.
//
// The action (upsert vs. remove) is derived from the signed body, not from
// a query string or header: Ghost's HMAC signs `body + timestamp` only, so
// anything outside the body (like a `?event=` param) is unauthenticated —
// a replayed, genuinely-signed request could carry a different query string
// than the one Ghost originally sent it with. Ghost also doesn't put an
// event name in the body at all; every event type serializes the same
// `{ post: { current, previous } }` shape. So instead of trusting a label,
// the resolver reads what the payload actually says happened:
//   - post.deleted:     `current` is `{}` (post no longer exists to serialize),
//                        `previous` holds the last known state incl. `id`.
//   - post.unpublished: `current` is non-empty but `current.status !== 'published'`.
//   - post.published / post.published.edited: `current.status === 'published'`.
// Both of the first two cases resolve to the same action (remove), so we
// don't need to tell them apart.

import {
  EMBEDDING_MODEL,
  toAlgoliaRecords,
  algoliaObjectId,
  toVectorizeChunks,
  vectorizeChunkId,
  allVectorizeIds,
  staleVectorizeIds,
  isIndexedPage,
  PAGE_TYPE,
} from "../lib/schema.js";

const DEFAULT_ALGOLIA_INDEX = "hoeijmakers";
const GHOST_API_BASE = "https://hoeijmakers.net/ghost/api/content/posts/";
const GHOST_PAGES_BASE = "https://hoeijmakers.net/ghost/api/content/pages/";
const GHOST_FIELDS = "id,slug,title,excerpt,html,published_at,updated_at,url";

// Reads intent from the signed payload itself — see the module comment for why.
// Page events (page.published, ...) have the same shape under `page`.
export function resolveWebhookAction(payload) {
  const kind = payload?.page ? "page" : "post";
  const current = payload?.[kind]?.current;
  const previous = payload?.[kind]?.previous || {};

  const hasCurrent = current && Object.keys(current).length > 0;
  if (!hasCurrent) {
    return previous.id ? { action: "remove", id: previous.id, kind } : null;
  }
  if (current.status !== "published") {
    return current.id ? { action: "remove", id: current.id, kind } : null;
  }
  return current.id ? { action: "upsert", id: current.id, kind } : null;
}

// -------------------------
// Ghost webhook signature verification
// -------------------------
// Ported verbatim from Cloudflare/hoeijmakers-routing/worker.js. It signs
// `body + timestamp`; getting this subtly wrong (e.g. order, encoding) is
// what broke indexing for a month last time. Do not "clean this up" without
// testing against a real Ghost-signed request.
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

export async function verifyGhostWebhook(rawBody, signatureHeader, secret) {
  if (!secret || !signatureHeader) return false;
  const parts = Object.fromEntries(
    signatureHeader.split(",").map((part) => part.trim().split("=", 2)),
  );
  const timestamp = Number(parts.t);
  if (!parts.sha256 || !Number.isFinite(timestamp)) return false;
  if (Math.abs(Date.now() - timestamp) > 5 * 60 * 1000) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(rawBody + timestamp),
  );
  const expected = [...new Uint8Array(signature)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return constantTimeEqual(expected, parts.sha256);
}

// -------------------------
// Ghost Content API
// -------------------------
async function fetchPostById(id, apiKey, kind = "post") {
  const base = kind === "page" ? GHOST_PAGES_BASE : GHOST_API_BASE;
  const url = `${base}${id}/?key=${apiKey}&include=tags&fields=${GHOST_FIELDS}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Ghost API error fetching ${kind} ${id}: ${res.status}`);
  const data = await res.json();
  const post = (kind === "page" ? data.pages : data.posts)?.[0];
  if (!post) throw new Error(`Ghost API returned no ${kind} for id ${id}`);
  return post;
}

// -------------------------
// Algolia — a post is one or more records, written in a single batch request.
// updateObject replaces the whole record at that objectID, so a record built
// under an older/different shape can never leave stray fields behind.
// -------------------------
async function algoliaRequest(path, env, init = {}) {
  const index = env.ALGOLIA_INDEX || DEFAULT_ALGOLIA_INDEX;
  return fetch(`https://${env.ALGOLIA_APP_ID}.algolia.net/1/indexes/${index}/${path}`, {
    ...init,
    headers: {
      "X-Algolia-Application-Id": env.ALGOLIA_APP_ID,
      "X-Algolia-API-Key": env.ALGOLIA_WRITE_KEY,
      "Content-Type": "application/json",
    },
  });
}

// How many records the post has now. 0 if none; records written before
// splitting have no totalRecords and count as one.
async function readExistingAlgoliaCount(postId, env) {
  const res = await algoliaRequest(`${encodeURIComponent(postId)}?attributesToRetrieve=totalRecords`, env);
  if (res.status === 404) return 0;
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Algolia read failed (${res.status}): ${body}`);
  }
  return (await res.json()).totalRecords || 1;
}

async function algoliaBatch(requests, env) {
  const res = await algoliaRequest("batch", env, { method: "POST", body: JSON.stringify({ requests }) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Algolia batch failed (${res.status}): ${body}`);
  }
}

function algoliaDeletes(postId, from, to) {
  const requests = [];
  for (let i = from; i < to; i++) {
    requests.push({ action: "deleteObject", body: { objectID: algoliaObjectId(postId, i) } });
  }
  return requests;
}

async function algoliaUpsert(postId, records, env) {
  const existing = await readExistingAlgoliaCount(postId, env);
  await algoliaBatch(
    [
      ...records.map((body) => ({ action: "updateObject", body })),
      ...algoliaDeletes(postId, records.length, existing),
    ],
    env,
  );
}

async function algoliaDelete(postId, env) {
  const existing = await readExistingAlgoliaCount(postId, env);
  await algoliaBatch(algoliaDeletes(postId, 0, Math.max(existing, 1)), env);
}

// -------------------------
// Vectorize
// -------------------------
async function readExistingTotalChunks(postId, env) {
  const result = await env.VECTORIZE.getByIds([vectorizeChunkId(postId, 0)]);
  return result?.[0]?.metadata?.totalChunks ?? null;
}

async function upsertVectorizeChunks(chunks, env) {
  if (chunks.length === 0) return;
  const BATCH = 20; // Workers AI embedding limit per call
  for (let i = 0; i < chunks.length; i += BATCH) {
    const batch = chunks.slice(i, i + BATCH);
    const embedding = await env.AI.run(EMBEDDING_MODEL, {
      text: batch.map((c) => c.text),
    });
    const vectors = batch.map((c, j) => ({
      id: c.id,
      values: embedding.data[j],
      metadata: c.metadata,
    }));
    await env.VECTORIZE.upsert(vectors);
  }
}

// -------------------------
// Core: index (upsert) or remove one post in both backends.
// -------------------------
async function upsertPost(post, env) {
  const algoliaRecords = toAlgoliaRecords(post);
  const chunks = toVectorizeChunks(post);

  const existingTotal = await readExistingTotalChunks(post.id, env);

  await Promise.all([
    algoliaUpsert(post.id, algoliaRecords, env),
    upsertVectorizeChunks(chunks, env),
  ]);

  // Post shrank (e.g. six chunks down to four) — prune the orphaned tail.
  // Vectorize has no delete-by-prefix, so this is the only way to clean up.
  if (existingTotal != null && existingTotal > chunks.length) {
    const staleIds = staleVectorizeIds(post.id, existingTotal, chunks.length);
    await env.VECTORIZE.deleteByIds(staleIds);
  }

  return { objectID: post.id, records: algoliaRecords.length, chunks: chunks.length };
}

// A page is indexed in Algolia only, and only if its slug is in INDEXED_PAGE_SLUGS. Any other page
// is removed, which is a no-op unless it was indexed before (say, under its old slug).
async function upsertPage(page, env) {
  if (!isIndexedPage(page)) {
    await removePost(page.id, env);
    return { objectID: page.id, records: 0, chunks: 0, skipped: true };
  }
  const records = toAlgoliaRecords(page, { type: PAGE_TYPE });
  await algoliaUpsert(page.id, records, env);
  return { objectID: page.id, records: records.length, chunks: 0 };
}

async function upsertItem(item, kind, env) {
  return kind === "page" ? upsertPage(item, env) : upsertPost(item, env);
}

async function removePost(postId, env) {
  const existingTotal = await readExistingTotalChunks(postId, env);
  const tasks = [algoliaDelete(postId, env)];
  if (existingTotal != null) {
    tasks.push(env.VECTORIZE.deleteByIds(allVectorizeIds(postId, existingTotal)));
  }
  await Promise.all(tasks);
  return { postId, hadVectors: existingTotal != null };
}

// -------------------------
// Route handlers
// -------------------------
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// The webhook path is fire-and-forget (ctx.waitUntil), so a thrown error
// has nowhere to go — console.error alone is what let the July HMAC
// breakage run silent for a month, since nothing was watching `wrangler
// tail` in real time. If env.FAILURE_WEBHOOK_URL is set (e.g. an n8n
// webhook wired to Pushover), failures also get POSTed there. Optional:
// falls back to log-only if unset, but the point of this function is that
// silence is never the only outcome of a failure.
async function reportFailure(env, detail) {
  console.error(`[write] ${detail.action} ${detail.id}: ${detail.error}`);
  if (!env.FAILURE_WEBHOOK_URL) return;
  try {
    await fetch(env.FAILURE_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: "hoeijmakers-search/write",
        timestamp: new Date().toISOString(),
        ...detail,
      }),
    });
  } catch (notifyError) {
    console.error(`[write] failure webhook itself failed: ${notifyError.message}`);
  }
}

// The only positive liveness signal this system has: if this key stops
// moving, the webhook path is broken even though nothing threw where
// anyone was watching. That silence is exactly what let the July HMAC
// breakage run for a month undetected.
async function recordSuccess(env) {
  if (!env.STATUS_KV) return;
  try {
    await env.STATUS_KV.put("last_success", new Date().toISOString());
  } catch (e) {
    console.error(`[write] failed to record last_success in KV: ${e.message}`);
  }
}

export async function handleWebhook(request, env, ctx) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  }
  if (!env.GHOST_WEBHOOK_SECRET || !env.GHOST_API_KEY || !env.ALGOLIA_APP_ID || !env.ALGOLIA_WRITE_KEY) {
    return json({ error: "Webhook indexing is not configured" }, 503);
  }

  const rawBody = await request.text();
  const valid = await verifyGhostWebhook(rawBody, request.headers.get("X-Ghost-Signature"), env.GHOST_WEBHOOK_SECRET);
  if (!valid) {
    console.warn("[write] rejected webhook: invalid signature");
    return json({ error: "Unauthorized" }, 401);
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  const resolved = resolveWebhookAction(payload);
  if (!resolved) {
    console.warn("[write] rejected webhook: could not resolve an action/id from payload");
    return json({ error: "Unrecognized payload shape" }, 400);
  }
  const { action, id: postId, kind } = resolved;

  console.log(`[write] accepted ${action} ${postId}`);
  ctx.waitUntil(
    (async () => {
      try {
        if (action === "remove") {
          await removePost(postId, env);
        } else {
          const item = await fetchPostById(postId, env.GHOST_API_KEY, kind);
          await upsertItem(item, kind, env);
        }
        console.log(`[write] indexed ${action} ${kind} ${postId}`);
        await recordSuccess(env);
      } catch (e) {
        await reportFailure(env, { action, id: postId, error: e.message });
      }
    })(),
  );

  return json({ accepted: true, action, postId }, 202);
}

// Used by scripts/ingest — fetches the post fresh from Ghost by id, then
// runs it through the same upsertPost() the webhook uses. Synchronous: the
// caller needs the real result to know whether it can move on.
export async function handleIngest(request, env) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  }
  const secret = request.headers.get("X-Ingest-Secret");
  if (!env.INGEST_SECRET || secret !== env.INGEST_SECRET) {
    return json({ error: "Unauthorized" }, 401);
  }
  if (!env.GHOST_API_KEY || !env.ALGOLIA_APP_ID || !env.ALGOLIA_WRITE_KEY) {
    return json({ error: "Ingest is not configured" }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  if (!body.id) {
    return json({ error: "Provide { id }" }, 400);
  }

  const kind = body.type === "page" ? "page" : "post";
  try {
    const item = await fetchPostById(body.id, env.GHOST_API_KEY, kind);
    const result = await upsertItem(item, kind, env);
    return json({ ok: true, ...result });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}

// Used by scripts/reconcile — removes a post's records from both backends
// by id, without needing Algolia/Vectorize credentials outside the Worker.
export async function handleDelete(request, env) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  }
  const secret = request.headers.get("X-Ingest-Secret");
  if (!env.INGEST_SECRET || secret !== env.INGEST_SECRET) {
    return json({ error: "Unauthorized" }, 401);
  }
  if (!env.ALGOLIA_APP_ID || !env.ALGOLIA_WRITE_KEY) {
    return json({ error: "Delete is not configured" }, 503);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }
  if (!body.id) {
    return json({ error: "Provide { id }" }, 400);
  }

  try {
    const result = await removePost(body.id, env);
    return json({ ok: true, ...result });
  } catch (e) {
    return json({ error: e.message }, 500);
  }
}
