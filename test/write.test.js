import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { handleDelete, handleIngest } from "../src/write.js";

const env = {
  INGEST_SECRET: "s", GHOST_API_KEY: "g", ALGOLIA_APP_ID: "a", ALGOLIA_WRITE_KEY: "w",
  AI: { run: async (_, { text }) => ({ data: text.map(() => [0.1]) }) },
  VECTORIZE: { getByIds: async () => [], upsert: async () => {}, deleteByIds: async () => {} },
};

// Runs a handler against an Algolia index that holds `existing` records for the post.
async function batchFor(handler, existing) {
  let requests;
  const fetchMock = mock.method(globalThis, "fetch", async (input, init) => {
    const url = String(input);
    if (url.includes("/ghost/api/")) {
      return Response.json({ posts: [{ id: "post-1", html: "<p>Short now.</p>" }] });
    }
    if (url.endsWith("/batch")) {
      requests = JSON.parse(init.body).requests;
      return Response.json({});
    }
    return Response.json({ totalRecords: existing });
  });
  try {
    const request = new Request("https://example.test", {
      method: "POST",
      headers: { "X-Ingest-Secret": "s" },
      body: JSON.stringify({ id: "post-1" }),
    });
    assert.equal((await handler(request, env)).status, 200);
    return requests.map((r) => [r.action, r.body.objectID]);
  } finally {
    fetchMock.mock.restore();
  }
}

test("a post that shrank loses its surplus Algolia records", async () => {
  assert.deepEqual(await batchFor(handleIngest, 3), [
    ["updateObject", "post-1"],
    ["deleteObject", "post-1#1"],
    ["deleteObject", "post-1#2"],
  ]);
});

test("removing a post deletes all its Algolia records", async () => {
  assert.deepEqual(await batchFor(handleDelete, 2), [
    ["deleteObject", "post-1"],
    ["deleteObject", "post-1#1"],
  ]);
});

// Ingests a Ghost page and returns the Algolia batch, the Ghost URL and the Vectorize upserts.
async function ingestPage(page) {
  let requests = [];
  let ghostUrl;
  const upserts = [];
  const pageEnv = { ...env, VECTORIZE: { ...env.VECTORIZE, upsert: async (v) => upserts.push(v) } };
  const fetchMock = mock.method(globalThis, "fetch", async (input, init) => {
    const url = String(input);
    if (url.includes("/ghost/api/")) {
      ghostUrl = url;
      return Response.json({ pages: [page] });
    }
    if (url.endsWith("/batch")) {
      requests = JSON.parse(init.body).requests;
      return Response.json({});
    }
    return new Response("", { status: 404 });
  });
  try {
    const request = new Request("https://example.test", {
      method: "POST",
      headers: { "X-Ingest-Secret": "s" },
      body: JSON.stringify({ id: page.id, type: "page" }),
    });
    const response = await handleIngest(request, pageEnv);
    assert.equal(response.status, 200);
    return { requests, ghostUrl, upserts, body: await response.json() };
  } finally {
    fetchMock.mock.restore();
  }
}

test("the About page is indexed in Algolia only, marked as a page", async () => {
  const { requests, ghostUrl, upserts, body } = await ingestPage({
    id: "page-about", slug: "about", title: "About", url: "https://hoeijmakers.net/about/", html: "<p>Rob Hoeijmakers.</p>",
  });
  assert.match(ghostUrl, /\/ghost\/api\/content\/pages\/page-about\//);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].action, "updateObject");
  assert.equal(requests[0].body.objectID, "page-about");
  assert.equal(requests[0].body.type, "page");
  assert.equal(upserts.length, 0, "pages never go to Vectorize");
  assert.equal(body.chunks, 0);
});

test("a page that is not on the list is not indexed", async () => {
  const { requests, body } = await ingestPage({ id: "page-x", slug: "colofon-disclaimer", title: "Colofon", html: "<p>x</p>" });
  assert.equal(body.skipped, true);
  assert.ok(requests.every((r) => r.action === "deleteObject"));
});

test("page webhooks resolve like post webhooks, with their kind", async () => {
  const { resolveWebhookAction } = await import("../src/write.js");
  assert.deepEqual(resolveWebhookAction({ page: { current: { id: "p1", status: "published" }, previous: {} } }), { action: "upsert", id: "p1", kind: "page" });
  assert.deepEqual(resolveWebhookAction({ page: { current: {}, previous: { id: "p1" } } }), { action: "remove", id: "p1", kind: "page" });
  assert.deepEqual(resolveWebhookAction({ post: { current: { id: "a1", status: "draft" }, previous: {} } }), { action: "remove", id: "a1", kind: "post" });
});
