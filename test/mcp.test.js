import test, { mock } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { searchBlog } from "../src/read.js";

const endpoint = "https://search.hoeijmakers.net/mcp";

function post(message, headers = {}) {
  return new Request(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(message),
  });
}

async function call(message, headers = {}, env = {}) {
  return worker.fetch(post(message, headers), env, {});
}

function modernMessage(method, params = {}, id = 1, version = "2026-07-28") {
  return {
    jsonrpc: "2.0",
    id,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientCapabilities": {},
        "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
      },
    },
  };
}

function modernHeaders(method, name, version = "2026-07-28") {
  return {
    "MCP-Protocol-Version": version,
    "Mcp-Method": method,
    ...(name ? { "Mcp-Name": name } : {}),
  };
}

test("negotiates Streamable HTTP revisions and advertises the public article collection", async () => {
  for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
    const response = await call({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result.protocolVersion, version);
    assert.deepEqual(result.capabilities, { tools: {} });
    assert.equal(result.serverInfo.name, "Hoeijmakers Knowledge");
    assert.equal(result.serverInfo.websiteUrl, "https://hoeijmakers.net");
    assert.match(result.instructions, /search_blog/);
    assert.match(result.instructions, /publisher's Markdown URL/);
  }
});

test("keeps the existing ChatGPT handshake and tool name", async () => {
  const initialization = await call({
    jsonrpc: "2.0",
    id: "legacy",
    method: "initialize",
    params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "ChatGPT", version: "1" } },
  });
  assert.equal((await initialization.json()).result.protocolVersion, "2024-11-05");

  const ready = await call({ jsonrpc: "2.0", method: "notifications/initialized" });
  assert.equal(ready.status, 202);
  assert.equal(await ready.text(), "");

  const listed = await call({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  const tools = (await listed.json()).result.tools;
  assert.equal(tools.length, 7);
  assert.equal(tools[0].name, "search_blog");
  assert.equal(tools[1].name, "about_server");
  assert.equal(tools[2].name, "browse_articles");
  assert.equal(tools[3].name, "fetch_article");
  assert.equal(tools[4].name, "list_tags");
  assert.equal(tools[5].name, "about_author");
  assert.equal(tools[6].name, "about_collection");
  assert.match(tools[0].description, /publisher's Markdown URL/);
  assert.equal(tools[0].annotations.readOnlyHint, true);
  assert.equal(tools[0].annotations.destructiveHint, false);
  assert.equal(tools[0].annotations.openWorldHint, true);
  assert.match(tools[0].description, /Rob Hoeijmakers/);
});

test("returns protocol status codes and rejects cross-site browser origins", async () => {
  const get = await worker.fetch(new Request(endpoint, { headers: { Accept: "text/event-stream" } }), {}, {});
  assert.equal(get.status, 405);
  assert.equal(get.headers.get("Allow"), "POST");

  const invalidOrigin = await call(
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { Origin: "https://unrelated.example" },
  );
  assert.equal(invalidOrigin.status, 403);

  for (const origin of ["https://chatgpt.com", "https://claude.ai"]) {
    const allowed = await call(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { Origin: origin },
    );
    assert.equal(allowed.status, 200, origin);
  }

  const modernProbe = await call(
    { jsonrpc: "2.0", id: 2, method: "server/discover" },
    { "MCP-Protocol-Version": "2026-07-28" },
  );
  assert.equal(modernProbe.status, 400);

  const ping = await call({ jsonrpc: "2.0", id: 3, method: "ping" });
  assert.deepEqual((await ping.json()).result, {});
});

test("modern discovery and tool listing carry required metadata", async () => {
  const discovered = await call(
    modernMessage("server/discover"),
    modernHeaders("server/discover"),
  );
  assert.equal(discovered.status, 200);
  const discovery = (await discovered.json()).result;
  assert.equal(discovery.resultType, "complete");
  assert.deepEqual(discovery.capabilities, { tools: {} });
  assert.ok(discovery.supportedVersions.includes("2026-07-28"));
  assert.equal(discovery._meta["io.modelcontextprotocol/serverInfo"].name, "Hoeijmakers Knowledge");

  const listed = await call(modernMessage("tools/list"), modernHeaders("tools/list"));
  assert.equal(listed.status, 200);
  const result = (await listed.json()).result;
  assert.equal(result.resultType, "complete");
  assert.equal(result.tools[0].name, "search_blog");
  assert.equal(result.tools[0].annotations.readOnlyHint, true);
  assert.equal(result.tools[0].annotations.destructiveHint, false);
  assert.equal(result.tools[0].annotations.openWorldHint, true);
  assert.equal(result.tools[1].name, "about_server");
  assert.equal(result.tools[1].annotations.readOnlyHint, true);
  assert.equal(result.tools[2].name, "browse_articles");
  assert.equal(result.tools[3].name, "fetch_article");
  assert.equal(result.tools[4].name, "list_tags");
  assert.equal(result.tools[5].name, "about_author");
  assert.equal(result.tools[6].name, "about_collection");
  assert.match(discovery.instructions, /publisher's Markdown URL/);
});

test("about_server identifies the service and uses active Worker version metadata", async () => {
  const env = { CF_VERSION_METADATA: { id: "version-123", tag: "release", timestamp: "2026-12-08T19:30:00.000Z" } };
  const initialized = await call({
    jsonrpc: "2.0", id: 11, method: "initialize",
    params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  }, {}, env);
  assert.equal((await initialized.json()).result.serverInfo.version, "version-123");

  for (const modern of [false, true]) {
    const response = modern
      ? await call(modernMessage("tools/call", { name: "about_server", arguments: {} }, 12), modernHeaders("tools/call", "about_server"), env)
      : await call({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { name: "about_server", arguments: {} } }, {}, env);
    assert.equal(response.status, 200);
    const result = (await response.json()).result;
    assert.equal(result.structuredContent.identity.name, "Hoeijmakers Knowledge");
    assert.equal(result.structuredContent.identity.endpoint, endpoint);
    assert.equal(result.structuredContent.corpus.browseSource, "Ghost Content API");
    assert.match(result.structuredContent.corpus.indexMaintenance, /automatically synchronised with Ghost via publication webhooks/);
    assert.deepEqual(result.structuredContent.capabilities.map((item) => item.tool),
      ["search_blog", "about_server", "about_author", "browse_articles", "fetch_article", "list_tags", "about_collection"]);
    assert.match(result.structuredContent.retrieval.completeArticles, /fetch_article/);
    assert.match(result.structuredContent.retrieval.completeArticles, /does not depend on either search index/);
    assert.match(result.structuredContent.retrieval.completeArticles, /removing the trailing slash from the canonical article URL and appending \.md/);
    assert.equal(result.structuredContent.release.versionId, "version-123");
    assert.equal(result.structuredContent.release.deploymentDate, "2026-12-08");
    assert.equal(result.structuredContent.access.authenticationRequired, false);
    assert.match(result.content[0].text, /Rob Hoeijmakers/);
    if (modern) assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].version, "version-123");
  }
});

test("about_author returns sourced biography separately from service metadata and records usage", async () => {
  const events = [];
  const env = { MCP_USAGE: { writeDataPoint: (event) => events.push(event) } };
  for (const modern of [false, true]) {
    const response = modern
      ? await call(modernMessage("tools/call", { name: "about_author", arguments: {} }, 13), modernHeaders("tools/call", "about_author"), env)
      : await call({ jsonrpc: "2.0", id: 13, method: "tools/call", params: { name: "about_author", arguments: {} } }, {}, env);
    assert.equal(response.status, 200);
    const result = (await response.json()).result;
    assert.equal(result.structuredContent.identity.name, "Rob Hoeijmakers");
    assert.match(result.structuredContent.biography, /Schmuki/);
    assert.ok(result.structuredContent.areasOfExpertise.includes("AI and digital strategy"));
    assert.ok(result.structuredContent.languages.some((item) => item.language === "Dutch"));
    assert.ok(result.structuredContent.publicProfiles.some((item) => item.name === "LinkedIn"));
    assert.match(result.structuredContent.attribution.guidance, /original article URL/);
    assert.ok(result.structuredContent.sources.every((item) => item.url.startsWith("https://") && item.verifiedOn));
    assert.equal(result.structuredContent.release, undefined);
    assert.equal(events.at(-1).blobs[0], "about_author");
    assert.equal(events.at(-1).blobs[1], "ok");
    assert.match(result.content[0].text, /Rob Hoeijmakers/);
  }
  assert.equal(events.length, 2);
});

test("public documentation is served as HTML without changing the MCP GET response", async () => {
  const response = await worker.fetch(new Request("https://search.hoeijmakers.net/docs"), {}, {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type"), /text\/html/);
  const html = await response.text();
  assert.match(html, /Hoeijmakers Knowledge/);
  assert.match(html, /https:\/\/search.hoeijmakers.net\/mcp/);
  assert.match(html, /<h3>Claude<\/h3>/);
  assert.match(html, /<h3>ChatGPT<\/h3>/);
  assert.match(html, /<h3>Microsoft Copilot<\/h3>/);
  assert.match(html, /cannot add an MCP server/);
  assert.match(html, /https:\/\/search.hoeijmakers.net\/search\?q=/);
  assert.match(html, /excerpts/);
  assert.match(html, /about_author/);
  assert.match(html, /about_collection/);
  assert.match(html, /publisher Markdown URL/);
  assert.match(html, /https:\/\/hoeijmakers\.net\/example-post\.md/);
  assert.match(html, /No alternate-link discovery or special Accept header is required/);
  assert.match(html, /automatically synchronised with Ghost via publication webhooks/);
});

test("modern requests reject mismatched headers, unsupported versions, and missing metadata", async () => {
  const mismatch = await call(
    modernMessage("tools/call", { name: "search_blog", arguments: { query: "test" } }),
    modernHeaders("tools/call", "different_tool"),
  );
  assert.equal(mismatch.status, 400);
  assert.equal((await mismatch.json()).error.code, -32020);

  const unsupported = await call(
    modernMessage("server/discover", {}, 2, "2030-01-01"),
    modernHeaders("server/discover", null, "2030-01-01"),
  );
  assert.equal(unsupported.status, 400);
  const unsupportedError = (await unsupported.json()).error;
  assert.equal(unsupportedError.code, -32022);
  assert.ok(unsupportedError.data.supported.includes("2026-07-28"));

  const missingCapabilities = modernMessage("tools/list", {}, 3);
  delete missingCapabilities.params._meta["io.modelcontextprotocol/clientCapabilities"];
  const malformed = await call(missingCapabilities, modernHeaders("tools/list"));
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, -32602);

  const unknown = await call(modernMessage("ping", {}, 4), modernHeaders("ping"));
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.json()).error.code, -32601);
});

