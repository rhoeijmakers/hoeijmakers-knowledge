// src/read.js
//
// Read path: GET /search (JSON, for the theme widget once the cleanup
// session points it here instead of at Algolia directly) and POST /mcp
// (search and discovery tools, for MCP clients). Search is a thin formatter over
// the same searchBlog() — the query logic exists in exactly one place.
//
// Merge strategy
// --------------
// Algolia (lexical) and Vectorize (semantic, chunk-level) are queried in
// parallel and fused by Reciprocal Rank Fusion: score(post) = sum of
// 1/(60 + rank) over each ranked list the post appears in. Algolia's
// relevance score and Vectorize's cosine similarity aren't on comparable
// scales, so rank position — not raw score — is what gets combined. A post
// that ranks well in both lists outranks one that only matched on one axis.
// The fused score then gets a small boost for newer articles.
//
// Dedup key is post.id: an Algolia hit's objectID *is* the post id; a
// Vectorize chunk id is `{postId}#{n}`, so the prefix recovers it.
//
// Each backend call is independently wrapped — if Algolia isn't configured
// or errors, the merge silently proceeds on Vectorize alone, which is
// exactly today's live /mcp behavior. That's the fallback: not a kept-around
// second code path, but what this one code path already does when the
// Algolia secrets aren't set.

import { EMBEDDING_MODEL, PAGE_TYPE, QUERY_PREFIX, VECTORIZE_MAX_TOP_K } from "../lib/schema.js";
import { aboutAuthor, AUTHOR_PROFILE } from "./author.js";
import { ARTICLE_RETRIEVAL_GUIDANCE } from "./article-retrieval.js";
import { aboutCollection, browseArticles, fetchArticle, listTags } from "./discovery.js";
import { keywordCoverage, minKeywordCoverage, passesCoverage, queryTermCount, recencyBoost, recencyFactor, vectorizeMinScore } from "./relevance.js";
import { recordArticleResults, recordProtocolRequest, recordToolCall } from "./usage-events.js";

const DEFAULT_ALGOLIA_INDEX = "hoeijmakers";
const RRF_K = 60;
const DEFAULT_TOP = 5;
const MAX_TOP = 10;
const CANDIDATE_MULTIPLIER = 3; // candidates fetched per backend before fusing down to `top`
const MODERN_VERSION = "2026-07-28";
const LATEST_HANDSHAKE_VERSION = "2025-11-25";
const HANDSHAKE_VERSIONS = new Set([
  "2024-11-05", // Preserve the version advertised to existing ChatGPT clients.
  "2025-03-26",
  "2025-06-18",
  LATEST_HANDSHAKE_VERSION,
]);
const SUPPORTED_VERSIONS = [MODERN_VERSION, LATEST_HANDSHAKE_VERSION, "2025-06-18", "2025-03-26"];
const VERSION_META_KEY = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_META_KEY = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO_META_KEY = "io.modelcontextprotocol/serverInfo";
const SERVICE_NAME = "Hoeijmakers Knowledge";
const WEBSITE_URL = "https://hoeijmakers.net";
const ENDPOINT_URL = "https://search.hoeijmakers.net/mcp";
const DOCS_URL = "https://search.hoeijmakers.net/docs";

function releaseInfo(env) {
  const { id, tag, timestamp } = env.CF_VERSION_METADATA || {};
  return {
    version: id || "local-development",
    versionId: id || null,
    versionTag: tag || null,
    versionCreatedAt: timestamp || null,
    deploymentDate: timestamp ? timestamp.slice(0, 10) : null,
    dateNote: "Date comes from the active Cloudflare Worker version's creation timestamp; traffic activation may differ.",
  };
}

