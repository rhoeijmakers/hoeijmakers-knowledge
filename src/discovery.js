// Published-post browsing is separate from ranked search. Ghost is the source
// of truth for the corpus and applies filters before paginating the results.
const GHOST_POSTS_URL = "https://hoeijmakers.net/ghost/api/content/posts/";
const GHOST_TAGS_URL = "https://hoeijmakers.net/ghost/api/content/tags/";

function boundedInteger(value, fallback, maximum) {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`Expected an integer from 1 to ${maximum}.`);
  }
  return value;
}

function dateOnly(value, field) {
  if (value === undefined) return undefined;
  const date = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? new Date(`${value}T00:00:00.000Z`) : null;
  if (!date || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new Error(`${field} must be a valid YYYY-MM-DD date.`);
  }
  return value;
}

function nextDay(value) {
  const date = new Date(`${value}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

async function ghostBrowse(path, params, env, signal) {
  if (!env.GHOST_API_KEY) throw new Error("Ghost Content API is not configured.");
  const url = new URL(path);
  url.searchParams.set("key", env.GHOST_API_KEY);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`Ghost Content API returned HTTP ${response.status}.`);
  return response.json();
}

// The slug, taken from what agents and crawlers actually send: the bare slug, but also the article's
// canonical URL (with or without www, trailing slash or the .md suffix) or the slug with slashes or
// capitals. Anything that does not reduce to one slug on hoeijmakers.net returns null.
export function articleSlug(value) {
  if (typeof value !== "string") return null;
  let text = value.trim();
  if (/^https?:\/\//i.test(text)) {
    let url;
    try { url = new URL(text); } catch { return null; }
    if (!["hoeijmakers.net", "www.hoeijmakers.net"].includes(url.hostname.toLowerCase())) return null;
    text = decodeURIComponent(url.pathname);
  }
  text = text.replace(/^\/+|\/+$/g, "").replace(/\.md$/i, "").toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,199}$/.test(text) ? text : null;
}

export async function fetchArticle(args, env) {
  const slug = articleSlug(args?.slug);
  if (!slug) {
    throw new Error("slug must be a published article slug (lowercase letters, digits, hyphens) or its hoeijmakers.net URL.");
  }
  let data;
  try {
    data = await ghostBrowse(`${GHOST_POSTS_URL}slug/${encodeURIComponent(slug)}/`, {
      include: "tags", fields: "id,slug,title,url,excerpt,published_at,updated_at,html",
    }, env);
  } catch (error) {
    // Ghost answers an unknown slug with 404.
    if (/HTTP 404\b/.test(error.message)) data = { posts: [] };
    else throw error;
  }
  const post = data.posts?.[0];
  if (!post) throw new Error("No publicly published article was found for that slug.");
  return {
    source: "Ghost Content API",
    id: post.id, slug: post.slug, title: post.title, url: post.url,
    publishedAt: post.published_at, updatedAt: post.updated_at,
    excerpt: post.excerpt || "",
    tags: (post.tags || [])
      .filter((entry) => entry.visibility !== "internal" && !entry.name?.startsWith("#"))
      .map((entry) => ({ name: entry.name, slug: entry.slug })),
    contentType: "text/html",
    content: post.html || "",
  };
}

export async function browseArticles(args, env) {
  const page = boundedInteger(args?.page, 1, 1000);
  const limit = boundedInteger(args?.limit, 20, 50);
  const from = dateOnly(args?.from, "from");
  const to = dateOnly(args?.to, "to");
  if (from && to && from > to) throw new Error("from must be on or before to.");
  const tag = args?.tag;
  if (tag !== undefined && (typeof tag !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(tag))) {
    throw new Error("tag must be a Ghost tag slug using lowercase letters, digits, or hyphens.");
  }
  const order = args?.order ?? "newest";
  if (order !== "newest" && order !== "oldest") throw new Error("order must be newest or oldest.");

  const filters = [];
  if (from) filters.push(`published_at:>='${from} 00:00:00'`);
  if (to) filters.push(`published_at:<'${nextDay(to)} 00:00:00'`);
  if (tag) filters.push(`tag:${tag}`);
  const data = await ghostBrowse(GHOST_POSTS_URL, {
    limit, page, include: "tags", fields: "id,slug,title,url,excerpt,published_at,updated_at",
    order: `published_at ${order === "oldest" ? "asc" : "desc"}`,
    filter: filters.length ? filters.join("+") : undefined,
  }, env);
  return {
    source: "Ghost published posts",
    filters: { ...(from && { from }), ...(to && { to }), ...(tag && { tag }), order },
    pagination: data.meta?.pagination || null,
    articles: (data.posts || []).map((post) => ({
      id: post.id, slug: post.slug, title: post.title, url: post.url,
      excerpt: post.excerpt || "", publishedAt: post.published_at,
      updatedAt: post.updated_at,
      tags: (post.tags || [])
        .filter((entry) => entry.visibility !== "internal" && !entry.name?.startsWith("#"))
        .map((entry) => ({ name: entry.name, slug: entry.slug })),
    })),
  };
}

export async function listTags(args, env) {
  const page = boundedInteger(args?.page, 1, 1000);
  const limit = boundedInteger(args?.limit, 100, 100);
  const data = await ghostBrowse(GHOST_TAGS_URL, {
    limit, page, include: "count.posts", filter: "visibility:public", order: "name asc",
  }, env);
  return {
    source: "Ghost public tags",
    pagination: data.meta?.pagination || null,
    tags: (data.tags || []).map((tag) => ({
      slug: tag.slug, name: tag.name, url: tag.url,
      description: tag.description || "", articleCount: tag.count?.posts ?? null,
    })),
  };
}

export async function aboutCollection(env) {
  const signal = AbortSignal.timeout(5000);
  const postParams = { limit: 1, fields: "published_at" };
  const [newest, oldest, tags] = await Promise.allSettled([
    ghostBrowse(GHOST_POSTS_URL, { ...postParams, order: "published_at desc" }, env, signal),
    ghostBrowse(GHOST_POSTS_URL, { ...postParams, order: "published_at asc" }, env, signal),
    ghostBrowse(GHOST_TAGS_URL, {
      limit: 5, include: "count.posts",
      filter: "visibility:public", order: "count.posts desc",
    }, env, signal),
  ]);

  const metadataAvailable = [newest, oldest, tags].filter((result) => result.status === "fulfilled").length;
  return {
    name: "Hoeijmakers Knowledge",
    author: "Rob Hoeijmakers",
    canonicalWebsite: "https://hoeijmakers.net/",
    editorialStatement: [
      "Hoeijmakers Knowledge is an evolving collection of independently published articles by Rob Hoeijmakers.",
      "The collection explores artificial intelligence, digital transformation, technological change, innovation, language and society. It combines professional experience with personal observation, research and exploratory thinking.",
      "Articles document the author’s understanding at the time of publication. Some establish concepts, others develop interpretations or investigate emerging questions. The collection should therefore be understood as a developing body of thought rather than a definitive reference work.",
      "Readers and AI agents are encouraged to consider publication dates, explore related articles and distinguish factual reporting from interpretation and speculation.",
    ].join("\n\n"),
    metadata: {
      source: "Ghost Content API",
      status: ["unavailable", "partial", "partial", "available"][metadataAvailable],
      publishedArticleCount: newest.value?.meta?.pagination?.total ?? oldest.value?.meta?.pagination?.total ?? null,
      publicationDateRange: {
        oldest: oldest.value?.posts?.[0]?.published_at ?? null,
        newest: newest.value?.posts?.[0]?.published_at ?? null,
      },
      principalTags: tags.value?.tags?.map((tag) => ({
        name: tag.name, slug: tag.slug, url: tag.url, articleCount: tag.count?.posts ?? null,
      })) ?? null,
    },
    languages: { primary: "English", source: "Author profile", note: "No per-article language breakdown is available." },
  };
}
