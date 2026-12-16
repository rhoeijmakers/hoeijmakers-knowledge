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
