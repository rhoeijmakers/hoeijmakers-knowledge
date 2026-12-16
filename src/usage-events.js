// Recording of usage events: the part of analytics that stays with the public server.
// The event layout is the contract with the private dashboard; see docs/USAGE-EVENTS.md.
// Change that file and test/usage-events.test.js together with any change here.

export const TOOLS = ["search_blog", "browse_articles", "fetch_article", "list_tags", "about_server", "about_author", "about_collection"];

// Owned means the endpoint URL carried one of these ?source= labels, nothing else.
// Each client name here must be one that User-Agent or Origin detection never produces.
export const EXPLICIT_CLIENTS = new Map([
  ["chatgpt_business", "ChatGPT Business"],
  ["chatgpt_plus", "ChatGPT Plus"],
  ["claude", "Claude (owned)"],
]);

const PROTOCOL_ACTIONS = new Set(["initialize", "notifications/initialized", "ping", "server/discover", "tools/list", "tools/call rejected", "http/get", "http/options", "http/forbidden"]);

export function botCategory(agent) {
  if (/seal.?keeper/.test(agent)) return "Monitor · SealKeeper";
  if (/sentineloracle/.test(agent)) return "Monitor · SentinelOracle";
  if (/mcpbeat/.test(agent)) return "Monitor · mcpbeat";
  if (/alalanet-prober/.test(agent)) return "Monitor · alalanet";
  if (/glama/.test(agent)) return "Monitor · Glama";
  if (/agentvalcon/.test(agent)) return "Monitor · AgentValCon";
  if (/mcp-stats-prober/.test(agent)) return "Monitor · MCP Stats";
  if (/directory-test/.test(agent)) return "Monitor · directory test";
  if (/prober/.test(agent)) return "Monitor · other";
  return null;
}

function clientCategory(request) {
  const agent = (request?.headers.get("User-Agent") || "").toLowerCase();
  const origin = (request?.headers.get("Origin") || "").toLowerCase();
  const bot = botCategory(agent);
  if (bot) return bot;
  try {
    const source = new URL(request.url).searchParams.get("source")?.toLowerCase();
    if (EXPLICIT_CLIENTS.has(source)) return EXPLICIT_CLIENTS.get(source);
  } catch {}
  if (/claude|anthropic/.test(agent) || origin === "https://claude.ai") return "Claude";
  if (/openai|chatgpt/.test(agent) || origin === "https://chatgpt.com" || origin === "https://chat.openai.com") return "OpenAI";
  if (/python-requests/.test(agent)) return "Python client";
  if (/curl/.test(agent)) return "curl";
  if (/^node\/?/.test(agent)) return "Node client";
  if (/mozilla/.test(agent)) return "Browser";
  return "Other / unknown";
}

function countryCode(request) {
  const country = request?.cf?.country;
  return typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : "--";
}

export function safeText(value, length) {
  return typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, length) : "";
}

export function articleUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || !["hoeijmakers.net", "www.hoeijmakers.net"].includes(url.hostname)) return "";
    return `${url.origin}${url.pathname}`;
  } catch {
    return "";
  }
}

// Analytics Engine samples per index when many points arrive close together.
// One search writes up to 10 article_result rows, so a client running three
// searches in parallel produced ~30 rows in a second on the single default
// index, and the sampler dropped some search_blog rows along with them.
// Separate sampling keys keep the low-volume tool-call rows out of those bursts.
export function samplingIndex(action) {
  if (action === "article_result") return "article";
  return TOOLS.includes(action) ? "tool" : "protocol";
}

function writeEvent(env, action, outcome, resultCount, durationMs, request, subject = "", query = "", url = "", detail = "") {
  if (!env.MCP_USAGE) return;
  try {
    env.MCP_USAGE.writeDataPoint({
      indexes: [samplingIndex(action)],
      blobs: [action, outcome, clientCategory(request), countryCode(request), safeText(subject, 160), safeText(query, 240), safeText(url, 300), safeText(request?.headers.get("CF-Connecting-IP") || "", 64), safeText(request?.headers.get("User-Agent") || "", 500), safeText(request?.headers.get("Origin") || "", 256), safeText(request?.cf?.city, 120), safeText(request?.cf?.region, 120), safeText(request?.cf?.regionCode, 12), safeText(request?.cf?.timezone, 80), safeText(request?.cf?.colo, 8), safeText(request?.cf?.asOrganization, 160), safeText(request?.method || "", 12), safeText(new URL(request.url).pathname, 160), safeText(detail, 240)],
      doubles: [resultCount, durationMs, Number.isFinite(request?.cf?.asn) ? request.cf.asn : 0, Number.isFinite(Number(request?.cf?.latitude)) ? Number(request.cf.latitude) : 0, Number.isFinite(Number(request?.cf?.longitude)) ? Number(request.cf.longitude) : 0],
    });
  } catch (error) {
    console.error(JSON.stringify({ event: "mcp_usage_write_failed", message: String(error) }));
  }
}

// Search terms and request metadata are kept only for the private dashboard; auth headers and request bodies are not stored.
// `detail` (blob19) says why a call failed, or flags a notable success such as "semantic-only".
export function recordToolCall(env, tool, outcome, resultCount, durationMs, request, subject = "", query = "", detail = "") {
  writeEvent(env, tool, outcome, resultCount, durationMs, request, subject, query, "", detail);
}

// One appearance per published article returned to an MCP client. An
// appearance is not an article pageview or a confirmed read.
export function recordArticleResults(env, request, source, articles, query = "") {
  if (!env.MCP_USAGE) return;
  for (const [index, article] of articles.entries()) {
    const url = articleUrl(article.url);
    if (url) writeEvent(env, "article_result", source, index + 1, 0, request, article.title || "Untitled", query, url);
  }
}

export function recordProtocolRequest(env, request, action, outcome, durationMs = 0, detail = "") {
  writeEvent(env, PROTOCOL_ACTIONS.has(action) ? action : "other/invalid", outcome, 0, durationMs, request, "", "", "", detail);
}