function serverInfo(env) {
  return {
    name: SERVICE_NAME,
    title: SERVICE_NAME,
    version: releaseInfo(env).version,
    description: "Public, read-only search and browsing of Rob Hoeijmakers' published articles on hoeijmakers.net.",
    websiteUrl: WEBSITE_URL,
  };
}
const SERVER_INSTRUCTIONS =
  `Hoeijmakers Knowledge is Rob Hoeijmakers' public, read-only article collection. Use about_server for service details, about_author for the author's public biography, about_collection for editorial context and scope, search_blog for ranked search, browse_articles for chronological or tag-filtered exploration, and list_tags to discover subjects. ${ARTICLE_RETRIEVAL_GUIDANCE}`;

function parseTop(value) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_TOP;
  return Math.min(n, MAX_TOP);
}

function postIdFromChunkId(chunkId) {
  return chunkId.split("#")[0];
}

// -------------------------
// Backend queries — each returns [] on failure rather than throwing, so one
// backend being down or unconfigured degrades the merge instead of failing it.
// -------------------------
// By default a record must contain every query word. `partial` drops that rule
// when nothing matches in full, ranking records by how many words they contain.
// Those weak matches are then filtered by how much of the query they cover
// (src/relevance.js); otherwise an unrelated question returns whatever
// happens to share one common word with it.
async function queryAlgolia(query, hitsPerPage, env, { partial = false } = {}) {
  if (!env.ALGOLIA_APP_ID || !env.ALGOLIA_SEARCH_KEY) return [];
  const index = env.ALGOLIA_INDEX || DEFAULT_ALGOLIA_INDEX;
  try {
    const res = await fetch(
      `https://${env.ALGOLIA_APP_ID}-dsn.algolia.net/1/indexes/${index}/query`,
      {
        method: "POST",
        headers: {
          "X-Algolia-Application-Id": env.ALGOLIA_APP_ID,
          "X-Algolia-API-Key": env.ALGOLIA_SEARCH_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          query,
          hitsPerPage,
          distinct: true,
          attributesToRetrieve: ["postId", "type", "title", "url", "slug", "tags", "publishedAt", "excerpt"],
          attributesToSnippet: ["content:40"],
          // Without the stop word filter, "the" or "a" alone would be a match.
          ...(partial && {
            removeWordsIfNoResults: "allOptional",
            removeStopWords: ["en"],
            queryLanguages: ["en"],
            getRankingInfo: true, // `words` per hit; the coverage filter below needs it
          }),
        }),
      },
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    // Long posts have several records. The index groups them; dropping repeats
    // here too keeps one post from being counted twice if that setting is lost.
    const hitsByPost = new Map();
    const termCount = queryTermCount(data.parsedQuery);
    const minCoverage = partial ? minKeywordCoverage(env) : 0;
    for (const hit of data.hits || []) {
      // Indexed pages are for the website search box; agents get the author profile instead.
      if (hit.type === PAGE_TYPE) continue;
      if (!passesCoverage(keywordCoverage(hit._rankingInfo, termCount), minCoverage)) continue;
      const postId = hit.postId || hit.objectID;
      if (!hitsByPost.has(postId)) hitsByPost.set(postId, hit);
    }
    return [...hitsByPost].map(([postId, hit]) => ({
      postId,
      title: hit.title,
      url: hit.url,
      slug: hit.slug,
      tags: hit.tags || [],
      publishedAt: hit.publishedAt,
      excerpt: hit.excerpt || "",
      snippet: (hit._snippetResult?.content?.value || "").replace(/<\/?(?:em|mark)>/gi, ""),
    }));
  } catch (e) {
    console.error(`[read] Algolia query failed: ${e.message}`);
    return [];
  }
}

