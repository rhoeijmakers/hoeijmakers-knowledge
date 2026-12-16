// src/index.js
//
// Thin router. All actual logic lives in read.js (search/mcp), write.js
// (webhook/ingest/delete), and indexnow.js (IndexNow submission) — this file
// only dispatches by method+path and applies CORS uniformly, so none of them
// need to know about that concern.

import { handleSearch, handleMcp } from "./read.js";
import { handleWebhook, handleIngest, handleDelete } from "./write.js";
import { handleIndexNowKey, handleIndexNowWebhook } from "./indexnow.js";
import { documentationPage } from "./documentation.js";
import { recordProtocolRequest } from "./usage-events.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, MCP-Protocol-Version, Mcp-Method, Mcp-Name, X-Ingest-Secret, X-Ghost-Signature",
};

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, { status: response.status, headers });
}

function notFound() {
  return new Response(JSON.stringify({ error: "Not found" }), {
    status: 404,
    headers: { "Content-Type": "application/json" },
  });
}

function info() {
  return new Response(
    [
      "Hoeijmakers Knowledge",
      "Published by Rob Hoeijmakers — https://hoeijmakers.net",
      "Documentation: https://search.hoeijmakers.net/docs",
      "",
      "GET  /search?q=your+question[&top=5]",
      "     Returns relevant posts from hoeijmakers.net as plain text",
      "",
      "POST /mcp",
      "     Public MCP endpoint (search_blog, about_server, about_author, browse_articles, fetch_article, list_tags, about_collection)",
      "",
      "POST /webhooks/ghost",
      "     Ghost push webhook — indexes on publish/unpublish/delete",
      "",
      "POST /ingest  { id }   (X-Ingest-Secret required)",
      "POST /delete  { id }   (X-Ingest-Secret required)",
      "",
      "GET  /indexNow/<key>.txt",
      "     IndexNow verification key",
      "",
      "POST /indexNow/webhook/<secret>",
      "     Ghost push webhook — submits published/updated URLs to IndexNow",
    ].join("\n"),
    { headers: { "Content-Type": "text/plain" } },
  );
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/mcp") {
      const origin = request.headers.get("Origin");
      const allowedOrigins = new Set([
        "https://search.hoeijmakers.net",
        "https://hoeijmakers-search.rob-hoeijmakers.workers.dev",
        "https://hoeijmakers.net",
        "https://chatgpt.com",
        "https://chat.openai.com",
        "https://claude.ai",
      ]);
      if (origin && !allowedOrigins.has(origin)) {
        recordProtocolRequest(env, request, "http/forbidden", "error");
        return new Response("Forbidden Origin", { status: 403 });
      }
      if (request.method === "GET") {
        recordProtocolRequest(env, request, "http/get", "error");
        return withCors(new Response(null, { status: 405, headers: { Allow: "POST" } }));
      }
    }

    if (request.method === "OPTIONS") {
      if (url.pathname === "/mcp") recordProtocolRequest(env, request, "http/options", "ok");
      return new Response(null, { headers: CORS_HEADERS });
    }

    if (request.method === "GET" && url.pathname === "/search") {
      return withCors(await handleSearch(request, env));
    }

    if (request.method === "GET" && url.pathname === "/docs") {
      return withCors(documentationPage());
    }

    if (request.method === "POST" && url.pathname === "/mcp") {
      return withCors(await handleMcp(request, env));
    }

    if (url.pathname === "/webhooks/ghost") {
      return withCors(await handleWebhook(request, env, ctx));
    }

    if (url.pathname === "/ingest") {
      return withCors(await handleIngest(request, env));
    }

    if (url.pathname === "/delete") {
      return withCors(await handleDelete(request, env));
    }

    const indexNowWebhookMatch = url.pathname.match(/^\/indexNow\/webhook\/([^/]+)$/);
    if (indexNowWebhookMatch) {
      return withCors(await handleIndexNowWebhook(request, env, ctx, indexNowWebhookMatch[1]));
    }

    const indexNowKeyMatch = url.pathname.match(/^\/indexNow\/([^/]+)$/);
    if (request.method === "GET" && indexNowKeyMatch) {
      return withCors(await handleIndexNowKey(request, env, indexNowKeyMatch[1]));
    }

    if (request.method === "GET" && url.pathname === "/") {
      return withCors(info());
    }

    return withCors(notFound());
  },
};