test("search_blog still fuses Algolia and Vectorize results", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () =>
    Response.json({
      hits: [{
        objectID: "post-1",
        title: "A public article",
        url: "https://hoeijmakers.net/public-article/",
        slug: "public-article",
        tags: ["AI"],
        publishedAt: "2026-01-02T00:00:00Z",
        _snippetResult: { content: { value: "A <mark>matched</mark> phrase" } },
      }, {
        // Second record of the same long post: must not become a second result.
        objectID: "post-1#1",
        postId: "post-1",
        title: "A public article",
        url: "https://hoeijmakers.net/public-article/",
      }],
    }),
  );
  try {
    const events = [];
    const env = {
      MCP_USAGE: { writeDataPoint: (event) => events.push(event) },
      ALGOLIA_APP_ID: "test",
      ALGOLIA_SEARCH_KEY: "test",
      ALGOLIA_INDEX: "hoeijmakers",
      AI: { run: async () => ({ data: [[0.1, 0.2]] }) },
      VECTORIZE: { query: async () => ({ matches: [{
        id: "post-1#0",
        score: 0.9,
        metadata: {
          title: "A public article",
          url: "https://hoeijmakers.net/public-article/",
          text: "A semantic passage from the article.",
        },
      }] }) },
    };
    const response = await call({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "search_blog", arguments: { query: "public article", top: 5 } },
    }, {}, env);
    assert.equal(response.status, 200);
    const body = await response.json();
    const text = body.result.content[0].text;
    assert.match(text, /https:\/\/hoeijmakers.net\/public-article\//);
    assert.match(text, /Match: algolia\+vectorize/);
    assert.match(text, /A semantic passage from the article/);
    assert.equal(fetchMock.mock.calls.length, 1);

    const modern = await call(
      modernMessage("tools/call", { name: "search_blog", arguments: { query: "public article", top: 5 } }, 5),
      modernHeaders("tools/call", "search_blog"),
      env,
    );
    assert.equal(modern.status, 200);
    const modernResult = (await modern.json()).result;
    assert.equal(modernResult.resultType, "complete");
    assert.match(modernResult.content[0].text, /Match: algolia\+vectorize/);
    assert.equal(fetchMock.mock.calls.length, 2);
    // One row per search call (two calls here), each listing the one result.
    const resultRows = events.filter((event) => event.blobs[0] === "article_results");
    assert.equal(resultRows.length, 2);
    assert.ok(resultRows.every((event) => event.blobs[6] === "https://hoeijmakers.net/public-article/" && event.doubles[0] === 1));
    assert.match(resultRows[0].blobs[19], /^https:\/\/hoeijmakers\.net\/public-article\/\t/);
  } finally {
    fetchMock.mock.restore();
  }
});

