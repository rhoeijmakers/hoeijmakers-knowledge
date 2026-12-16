// src/indexnow.js
//
// Submits published/updated hoeijmakers.net post URLs to IndexNow (Bing et
// al.) off its own Ghost webhook, distinct from the Algolia/Vectorize one in
// write.js. Used to be its own Worker (hoeijmakers-indexnow, bare
// *.workers.dev) — moved under this Worker's routes so there's one deploy,
// one wrangler.toml, for the whole indexing surface.
//
//   GET  /indexNow/<key>.txt         Serves the IndexNow verification key.
//                                     IndexNow requires this file's host to
//                                     match the submitted URLs' host
//                                     (hoeijmakers.net), which this Worker
//                                     isn't — hoeijmakers.net/<key>.txt
//                                     reaches this route via a Ghost
//                                     redirect, not by being served from here
//                                     directly.
//   POST /indexNow/webhook/<secret>  Ghost's push webhook for this path.

const SITE_HOST = "hoeijmakers.net";
const INDEXNOW_ENDPOINTS = [
  "https://api.indexnow.org/indexnow",
  "https://www.bing.com/indexnow",
];

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

function validSiteUrl(value) {
  if (!value || typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.hostname !== SITE_HOST) return null;
    url.hash = "";
    return url.toString();
  } catch {
    return null;
  }
}

async function submitToIndexNow(payload) {
  const attempts = [];

  for (const endpoint of INDEXNOW_ENDPOINTS) {
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
    });

    if (response.status === 200 || response.status === 202) {
      return { response, endpoint, attempts };
    }

    const detail = (await response.text()).slice(0, 500);
    attempts.push({ endpoint, status: response.status, detail });

    if (response.status !== 429 && response.status < 500) break;
  }

  return { response: null, endpoint: null, attempts };
}

// key is the path segment after /indexNow/, e.g. "<value>.txt".
export async function handleIndexNowKey(request, env, key) {
  if (!env.INDEXNOW_KEY || key !== `${env.INDEXNOW_KEY}.txt`) {
    return new Response("Not found", { status: 404 });
  }
  return new Response(env.INDEXNOW_KEY, {
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "public, max-age=3600",
    },
  });
}

export async function handleIndexNowWebhook(request, env, ctx, secret) {
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  }
  if (!env.WEBHOOK_PATH_SECRET || secret !== env.WEBHOOK_PATH_SECRET) {
    return new Response("Not found", { status: 404 });
  }
  if (!env.INDEXNOW_KEY) {
    return json({ ok: false, error: "IndexNow is not configured" }, 503);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON" }, 400);
  }

  const current = payload?.post?.current ?? payload?.post ?? payload?.current ?? null;
  const previous = payload?.post?.previous ?? payload?.previous ?? null;

  if (!current || typeof current !== "object") {
    return json({ ok: false, error: "No Ghost post in payload" }, 400);
  }

  if (current.status && current.status !== "published") {
    return json({ ok: true, skipped: "Post is not published" });
  }

  if (
    current.email_only === true ||
    (current.visibility && current.visibility !== "public")
  ) {
    return json({ ok: true, skipped: "Post is not public" });
  }

  if (current.canonical_url && !validSiteUrl(current.canonical_url)) {
    return json({ ok: true, skipped: "External canonical URL" });
  }

  const urls = [
    ...new Set(
      [validSiteUrl(current.url), validSiteUrl(previous?.url)].filter(Boolean),
    ),
  ];

  if (!urls.length) {
    return json(
      { ok: false, error: "No valid hoeijmakers.net post URL found" },
      422,
    );
  }

  const cache = caches.default;
  const dedupeKey = new Request(
    `https://indexnow-dedupe.invalid/${encodeURIComponent(urls.join("|"))}`,
  );
  const recentSubmission = await cache.match(dedupeKey);

  if (recentSubmission) {
    return json({ ok: true, skipped: "Recently submitted", urls });
  }

  const indexNowPayload = {
    host: SITE_HOST,
    key: env.INDEXNOW_KEY,
    keyLocation: `https://${SITE_HOST}/${env.INDEXNOW_KEY}.txt`,
    urlList: urls,
  };
  const result = await submitToIndexNow(indexNowPayload);

  if (!result.response) {
    const rateLimited =
      result.attempts.length > 0 &&
      result.attempts.every((attempt) => attempt.status === 429);

    if (rateLimited) {
      ctx.waitUntil(
        cache.put(
          dedupeKey,
          new Response("rate-limited", {
            headers: { "cache-control": "max-age=60" },
          }),
        ),
      );
      return json(
        { ok: true, accepted: false, rateLimited: true, urls },
        202,
      );
    }

    return json(
      { ok: false, error: "IndexNow rejected submission", attempts: result.attempts },
      502,
    );
  }

  ctx.waitUntil(
    cache.put(
      dedupeKey,
      new Response("submitted", {
        headers: { "cache-control": "max-age=300" },
      }),
    ),
  );

  return json({
    ok: true,
    submitted: urls,
    indexNowStatus: result.response.status,
    endpoint: result.endpoint,
  });
}
