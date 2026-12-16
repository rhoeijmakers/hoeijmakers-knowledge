import { ARTICLE_RETRIEVAL_GUIDANCE } from "./article-retrieval.js";

// Public documentation is served by the same Worker as the MCP endpoint.
const HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Hoeijmakers Knowledge — public MCP article search</title>
  <meta name="description" content="Connect to Hoeijmakers Knowledge, the public read-only MCP search service for Rob Hoeijmakers' published articles.">
  <style>
    :root { color-scheme: light; font-family: system-ui, sans-serif; line-height: 1.55; color: #172a35; background: #f7f8f6; }
    body { margin: 0; }
    main { max-width: 760px; padding: 3rem 1.4rem 5rem; margin: auto; }
    h1 { font-size: clamp(2rem, 5vw, 3.2rem); line-height: 1.1; margin: .4rem 0 1rem; }
    h2 { margin-top: 2.4rem; border-top: 1px solid #d5dcd9; padding-top: 1.2rem; }
    h3 { margin: 1.6rem 0 .4rem; font-size: 1.05rem; }
    .eyebrow { color: #396b63; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; font-size: .75rem; }
    .lead { font-size: 1.16rem; }
    code { background: #e9efec; padding: .12em .3em; border-radius: .2rem; overflow-wrap: anywhere; }
    pre { background: #172a35; color: #f7f8f6; padding: 1rem; border-radius: .5rem; overflow-x: auto; }
    pre code { background: none; padding: 0; overflow-wrap: normal; }
    a { color: #145a52; }
    li { margin: .45rem 0; }
    .endpoint { background: #e9efec; padding: 1rem; border-radius: .5rem; }
  </style>
</head>
<body><main>
  <p class="eyebrow">Public knowledge service · Model Context Protocol</p>
  <h1>Hoeijmakers Knowledge</h1>
  <p class="lead">Search publicly published articles by <a href="https://hoeijmakers.net">Rob Hoeijmakers</a> through one read-only MCP service. Any MCP-compatible client that supports remote Streamable HTTP can use the same endpoint.</p>

  <h2>Connect</h2>
  <p>Add a remote MCP server in your client and enter this URL:</p>
  <p class="endpoint"><code>https://search.hoeijmakers.net/mcp</code></p>
  <p>No account, API key, or authentication is required. The endpoint accepts MCP JSON-RPC requests over HTTP POST. It supports the current stateless discovery flow and older <code>initialize</code> flows. A client should list tools after connecting. A plain browser visit to <code>/mcp</code> returns 405 because it is a protocol endpoint.</p>
  <h3>Claude</h3>
  <p>Open <a href="https://claude.ai/customize/connectors">Settings → Connectors</a>, choose <strong>Add custom connector</strong>, enter the name <em>Hoeijmakers Knowledge</em> and the URL above, and turn the connector on in a chat.</p>
  <h3>ChatGPT</h3>
  <p>Open <a href="https://chatgpt.com/plugins">Plugins</a>, select the plus button, then <strong>Add custom MCP server</strong>, and enter the URL above. This is only available on paid ChatGPT plans, on chatgpt.com in the browser. In a company workspace an administrator may need to allow it first.</p>
  <h3>Microsoft Copilot</h3>
  <p>Consumer Copilot (the free app, and Microsoft 365 Personal or Family) cannot connect to MCP servers. With Microsoft 365 Copilot at work, add the server to an agent in Copilot Studio: <strong>Tools → Add a tool → Model Context Protocol</strong>, enter the URL above and set authentication to <strong>None</strong>. Availability depends on your organisation's licences and policies.</p>
  <h3>If your assistant cannot add an MCP server</h3>
  <p>Some assistants, including free ChatGPT and consumer Microsoft Copilot, cannot connect to MCP servers. If your assistant can read web pages, ask it to open a search URL instead:</p>
  <p class="endpoint"><code>https://search.hoeijmakers.net/search?q=digital+sovereignty</code></p>
  <p>Replace the words after <code>q=</code> with your question. The response is plain text with article titles, URLs and matching passages. For a full article, open its URL with <code>.md</code> appended, as described under Use and attribution.</p>

  <h2>Tools</h2>
  <ul>
    <li><code>search_blog</code> — search by topic, phrase, or concept. The optional <code>top</code> argument returns 1–10 articles (default 5), with titles, original article URLs, dates, tags, and matching passages.</li>
    <li><code>about_server</code> — return structured service identity, publisher, coverage, capabilities, search method, current Worker version, access requirements, limitations, attribution guidance, and this documentation URL.</li>
    <li><code>about_author</code> — return Rob Hoeijmakers' public biography, professional background, expertise and interests, affiliations, editorial perspective, languages, profiles, and attribution guidance. This is separate from the service details in <code>about_server</code>.</li>
    <li><code>about_collection</code> — read the editorial statement and see the publication count, date range, and leading public tags from Ghost when available.</li>
    <li><code>browse_articles</code> — page through published articles, newest or oldest first. Optional <code>from</code> and <code>to</code> dates use YYYY-MM-DD and include both UTC dates; optional <code>tag</code> takes a slug from <code>list_tags</code>. Returns article metadata and Ghost pagination totals, with up to 50 articles per page.</li>
    <li><code>fetch_article</code> — retrieve the complete HTML content of a published article directly from Ghost using its slug from a search or browse result. Full article retrieval is independent of the search indexes and avoids relying on a browser to open the publisher Markdown URL.</li>
    <li><code>list_tags</code> — discover public tag names, slugs, and published article counts, with up to 100 tags per page.</li>
  </ul>
  <p>For a biography, use <code>about_author</code>. You can also search for “about the author” to find <a href="https://hoeijmakers.net/about/">Rob Hoeijmakers’ official About page</a>.</p>
  <p>The service combines Algolia keyword search and Cloudflare Vectorize semantic search. It merges ranked results by article. If one backend is unavailable, the other may still return results.</p>
  <p>Search indexes are automatically synchronised with Ghost via publication webhooks when articles are published, edited, unpublished or deleted. Browsing and full article retrieval read Ghost's published-content API directly. Use <code>search_blog</code> for relevance-ranked passages and <code>browse_articles</code> for complete chronological or tag-filtered listings.</p>

  <h2>Questions to try</h2>
  <ul>
    <li>Which published articles discuss AI in education?</li>
    <li>Find Rob Hoeijmakers' writing about knowledge management.</li>
    <li>Which articles mention a specific project or concept?</li>
    <li>List articles published in 2026, oldest first.</li>
    <li>Which tags exist, and what articles carry a given tag?</li>
    <li>What is this server, and how should I cite its results?</li>
    <li>What does Rob Hoeijmakers write about, and where can I find his public profiles?</li>
  </ul>

  <h2>Use and attribution</h2>
  <p>${ARTICLE_RETRIEVAL_GUIDANCE}</p>
  <p>Search results are excerpts, not necessarily complete articles. Open the original article for context and cite its returned URL when using a result. A search match does not establish that an article fully answers a question or remains current. Only publicly published articles are in scope.</p>
  <p>The MCP tools are read-only. They cannot publish, edit, or delete articles.</p>

  <h2>Privacy and operation</h2>
  <p><strong>What is recorded.</strong> For requests to <code>/mcp</code>, this service records your search terms, IP address, user agent, origin, approximate location and network (country, region, city, coordinates, time zone, network name and number), and what was asked and returned: the tool or method, its filters, the article titles and URLs in the answer, the outcome and the duration. These records are kept for up to three months in Cloudflare Analytics Engine and are used by the maintainer only. Authorization headers and raw request bodies are not stored.</p>
  <p>Search queries are processed by this Cloudflare Worker and its search providers, Algolia and Cloudflare Workers AI/Vectorize. Avoid entering private or sensitive information. Cloudflare infrastructure and the search providers may also handle request metadata or queries under their own services. The separate <code>GET /search?q=...</code> route puts the query in a URL, which may appear in infrastructure logs. The service is public and does not promise anonymous use.</p>
  <p>Publisher and maintainer: Rob Hoeijmakers. Source site: <a href="https://hoeijmakers.net">hoeijmakers.net</a>. For the version currently serving a request, call <code>about_server</code>; its version ID and date come from Cloudflare Worker version metadata.</p>
</main></body></html>`;

export function documentationPage() {
  return new Response(HTML, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