test("browse_articles applies date and tag filters before pagination", async () => {
  const requests = [];
  const fetchMock = mock.method(globalThis, "fetch", async (input) => {
    requests.push(new URL(input));
    return Response.json({
      posts: [{ id: "post-1", slug: "example", title: "Example", url: "https://hoeijmakers.net/example/",
        excerpt: "Summary", published_at: "2026-03-01T10:00:00.000Z", updated_at: "2026-03-02T10:00:00.000Z",
        tags: [{ name: "Artificial intelligence", slug: "artificial-intelligence", visibility: "public" },
          { name: "#Editorial", slug: "hash-editorial", visibility: "internal" }] }],
      meta: { pagination: { page: 2, limit: 10, total: 25, pages: 3, next: 3, prev: 1 } },
    });
  });
  try {
    const args = { from: "2026-01-01", to: "2026-12-31", tag: "artificial-intelligence", order: "oldest", page: 2, limit: 10 };
    const events = [];
    for (const modern of [false, true]) {
      const message = modern
        ? modernMessage("tools/call", { name: "browse_articles", arguments: args })
        : { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browse_articles", arguments: args } };
      const response = await call(message, modern ? modernHeaders("tools/call", "browse_articles") : {}, { GHOST_API_KEY: "test-key", MCP_USAGE: { writeDataPoint: (event) => events.push(event) } });
      assert.equal(response.status, 200);
      const result = (await response.json()).result;
      assert.equal(result.structuredContent.articles[0].tags[0].slug, "artificial-intelligence");
      assert.equal(result.structuredContent.articles[0].tags.length, 1);
      assert.equal(result.structuredContent.pagination.total, 25);
      assert.equal(result.structuredContent.source, "Ghost published posts");
    }
    assert.equal(requests.length, 2);
    assert.equal(events.length, 4);
    assert.match(events[0].blobs[4], /tag: artificial-intelligence · vanaf 2026-01-01 · t\/m 2026-12-31 · oudste eerst · pagina 2/);
    assert.equal(events[1].blobs[0], "article_results");
    assert.equal(events[1].blobs[6], "https://hoeijmakers.net/example/");
    for (const url of requests) {
      assert.equal(url.pathname, "/ghost/api/content/posts/");
      assert.equal(url.searchParams.get("filter"), "published_at:>='2026-01-01 00:00:00'+published_at:<'2027-01-01 00:00:00'+tag:artificial-intelligence");
      assert.equal(url.searchParams.get("order"), "published_at asc");
      assert.equal(url.searchParams.get("include"), "tags");
      assert.equal(url.searchParams.get("page"), "2");
    }
  } finally {
    fetchMock.mock.restore();
  }
});

test("browse_articles rejects invalid filters before calling Ghost", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected fetch"); });
  try {
    for (const args of [
      { from: "2026-02-30" }, { from: "2027-01-01", to: "2026-01-01" },
      { tag: "ai+featured:true" }, { page: 0 }, { limit: 51 }, { order: "random" },
    ]) {
      const response = await call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browse_articles", arguments: args } }, {}, { GHOST_API_KEY: "test-key" });
      assert.equal((await response.json()).result.isError, true);
    }
    assert.equal(fetchMock.mock.calls.length, 0);
  } finally {
    fetchMock.mock.restore();
  }
});