async function queryVectorize(query, topK, env) {
  try {
    const embedding = await env.AI.run(EMBEDDING_MODEL, { text: [QUERY_PREFIX + query] });
    const queryVector = embedding.data[0];
    const results = await env.VECTORIZE.query(queryVector, {
      topK: Math.min(topK * 2, VECTORIZE_MAX_TOP_K), // headroom for per-post dedup below
      returnMetadata: "all",
    });

    const minScore = vectorizeMinScore(env);
    const bestPerPost = new Map();
    for (const match of results.matches || []) {
      if (match.score <= minScore) continue;
      const postId = postIdFromChunkId(match.id);
      if (!bestPerPost.has(postId) || match.score > bestPerPost.get(postId).score) {
        bestPerPost.set(postId, match);
      }
    }

    return Array.from(bestPerPost.values())
      .sort((a, b) => b.score - a.score)
      .slice(0, topK)
      .map((match) => {
        const meta = match.metadata || {};
        return {
          postId: postIdFromChunkId(match.id),
          title: meta.title,
          url: meta.url,
          slug: meta.slug,
          tags: meta.tags ? meta.tags.split(",").map((t) => t.trim()).filter(Boolean) : [],
          publishedAt: meta.publishedAt,
          snippet: meta.text || "",
        };
      });
  } catch (e) {
    console.error(`[read] Vectorize query failed: ${e.message}`);
    return [];
  }
}

// -------------------------
// Fusion
// -------------------------
function fuse(algoliaResults, vectorizeResults, topK, boost) {
  const scores = new Map();
  const records = new Map();

  function absorb(list, source) {
    list.forEach((item, rank) => {
      scores.set(item.postId, (scores.get(item.postId) || 0) + 1 / (RRF_K + rank + 1));

      const record = records.get(item.postId) || { postId: item.postId, sources: new Set() };
      record.sources.add(source);
      record.title = record.title || item.title;
      record.url = record.url || item.url;
      record.slug = record.slug || item.slug;
      record.tags = record.tags?.length ? record.tags : item.tags;
      record.publishedAt = record.publishedAt || item.publishedAt;
      record.excerpt = record.excerpt || item.excerpt || "";
      // Vectorize's chunk text is the specific passage that matched
      // semantically — prefer it as the snippet over Algolia's excerpt
      // whenever one is available.
      if (source === "vectorize" || !record.snippet) {
        record.snippet = item.snippet || record.snippet || "";
      }
      records.set(item.postId, record);
    });
  }

  absorb(algoliaResults, "algolia");
  absorb(vectorizeResults, "vectorize");

  const now = Date.now();
  return Array.from(scores.entries())
    .map(([postId, score]) => [postId, score * recencyFactor(records.get(postId).publishedAt, boost, now)])
    .sort((a, b) => b[1] - a[1])
    .slice(0, topK)
    .map(([postId]) => {
      const record = records.get(postId);
      return { ...record, sources: Array.from(record.sources) };
    });
}

const AUTHOR_SUBJECT = "(?:rob hoeijmakers|hoeijmakers|(?:the )?author(?: rob hoeijmakers)?)";
const AUTHOR_QUERY = new RegExp(
  `^(?:(?:rob )?hoeijmakers(?: net)?|(?:who is|about|tell me about|what do you know about|bio of|biography of) ${AUTHOR_SUBJECT}|${AUTHOR_SUBJECT} (?:bio|biography|profile))$`,
);

export async function searchBlog(query, topK, env) {
  const normalizedQuery = query.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  // A question about the author is answered by the profile alone. Articles that
  // merely contain the name say little about him. A bare name search (the surname,
  // the full name or the site name) is a brand search and gets the profile too.
  if (AUTHOR_QUERY.test(normalizedQuery)) return [{ ...AUTHOR_PROFILE, sources: ["author profile"] }];

  const candidates = topK * CANDIDATE_MULTIPLIER;
  const [algoliaResults, vectorizeResults] = await Promise.all([
    queryAlgolia(query, candidates, env),
    queryVectorize(query, candidates, env),
  ]);
  // Long questions rarely match on every word, so without semantic results
  // (backend down, quota used up) they would return nothing at all.
  const keywordResults = algoliaResults.length || vectorizeResults.length
    ? algoliaResults
    : await queryAlgolia(query, candidates, env, { partial: true });
  return fuse(keywordResults, vectorizeResults, topK, recencyBoost(env));
}

