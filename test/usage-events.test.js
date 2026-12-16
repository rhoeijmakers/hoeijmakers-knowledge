// Pins the event layout described in docs/USAGE-EVENTS.md. The private dashboard reads rows by
// position, so a failure here means the contract changed: update the document and the dashboard too.
import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { recordArticleResults, recordProtocolRequest, recordToolCall } from "../src/usage-events.js";

function capture() {
  const points = [];
  return { points, env: { MCP_USAGE: { writeDataPoint: (point) => points.push(point) } } };
}

function fakeRequest() {
  const request = new Request("https://search.hoeijmakers.net/mcp?source=claude", {
    method: "POST",
    headers: { "CF-Connecting-IP": "203.0.113.4", "User-Agent": "test-agent/1.0", Origin: "https://example.com" },
  });
  Object.defineProperty(request, "cf", { value: {
    country: "NL", city: "Amsterdam", region: "North Holland", regionCode: "NH", timezone: "Europe/Amsterdam",
    colo: "AMS", asOrganization: "Example Net", asn: 64500, latitude: "52.37", longitude: "4.89",
  } });
  return request;
}

const requestBlobs = ["203.0.113.4", "test-agent/1.0", "https://example.com", "Amsterdam", "North Holland", "NH", "Europe/Amsterdam", "AMS", "Example Net", "POST", "/mcp"];
const networkDoubles = [64500, 52.37, 4.89];

test("a tool call writes the documented index, blobs and doubles", () => {
  const { points, env } = capture();
  recordToolCall(env, "search_blog", "ok", 3, 120, fakeRequest(), "article:Title", "a search", "semantic-only");
  assert.deepEqual(points, [{
    indexes: ["tool"],
    blobs: ["search_blog", "ok", "Claude (owned)", "NL", "article:Title", "a search", "", ...requestBlobs, "semantic-only", ""],
    doubles: [3, 120, ...networkDoubles],
  }]);
});

test("returned articles write one row with every URL and title, in order", () => {
  const { points, env } = capture();
  recordArticleResults(env, fakeRequest(), "search_blog", [
    { title: "A title", url: "https://hoeijmakers.net/a/?x=1#y" },
    { title: "Off site", url: "https://example.com/x/" },
    { title: "B\ttitle", url: "https://hoeijmakers.net/b/" },
  ], "a search");
  assert.deepEqual(points, [{
    indexes: ["article"],
    blobs: ["article_results", "search_blog", "Claude (owned)", "NL", "A title", "a search", "https://hoeijmakers.net/a/", ...requestBlobs, "",
      "https://hoeijmakers.net/a/\tA title\nhttps://hoeijmakers.net/b/\tB title"],
    doubles: [2, 0, ...networkDoubles],
  }]);
});

test("a long result list stays under the cap and drops whole lines", async () => {
  const { articleList, ARTICLE_LIST_MAX } = await import("../src/usage-events.js");
  const many = Array.from({ length: 100 }, (_, i) => ({ title: "T".repeat(150), url: `https://hoeijmakers.net/article-${i}/` }));
  const list = articleList(many);
  assert.ok(list.length <= ARTICLE_LIST_MAX);
  assert.ok(list.split("\n").every((line) => /^https:\/\/hoeijmakers\.net\/article-\d+\/\tT{150}$/.test(line)));
  const { points, env } = capture();
  recordArticleResults(env, fakeRequest(), "browse_articles", [{ title: "x", url: "https://example.com/" }]);
  assert.equal(points.length, 0, "nothing is written when no article qualifies");
});

test("a protocol request writes the same layout, with unknown actions grouped", () => {
  const { points, env } = capture();
  recordProtocolRequest(env, fakeRequest(), "made/up", "error", 5, "why");
  assert.deepEqual(points, [{
    indexes: ["protocol"],
    blobs: ["other/invalid", "error", "Claude (owned)", "NL", "", "", "", ...requestBlobs, "why", ""],
    doubles: [0, 5, ...networkDoubles],
  }]);
});

const origin = "https://search.hoeijmakers.net";