test("list_tags returns public tags and article counts with pagination", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    assert.equal(url.pathname, "/ghost/api/content/tags/");
    assert.equal(url.searchParams.get("include"), "count.posts");
    assert.equal(url.searchParams.get("filter"), "visibility:public");
    assert.equal(url.searchParams.get("limit"), "25");
    return Response.json({ tags: [{ slug: "ai", name: "AI", url: "https://hoeijmakers.net/tag/ai/", count: { posts: 12 } }],
      meta: { pagination: { page: 1, limit: 25, total: 1, pages: 1, next: null, prev: null } } });
  });
  try {
    const response = await call(modernMessage("tools/call", { name: "list_tags", arguments: { limit: 25 } }),
      modernHeaders("tools/call", "list_tags"), { GHOST_API_KEY: "test-key" });
    const result = (await response.json()).result;
    assert.equal(result.structuredContent.tags[0].articleCount, 12);
    assert.equal(result.structuredContent.tags[0].slug, "ai");
    assert.equal(fetchMock.mock.calls.length, 1);
  } finally {
    fetchMock.mock.restore();
  }
});

test("author searches return the canonical About page through MCP and GET search", async () => {
  const events = [];
  const env = { MCP_USAGE: { writeDataPoint: (event) => events.push(event) } };
  const response = await call({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "search_blog", arguments: { query: "About the author?", top: 1 } },
  }, {}, env);
  assert.equal(response.status, 200);
  const { result } = await response.json();
  assert.match(result.content[0].text, /Official author profile: About Rob Hoeijmakers/);
  assert.match(result.content[0].text, /https:\/\/hoeijmakers.net\/about\//);
  assert.ok(events.some((event) => event.blobs[0] === "search_blog"));
  assert.ok(events.every((event) => event.blobs[0] !== "article_results"));

  const url = new URL("/search", endpoint);
  url.searchParams.set("q", "Who is Rob Hoeijmakers?");
  const page = await worker.fetch(new Request(url), env, {});
  assert.equal(page.status, 200);
  assert.equal(await page.text(), result.content[0].text);
});