// -------------------------
// GET /search — plain text, matching CLAUDE.md's documented contract for
// external tools. Shares formatResultsText with POST /mcp below, so the two
// can never drift into different presentations of the same results.
// -------------------------
function text(body, status = 200) {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export async function handleSearch(request, env) {
  const url = new URL(request.url);
  const query = (url.searchParams.get("q") || "").trim();
  if (query.length < 3) {
    return text("Provide ?q= with at least 3 characters.", 400);
  }
  const topK = parseTop(url.searchParams.get("top"));

  try {
    const results = await searchBlog(query, topK, env);
    return text(formatResultsText(query, results));
  } catch (e) {
    return text(`Error: ${e.message}`, 500);
  }
}

// -------------------------
// POST /mcp — preserve search_blog's plain-text result while adding structured
// discovery results for the published article collection.
// -------------------------
const TOOL_DEFINITION = {
  name: "search_blog",
  title: "Search Rob Hoeijmakers' articles",
  description:
    `Search Rob Hoeijmakers' publicly published articles on hoeijmakers.net by topic, phrase, or concept. Combines keyword and semantic search. ${ARTICLE_RETRIEVAL_GUIDANCE}`,
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", description: "The search query" },
      top: {
        type: "number",
        description: "Number of results to return (1–10, default 5)",
        default: 5,
      },
    },
    required: ["query"],
  },
};

const ABOUT_TOOL_DEFINITION = {
  name: "about_server",
  title: "About Hoeijmakers Knowledge",
  description: "Identify this public, read-only MCP service, its publisher, coverage, search method, current deployed Worker version, access requirements, limitations, attribution guidance, and documentation.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const AUTHOR_TOOL_DEFINITION = {
  name: "about_author",
  title: "About Rob Hoeijmakers",
  description: "Return verified public information about the author: biography, expertise and interests, affiliations, editorial perspective, languages, profiles, and attribution guidance. For service and release details, use about_server.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const BROWSE_TOOL_DEFINITION = {
  name: "browse_articles",
  title: "Browse published articles",
  description: "List published articles chronologically, optionally by inclusive UTC publication dates and Ghost tag slug. Paginated results come from Ghost, the corpus source, and include article metadata rather than search matches.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: "object",
    properties: {
      from: { type: "string", description: "First UTC publication date, YYYY-MM-DD (inclusive)" },
      to: { type: "string", description: "Last UTC publication date, YYYY-MM-DD (inclusive)" },
      tag: { type: "string", description: "Ghost tag slug, as returned by list_tags" },
      order: { type: "string", enum: ["newest", "oldest"], default: "newest" },
      page: { type: "integer", minimum: 1, maximum: 1000, default: 1 },
      limit: { type: "integer", minimum: 1, maximum: 50, default: 20 },
    },
  },
};

const FETCH_ARTICLE_TOOL_DEFINITION = {
  name: "fetch_article",
  title: "Fetch a complete published article",
  description: "Retrieve the complete HTML content of a publicly published article from Ghost by its slug. Use the slug from a search result or browse_articles result; cite the canonical URL returned.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: "object",
    properties: { slug: { type: "string", description: "The article slug from its canonical URL or a browse result. The full hoeijmakers.net article URL is accepted too." } },
    required: ["slug"],
    additionalProperties: false,
  },
};

const TAGS_TOOL_DEFINITION = {
  name: "list_tags",
  title: "List article tags",
  description: "Discover public Ghost tags and their published article counts, with pagination. Use a returned slug with browse_articles.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: {
    type: "object",
    properties: {
      page: { type: "integer", minimum: 1, maximum: 1000, default: 1 },
      limit: { type: "integer", minimum: 1, maximum: 100, default: 100 },
    },
  },
};