test("tool and protocol events include request metadata without secrets", async () => {
  const events = [];
  const env = { MCP_USAGE: { writeDataPoint: (event) => events.push(event) } };
  const post = (body) => worker.fetch(new Request(`${origin}/mcp`, {
    method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "Claude/1.0" }, body: JSON.stringify(body),
  }), env, {});
  await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  await post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "about_server", arguments: {} } });
  await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "search_blog", arguments: { query: "x" } } });
  assert.deepEqual(events.map((event) => event.blobs[0]), ["tools/list", "about_server", "search_blog"]);
  assert.equal(events[0].blobs[2], "Claude");
  assert.equal(events[2].blobs[5], "x");
  assert.ok(JSON.stringify(events).includes("Claude/1.0"));
  const request = new Request(`${origin}/mcp`, { headers: { "User-Agent": "private-agent", "CF-Connecting-IP": "1.2.3.4", "Authorization": "Bearer do-not-store" } });
  Object.defineProperty(request, "cf", { value: { connectingIP: "1.2.3.4", country: "NL", city: "Amsterdam", region: "North Holland", colo: "AMS", asn: 64500, asOrganization: "Example Network" } });
  recordToolCall(env, "search_blog", "ok", 2, 20, request, "article:Public title", "private <question>");
  assert.deepEqual(events[3].blobs.slice(0, 7), ["search_blog", "ok", "Other / unknown", "NL", "article:Public title", "private <question>", ""]);
  assert.equal(events[3].blobs[7], "1.2.3.4");
  assert.equal(events[3].blobs[8], "private-agent");
  assert.equal(events[3].blobs[10], "Amsterdam");
  assert.equal(events[3].blobs[11], "North Holland");
  assert.equal(events[3].blobs[15], "Example Network");
  assert.equal(events[3].doubles[2], 64500);
  assert.equal(events[3].doubles[3], 0);
  assert.equal(events[3].doubles[4], 0);
  assert.equal(events[3].blobs[16], "GET");
  assert.equal(events[3].blobs[17], "/mcp");
  assert.doesNotMatch(JSON.stringify(events[3]), /do-not-store/);
  recordToolCall(env, "about_server", "ok", 0, 0, new Request(`${origin}/mcp`, { headers: { "User-Agent": "SentinelOracle/0.1" } }));
  assert.equal(events[4].blobs[2], "Monitor · SentinelOracle");
  recordToolCall(env, "search_blog", "ok", 1, 10, new Request(`${origin}/mcp?source=chatgpt_business`, { headers: { "User-Agent": "node" } }));
  assert.equal(events[5].blobs[2], "ChatGPT Business");
  assert.ok(!JSON.stringify(events[5]).includes("source=chatgpt_business"));
  recordToolCall(env, "search_blog", "ok", 1, 10, new Request(`${origin}/mcp?source=claude`, { headers: { "User-Agent": "SentinelOracle/0.1" } }));
  assert.equal(events[6].blobs[2], "Monitor · SentinelOracle");
  recordToolCall(env, "search_blog", "ok", 1, 10, new Request(`${origin}/mcp?source=chatgpt_plus`, { headers: { "User-Agent": "node" } }));
  assert.equal(events[7].blobs[2], "ChatGPT Plus");
  assert.ok(!JSON.stringify(events[7]).includes("source=chatgpt_plus"));
  recordToolCall(env, "search_blog", "ok", 1, 10, new Request(`${origin}/mcp?source=claude`, { headers: { "User-Agent": "node" } }));
  assert.equal(events[8].blobs[2], "Claude (owned)");
});
test("search result appearances keep the search term", () => {
  const events = [];
  const env = { MCP_USAGE: { writeDataPoint: (event) => events.push(event) } };
  recordArticleResults(env, new Request(`${origin}/mcp`), "search_blog", [{ title: "A", url: "https://hoeijmakers.net/a/" }], "my question");
  assert.equal(events[0].blobs[5], "my question");
});

test("the dashboard is no longer served here", async () => {
  assert.equal((await worker.fetch(new Request(`${origin}/usage`), {}, {})).status, 404);
});