test("about_collection returns editorial context and bounded Ghost metadata on both protocols", async () => {
  const events = [];
  const env = {
    GHOST_API_KEY: "test-key",
    MCP_USAGE: { writeDataPoint: (event) => events.push(event) },
  };
  const fetchMock = mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    if (url.pathname.endsWith("/tags/")) {
      assert.equal(url.searchParams.get("limit"), "5");
      assert.equal(url.searchParams.get("order"), "count.posts desc");
      assert.equal(url.searchParams.get("filter"), "visibility:public");
      return Response.json({ tags: [{ name: "R&D", slug: "research", count: { posts: 7 } }] });
    }
    assert.equal(url.searchParams.get("limit"), "1");
    assert.equal(url.searchParams.get("fields"), "published_at");
    const oldest = url.searchParams.get("order") === "published_at asc";
    return Response.json({
      posts: [{ published_at: oldest ? "2021-01-02T00:00:00Z" : "2026-12-10T00:00:00Z" }],
      meta: { pagination: { total: 40 } },
    });
  });
  const params = { name: "about_collection", arguments: {} };
  try {
    for (const modern of [false, true]) {
      const response = modern
        ? await call(modernMessage("tools/call", params), modernHeaders("tools/call", params.name), env)
        : await call({ jsonrpc: "2.0", id: 21, method: "tools/call", params }, {}, env);
      assert.equal(response.status, 200);
      const { result } = await response.json();
      const details = result.structuredContent;
      assert.deepEqual(JSON.parse(result.content[0].text), details);
      assert.match(details.editorialStatement, /developing body of thought/);
      assert.equal(details.canonicalWebsite, "https://hoeijmakers.net/");
      assert.equal(details.metadata.status, "available");
      assert.equal(details.metadata.publishedArticleCount, 40);
      assert.deepEqual(details.metadata.publicationDateRange, {
        oldest: "2021-01-02T00:00:00Z", newest: "2026-12-10T00:00:00Z",
      });
      assert.equal(details.metadata.principalTags[0].articleCount, 7);
    }
    assert.equal(fetchMock.mock.calls.length, 6);
    assert.equal(events.filter((event) => event.blobs[0] === params.name).length, 2);

    const unavailable = await call({ jsonrpc: "2.0", id: 22, method: "tools/call", params });
    const { result } = await unavailable.json();
    assert.match(result.structuredContent.editorialStatement, /independently published/);
    assert.equal(result.structuredContent.metadata.status, "unavailable");
    assert.equal(result.structuredContent.metadata.publishedArticleCount, null);
  } finally {
    fetchMock.mock.restore();
  }
});