const COLLECTION_TOOL_DEFINITION = {
  name: "about_collection",
  title: "About the article collection",
  description: "Describe the collection’s editorial character, scope, and how to interpret it, with current Ghost publication metadata when available.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

const TOOLS = [TOOL_DEFINITION, ABOUT_TOOL_DEFINITION, BROWSE_TOOL_DEFINITION, FETCH_ARTICLE_TOOL_DEFINITION, TAGS_TOOL_DEFINITION, AUTHOR_TOOL_DEFINITION, COLLECTION_TOOL_DEFINITION];

function aboutServer(env) {
  const details = {
    identity: { name: SERVICE_NAME, publisher: "Rob Hoeijmakers", maintainer: "Rob Hoeijmakers", website: WEBSITE_URL, endpoint: ENDPOINT_URL },
    purpose: "Find publicly published articles by Rob Hoeijmakers on hoeijmakers.net.",
    subjectCoverage: "Topics covered by the published articles; coverage changes as articles are published or removed.",
    corpus: {
      contentType: "Published Ghost posts",
      source: WEBSITE_URL,
      browseSource: "Ghost Content API",
      searchIndexes: ["Algolia", "Cloudflare Vectorize"],
      indexMaintenance: "Search indexes are automatically synchronised with Ghost via publication webhooks when articles are published, edited, unpublished or deleted.",
      discovery: "Use list_tags for public subjects and browse_articles for chronological or tag-filtered listings.",
    },
    capabilities: [
      { tool: "search_blog", description: "Search articles by keyword and meaning; return titles, original URLs, dates, tags, and matching passages." },
      { tool: "about_server", description: "Describe this service and its active release." },
      { tool: "about_author", description: "Describe Rob Hoeijmakers' public biography and attribution guidance." },
      { tool: "browse_articles", description: "Browse published articles by date and tag with pagination." },
      { tool: "fetch_article", description: "Retrieve the full HTML of a published article by slug from Ghost." },
      { tool: "list_tags", description: "Discover public tags and their article counts." },
      { tool: "about_collection", description: COLLECTION_TOOL_DEFINITION.description },
    ],
    retrieval: {
      method: "Hybrid keyword and semantic search",
      keywordBackend: "Algolia",
      semanticBackend: "Cloudflare Vectorize",
      fusion: "Reciprocal Rank Fusion combines ranked results by article, with a small boost for newer articles. Questions about the author return the author profile.",
      resultLimit: "1–10 articles per search; default 5.",
      completeArticles: ARTICLE_RETRIEVAL_GUIDANCE,
    },
    release: releaseInfo(env),
    access: { public: true, authenticationRequired: false, transport: "Streamable HTTP", readOnly: true },
    limitations: [
      "Results are search excerpts, not necessarily complete articles.",
      "Search covers publicly published articles.",
      "If one search backend is unavailable, results may come from the other backend only.",
      "A match does not establish that the article answers a question or that its content is current.",
    ],
    attribution: { source: WEBSITE_URL, instruction: "Cite the original article using the URL returned with each search result. Read the article for full context." },
    documentation: DOCS_URL,
  };
  return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], structuredContent: details };
}

function mcpOk(id, result) {
  return Response.json({ jsonrpc: "2.0", id, result });
}

function mcpError(code, message, id, status = 200, data) {
  return Response.json({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } }, { status });
}

function modernOk(id, result, env) {
  return mcpOk(id, {
    resultType: "complete",
    ...result,
    _meta: { [SERVER_INFO_META_KEY]: serverInfo(env) },
  });
}