test("an author lookup returns only the profile, without searching the indexes", async () => {
  const mockFetch = mock.method(globalThis, "fetch", async () => Response.json({
    hits: [
      {
        objectID: "post-1", title: "First result", url: "https://hoeijmakers.net/first/",
        _snippetResult: { content: { value: "A <em>plain</em> <mark>snippet</mark>." } },
      },
      { objectID: "post-2", title: "Second result", url: "https://hoeijmakers.net/second/" },
    ],
  }));
  const events = [];
  const env = {
    ALGOLIA_APP_ID: "test", ALGOLIA_SEARCH_KEY: "test",
    MCP_USAGE: { writeDataPoint: (event) => events.push(event) },
  };
  const search = async (query) => {
    const response = await call({
      jsonrpc: "2.0", id: 22, method: "tools/call",
      params: { name: "search_blog", arguments: { query, top: 2 } },
    }, {}, env);
    return (await response.json()).result.content[0].text;
  };
  try {
    const profile = await search("About the author Rob Hoeijmakers");
    assert.match(profile, /^Official author profile: About Rob Hoeijmakers/);
    assert.doesNotMatch(profile, /Search results for|First result/);
    assert.equal(mockFetch.mock.callCount(), 0);
    assert.equal(events.filter((event) => event.blobs[0] === "article_results").length, 0);

    // A bare name search is a brand search: the profile, not articles that mention the name.
    for (const brand of ["Hoeijmakers", "hoeijmakers.net", "Rob Hoeijmakers"]) {
      assert.match(await search(brand), /^Official author profile: About Rob Hoeijmakers/, brand);
    }
    assert.equal(mockFetch.mock.callCount(), 0);

    const topical = await search("Articles by Rob Hoeijmakers about AI");
    assert.doesNotMatch(topical, /Official author profile/);
    assert.match(topical, /Found 2 closest match\(es\)/);
    assert.match(topical, /A plain snippet\./);
    assert.doesNotMatch(topical, /<\/?(?:em|mark)>/);
  } finally {
    mockFetch.mock.restore();
  }
});


test("fetch_article returns full published HTML directly from Ghost", async () => {
  const mockFetch = mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(input);
    assert.equal(url.pathname, "/ghost/api/content/posts/slug/example-post/");
    assert.equal(url.searchParams.get("key"), "test-key");
    assert.match(url.searchParams.get("fields"), /html/);
    return Response.json({ posts: [{
      id: "post-1", slug: "example-post", title: "Example article",
      url: "https://hoeijmakers.net/example-post/", published_at: "2026-01-02T00:00:00Z",
      html: "<h1>Example article</h1><p>Complete article body.</p>",
      tags: [{ name: "Public tag", slug: "public-tag" }, { name: "#internal", slug: "internal" }],
    }] });
  });
  try {
    const response = await call({
      jsonrpc: "2.0", id: 33, method: "tools/call",
      params: { name: "fetch_article", arguments: { slug: "example-post" } },
    }, {}, { GHOST_API_KEY: "test-key" });
    const { result } = await response.json();
    assert.equal(result.structuredContent.slug, "example-post");
    assert.equal(result.structuredContent.url, "https://hoeijmakers.net/example-post/");
    assert.equal(result.structuredContent.content, "<h1>Example article</h1><p>Complete article body.</p>");
    assert.deepEqual(result.structuredContent.tags, [{ name: "Public tag", slug: "public-tag" }]);
    assert.match(result.content[0].text, /Complete article body/);
  } finally {
    mockFetch.mock.restore();
  }
});

test("keyword search falls back to partial matches only when nothing else is found", async () => {
  const bodies = [];
  const mockFetch = mock.method(globalThis, "fetch", async (_, { body }) => {
    const request = JSON.parse(body);
    bodies.push(request);
    const hits = request.removeWordsIfNoResults ? [{ objectID: "p1", title: "Partial" }] : [];
    return Response.json({ hits });
  });
  let matches = [];
  const env = {
    ALGOLIA_APP_ID: "test", ALGOLIA_SEARCH_KEY: "test",
    AI: { run: async () => { throw new Error("4006: daily free allocation used up"); } },
    VECTORIZE: { query: async () => ({ matches }) },
  };
  try {
    const results = await searchBlog("why are chips scarce", 5, env);
    assert.deepEqual(results.map((r) => r.title), ["Partial"]);
    assert.deepEqual(bodies.map((b) => b.removeWordsIfNoResults), [undefined, "allOptional"]);

    bodies.length = 0;
    env.AI.run = async () => ({ data: [[0.1]] });
    matches = [{ id: "p2#0", score: 0.9, metadata: { title: "Semantic" } }];
    const semantic = await searchBlog("why are chips scarce", 5, env);
    assert.deepEqual(semantic.map((r) => r.title), ["Semantic"]);
    assert.equal(bodies.length, 1);
  } finally {
    mockFetch.mock.restore();
  }
});