function decodeHeaderValue(value) {
  if (!value) return null;
  if (!value.startsWith("=?base64?")) return value;
  const encoded = value.match(/^=\?base64\?([A-Za-z0-9+/]+={0,2})\?=$/)?.[1];
  if (!encoded) return null;
  try {
    const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function headerMismatch(id, message) {
  return mcpError(-32020, message, id, 400);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sourceLabel(sources) {
  return sources.includes("algolia") && sources.includes("vectorize")
    ? "algolia+vectorize"
    : sources[0] || "unknown";
}

// Vectorize always returns nearest neighbours, so a question with a false or
// absurd premise can still surface articles on the general subject. When no
// result shares a keyword with the query, say so, so the reading model treats
// the matches as related material rather than confirmation.
const SEMANTIC_ONLY_NOTE = "Note: no keyword match. These are semantic neighbours only: they share the general subject but may not address the specifics of the question. Check the article before relying on it.";

export function isSemanticOnly(results) {
  return results.length > 0 && results.every((r) => !(r.sources || []).includes("algolia"));
}

function formatResultsText(query, results) {
  if (results.length === 0) {
    return `No relevant articles found for "${query}" on hoeijmakers.net. The collection does not appear to cover this topic, so no weak matches are shown. Rephrase with other terms, or use list_tags and browse_articles to see what it does cover.`;
  }
  const hasProfile = results[0].url === AUTHOR_PROFILE.url;
  if (hasProfile) {
    return `Official author profile: ${AUTHOR_PROFILE.title}
URL: ${AUTHOR_PROFILE.url}

${AUTHOR_PROFILE.snippet}`;
  }

  const blocks = results.map((r, i) => {
    const date = r.publishedAt ? r.publishedAt.slice(0, 10) : null;
    return [
      `[${i + 1}] "${r.title || "Untitled"}"`,
      `URL: ${r.url || ""}`,
      r.tags?.length ? `Tags: ${r.tags.join(", ")}` : null,
      date ? `Published: ${date}` : null,
      `Match: ${sourceLabel(r.sources)}`,
      ``,
      r.snippet || r.excerpt || "",
    ]
      .filter(Boolean)
      .join("\n");
  });
  return [
    `Search results for: "${query}"`,
    `Found ${blocks.length} closest match(es) on hoeijmakers.net, ranked by relevance`,
    isSemanticOnly(results) ? SEMANTIC_ONLY_NOTE : null,
    ``,
    "─".repeat(60),
    blocks.join("\n\n" + "─".repeat(60) + "\n\n"),
  ].filter((line) => line !== null).join("\n");
}

// Answer to a search without a usable query. It stays an error (search results that match nothing
// would mislead), but points the agent to the right call so it can retry.
export const MISSING_QUERY_HINT = 'Provide a query of at least 3 characters, for example "European AI strategy". '
  + "To list articles without a query, use browse_articles (newest first, optionally filtered by date or by a tag from list_tags).";

async function searchToolResult(args, env, request) {
  const started = Date.now();
  const query = typeof args?.query === "string" ? args.query.trim() : "";
  if (query.length < 3) {
    const detail = query ? "query shorter than 3 characters" : "missing query";
    recordToolCall(env, "search_blog", "error", 0, Date.now() - started, request, "", query, detail);
    return {
      content: [{ type: "text", text: MISSING_QUERY_HINT }],
      isError: true,
    };
  }

  try {
    const topK = parseTop(args?.top);
    const results = await searchBlog(query, topK, env);
    const isAuthorProfile = results[0]?.url === AUTHOR_PROFILE.url;
    const subject = results[0]?.title ? `${isAuthorProfile ? "profile" : "article"}:${results[0].title}` : "";
    const detail = !isAuthorProfile && isSemanticOnly(results) ? "semantic-only" : "";
    recordToolCall(env, "search_blog", results.length ? "ok" : "empty", results.length, Date.now() - started, request, subject, query, detail);
    recordArticleResults(env, request, "search_blog", isAuthorProfile ? results.slice(1) : results, query);
    return { content: [{ type: "text", text: formatResultsText(query, results) }] };
  } catch (e) {
    recordToolCall(env, "search_blog", "error", 0, Date.now() - started, request, "", query, String(e?.message || e));
    return {
      content: [{ type: "text", text: `Search error: ${e.message}` }],
      isError: true,
    };
  }
}

async function discoveryToolResult(name, args, env, request) {
  const started = Date.now();
  try {
    if (name === "fetch_article") {
      const article = await fetchArticle(args, env);
      recordToolCall(env, name, "ok", 1, Date.now() - started, request, `article:${article.title}`);
      recordArticleResults(env, request, name, [article]);
      return { content: [{ type: "text", text: JSON.stringify(article, null, 2) }], structuredContent: article };
    }
    if (name === "about_collection") {
      const details = await aboutCollection(env);
      recordToolCall(env, name, "ok", 1, Date.now() - started, request);
      return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], structuredContent: details };
    }
    const details = name === "browse_articles" ? await browseArticles(args, env) : await listTags(args, env);
    const count = name === "browse_articles" ? details.articles.length : details.tags.length;
    const subject = name === "browse_articles"
      ? [
        details.filters.tag ? `tag: ${details.filters.tag}` : "alle artikelen",
        details.filters.from ? `vanaf ${details.filters.from}` : null,
        details.filters.to ? `t/m ${details.filters.to}` : null,
        details.filters.order === "oldest" ? "oudste eerst" : "nieuwste eerst",
        `pagina ${details.pagination?.page || 1}`,
      ].filter(Boolean).join(" · ")
      : "";
    recordToolCall(env, name, count ? "ok" : "empty", count, Date.now() - started, request, subject);
    if (name === "browse_articles") recordArticleResults(env, request, name, details.articles);
    return { content: [{ type: "text", text: JSON.stringify(details, null, 2) }], structuredContent: details };
  } catch (error) {
    // The reason goes into the detail field. These messages are fixed texts from this code, never
    // the caller's input, so they are safe to record.
    recordToolCall(env, name, "error", 0, Date.now() - started, request, "", "", error.message);
    return { content: [{ type: "text", text: `${name} error: ${error.message}` }], isError: true };
  }
}

async function handleModernMcp(request, body, env) {
  const { id, method, params } = body;
  const versionHeader = request.headers.get("MCP-Protocol-Version");
  const metadata = params?._meta;
  const bodyVersion = metadata?.[VERSION_META_KEY];

  if (!isRecord(metadata) || typeof bodyVersion !== "string" || !isRecord(metadata[CAPABILITIES_META_KEY])) {
    return mcpError(-32602, "Missing or invalid request metadata", id, 400);
  }
  if (!versionHeader || versionHeader !== bodyVersion) {
    return headerMismatch(id, "MCP-Protocol-Version header must match request metadata");
  }
  if (versionHeader !== MODERN_VERSION) {
    return mcpError(-32022, "Unsupported protocol version", id, 400, {
      supported: SUPPORTED_VERSIONS,
      requested: versionHeader,
    });
  }
  if (request.headers.get("Mcp-Method") !== method) {
    return headerMismatch(id, "Mcp-Method header must match request method");
  }
  if (method === "tools/call" && decodeHeaderValue(request.headers.get("Mcp-Name")) !== params?.name) {
    return headerMismatch(id, "Mcp-Name header must match tool name");
  }

  if (method === "server/discover") {
    return modernOk(id, {
      supportedVersions: SUPPORTED_VERSIONS,
      capabilities: { tools: {} },
      instructions: SERVER_INSTRUCTIONS,
      ttlMs: 300000,
      cacheScope: "public",
    }, env);
  }
  if (method === "tools/list") {
    return modernOk(id, { tools: TOOLS, ttlMs: 300000, cacheScope: "public" }, env);
  }
  if (method === "tools/call") {
    if (params.name === "about_server") {
      recordToolCall(env, "about_server", "ok", 0, 0, request);
      return modernOk(id, aboutServer(env), env);
    }
    if (params.name === "about_author") {
      recordToolCall(env, "about_author", "ok", 0, 0, request);
      return modernOk(id, aboutAuthor(), env);
    }
    if (params.name === "browse_articles" || params.name === "fetch_article" || params.name === "list_tags" || params.name === "about_collection") {
      return modernOk(id, await discoveryToolResult(params.name, params.arguments, env, request), env);
    }
    if (params.name !== "search_blog") return mcpError(-32601, "Tool not found", id, 404);
    return modernOk(id, await searchToolResult(params.arguments, env, request), env);
  }
  return mcpError(-32601, "Method not found", id, 404);
}

export async function handleMcp(request, env) {
  const started = Date.now();
  let action = "other/invalid";
  let response;
  let body;
  try {
    body = await request.json();
  } catch {
    response = mcpError(-32700, "Parse error", null, 400);
    recordProtocolRequest(env, request, action, "error", Date.now() - started, "-32700 Parse error");
    return response;
  }

  action = body?.method === "tools/call" ? "tools/call rejected" : body?.method;
  response = await dispatchMcp(request, body, env);
  const knownTool = TOOLS.some((tool) => tool.name === body?.params?.name);
  if (action !== "tools/call rejected" || response.status >= 400 || !knownTool) {
    const failed = response.status >= 400;
    const detail = failed ? await errorDetail(response, request) : "";
    recordProtocolRequest(env, request, action, failed ? "error" : "ok", Date.now() - started, detail);
  }
  return response;
}

// Why a protocol request failed: HTTP status, JSON-RPC error code and message,
// plus the protocol version header the client sent. Read from a clone so the
// response body still reaches the client.
async function errorDetail(response, request) {
  const version = request.headers.get("MCP-Protocol-Version");
  let rpc = "";
  try {
    const { error } = await response.clone().json();
    if (error) rpc = `${error.code} ${error.message}`;
  } catch {
    // Non-JSON error body; the status alone is still useful.
  }
  return [`HTTP ${response.status}`, rpc, version ? `version ${version}` : "no version header"].filter(Boolean).join(" · ");
}

async function dispatchMcp(request, body, env) {
  if (!body || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return mcpError(-32600, "Invalid Request", body?.id ?? null, 400);
  }

  const { method, params, id } = body;
  const versionHeader = request.headers.get("MCP-Protocol-Version");
  const bodyVersion = params?._meta?.[VERSION_META_KEY];
  const modern = typeof bodyVersion === "string" ||
    (versionHeader !== null && !HANDSHAKE_VERSIONS.has(versionHeader));
  if ((modern || method !== "notifications/initialized") && (typeof id !== "string" && typeof id !== "number")) {
    return mcpError(-32600, "Invalid Request", null, 400);
  }
  if (modern) {
    return handleModernMcp(request, body, env);
  }
  if (versionHeader && !HANDSHAKE_VERSIONS.has(versionHeader)) {
    return mcpError(-32600, "Unsupported MCP-Protocol-Version", null, 400);
  }

  if (method === "initialize") {
    const requested = params?.protocolVersion;
    const protocolVersion = HANDSHAKE_VERSIONS.has(requested)
      ? requested
      : LATEST_HANDSHAKE_VERSION;
    return mcpOk(id, {
      protocolVersion,
      capabilities: { tools: {} },
      serverInfo: serverInfo(env),
      instructions: SERVER_INSTRUCTIONS,
    });
  }

  if (method === "notifications/initialized") {
    return new Response(null, { status: 202 });
  }

  if (method === "ping") return mcpOk(id, {});

  if (method === "tools/list") {
    return mcpOk(id, { tools: TOOLS });
  }

  if (method === "tools/call") {
    const { name, arguments: args } = params || {};
    if (name === "about_server") {
      recordToolCall(env, "about_server", "ok", 0, 0, request);
      return mcpOk(id, aboutServer(env));
    }
    if (name === "about_author") {
      recordToolCall(env, "about_author", "ok", 0, 0, request);
      return mcpOk(id, aboutAuthor());
    }
    if (name === "browse_articles" || name === "fetch_article" || name === "list_tags" || name === "about_collection") {
      return mcpOk(id, await discoveryToolResult(name, args, env, request));
    }
    if (name !== "search_blog") {
      return mcpError(-32601, "Tool not found", id);
    }
    return mcpOk(id, await searchToolResult(args, env, request));
  }

  return mcpError(-32601, "Method not found", id);
}