test("semantic search prefixes the query and stays within the Vectorize topK limit", async () => {
  const embedded = [];
  const topKs = [];
  const env = {
    AI: { run: async (_, { text }) => { embedded.push(...text); return { data: [[0.1, 0.2]] }; } },
    VECTORIZE: { query: async (_, { topK }) => { topKs.push(topK); return { matches: [] }; } },
  };
  for (const top of [5, 9, 10]) {
    await searchBlog("rubrics", top, env);
  }
  assert.deepEqual(topKs, [30, 50, 50]);
  assert.equal(embedded[0], "Represent this sentence for searching relevant passages: rubrics");
});

test("semantic-only results are labelled as neighbours, not confirmation", async () => {
  const events = [];
  const env = {
    MCP_USAGE: { writeDataPoint: (event) => events.push(event) },
    AI: { run: async () => ({ data: [[0.1, 0.2]] }) },
    VECTORIZE: { query: async () => ({ matches: [{
      id: "post-1#0", score: 0.7,
      metadata: { title: "EU AI Act", url: "https://hoeijmakers.net/eu-ai-act/", text: "Deadlines moved." },
    }] }) },
  };
  const response = await call({
    jsonrpc: "2.0", id: 40, method: "tools/call",
    params: { name: "search_blog", arguments: { query: "octopus agents in cheese warehouses" } },
  }, {}, env);
  const text = (await response.json()).result.content[0].text;
  assert.match(text, /Found 1 closest match\(es\)/);
  assert.match(text, /Note: no keyword match/);
  const call0 = events.find((event) => event.blobs[0] === "search_blog");
  assert.equal(call0.blobs[1], "ok");
  assert.equal(call0.blobs[18], "semantic-only");
});

test("results with a keyword match carry no semantic-only note", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => Response.json({
    hits: [{ objectID: "post-1", title: "EU AI Act", url: "https://hoeijmakers.net/eu-ai-act/" }],
  }));
  const events = [];
  const env = {
    MCP_USAGE: { writeDataPoint: (event) => events.push(event) },
    ALGOLIA_APP_ID: "test", ALGOLIA_SEARCH_KEY: "test",
  };
  try {
    const response = await call({
      jsonrpc: "2.0", id: 41, method: "tools/call",
      params: { name: "search_blog", arguments: { query: "EU AI Act" } },
    }, {}, env);
    const text = (await response.json()).result.content[0].text;
    assert.doesNotMatch(text, /no keyword match/);
    assert.equal(events.find((event) => event.blobs[0] === "search_blog").blobs[18], "");
  } finally {
    fetchMock.mock.restore();
  }
});

test("a search without a query records why it failed", async () => {
  const events = [];
  const env = { MCP_USAGE: { writeDataPoint: (event) => events.push(event) } };
  for (const [args, detail] of [[{}, "missing query"], [{ query: "ai" }, "query shorter than 3 characters"]]) {
    const response = await call({
      jsonrpc: "2.0", id: 42, method: "tools/call",
      params: { name: "search_blog", arguments: args },
    }, {}, env);
    assert.equal((await response.json()).result.isError, true);
    const event = events.at(-1);
    assert.deepEqual([event.blobs[0], event.blobs[1], event.blobs[18]], ["search_blog", "error", detail]);
  }
});

test("a rejected protocol request records status, error and version", async () => {
  const events = [];
  const env = { MCP_USAGE: { writeDataPoint: (event) => events.push(event) } };
  const response = await call(
    { jsonrpc: "2.0", id: 43, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { "MCP-Protocol-Version": "2026-07-28" },
    env,
  );
  assert.equal(response.status, 400);
  const body = await response.json();
  assert.ok(body.error, "client still receives the JSON-RPC error");
  const event = events.at(-1);
  assert.equal(event.blobs[0], "initialize");
  assert.equal(event.blobs[1], "error");
  assert.match(event.blobs[18], /^HTTP 400 · -?\d+ .+ · version 2026-07-28$/);
});

test("tool calls, article rows and protocol rows use separate sampling indexes", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => Response.json({
    hits: [
      { objectID: "post-1", title: "One", url: "https://hoeijmakers.net/one/" },
      { objectID: "post-2", title: "Two", url: "https://hoeijmakers.net/two/" },
    ],
  }));
  const events = [];
  const env = {
    MCP_USAGE: { writeDataPoint: (event) => events.push(event) },
    ALGOLIA_APP_ID: "test", ALGOLIA_SEARCH_KEY: "test",
  };
  try {
    await call({ jsonrpc: "2.0", id: 50, method: "tools/list" }, {}, env);
    await call({
      jsonrpc: "2.0", id: 51, method: "tools/call",
      params: { name: "search_blog", arguments: { query: "parallel search" } },
    }, {}, env);
    const index = (action) => events.filter((event) => event.blobs[0] === action).map((event) => event.indexes?.[0]);
    assert.deepEqual(index("tools/list"), ["protocol"]);
    assert.deepEqual(index("search_blog"), ["tool"]);
    assert.ok(index("article_results").length >= 1);
    assert.ok(index("article_results").every((value) => value === "article"));
  } finally {
    fetchMock.mock.restore();
  }
});

test("the MCP search skips indexed pages, which are meant for the website search box", async () => {
  const mockFetch = mock.method(globalThis, "fetch", async () => Response.json({
    hits: [
      { objectID: "page-about", postId: "page-about", type: "page", title: "About", url: "https://hoeijmakers.net/about/" },
      { objectID: "post-1", postId: "post-1", title: "An article", url: "https://hoeijmakers.net/an-article/" },
    ],
  }));
  try {
    const results = await searchBlog("strategy", 5, { ALGOLIA_APP_ID: "a", ALGOLIA_SEARCH_KEY: "k" });
    assert.deepEqual(results.map((r) => r.url), ["https://hoeijmakers.net/an-article/"]);
  } finally {
    mockFetch.mock.restore();
  }
});

test("search_blog without a usable query stays an error but points to browse_articles", async () => {
  const fetchMock = mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected fetch"); });
  try {
    for (const args of [{}, { query: "" }, { query: "ai" }]) {
      const response = await call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_blog", arguments: args } }, {}, {});
      const { result } = await response.json();
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /at least 3 characters/);
      assert.match(result.content[0].text, /browse_articles/);
      assert.match(result.content[0].text, /list_tags/);
    }
    assert.equal(fetchMock.mock.calls.length, 0, "no search runs without a query");
  } finally {
    fetchMock.mock.restore();
  }
});

test("fetch_article accepts the canonical URL, the .md URL or a slug with slashes", async () => {
  const { articleSlug } = await import("../src/discovery.js");
  for (const input of [
    "example-post", " example-post ", "/example-post/", "Example-Post",
    "https://hoeijmakers.net/example-post/", "https://www.hoeijmakers.net/example-post",
    "https://hoeijmakers.net/example-post.md", "http://hoeijmakers.net/example-post/?ref=x#top",
  ]) assert.equal(articleSlug(input), "example-post", input);
  for (const input of [
    "", "https://example.com/example-post/", "https://hoeijmakers.net/tag/ai/", "https://hoeijmakers.net/",
    "not a slug", 42, null, "../etc/passwd",
  ]) assert.equal(articleSlug(input), null, String(input));
});

test("fetch_article failures record why, and an unknown slug reads as not found", async () => {
  const events = [];
  const env = { GHOST_API_KEY: "test-key", MCP_USAGE: { writeDataPoint: (event) => events.push(event) } };
  const mockFetch = mock.method(globalThis, "fetch", async () => new Response("", { status: 404 }));
  try {
    const fetchSlug = async (slug) => (await (await call({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "fetch_article", arguments: { slug } } }, {}, env)).json()).result;
    const missing = await fetchSlug("https://hoeijmakers.net/no-such-post/");
    assert.equal(missing.isError, true);
    assert.match(missing.content[0].text, /No publicly published article was found/);
    assert.equal(new URL(mockFetch.mock.calls[0].arguments[0]).pathname, "/ghost/api/content/posts/slug/no-such-post/");
    const invalid = await fetchSlug("https://example.com/x/");
    assert.match(invalid.content[0].text, /or its hoeijmakers\.net URL/);
    const details = events.filter((e) => e.blobs[0] === "fetch_article").map((e) => [e.blobs[1], e.blobs[18]]);
    assert.deepEqual(details, [
      ["error", "No publicly published article was found for that slug."],
      ["error", "slug must be a published article slug (lowercase letters, digits, hyphens) or its hoeijmakers.net URL."],
    ]);
    assert.ok(events.every((e) => !e.blobs.some((b) => typeof b === "string" && b.includes("example.com"))), "the caller's input is not recorded");
  } finally {
    mockFetch.mock.restore();
  }
});
