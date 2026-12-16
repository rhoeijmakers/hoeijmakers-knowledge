// lib/schema.js
//
// The record contract. Every writer (src/write.js, scripts/ingest) and every
// reader (src/read.js, scripts/reconcile) imports the shapes and helpers from
// here instead of re-deriving them. If a field name needs to change, it
// changes in exactly one place.
//
// `post` throughout is a Ghost Content API post object (fields: id, slug,
// title, url, excerpt, html, tags, published_at, updated_at — Ghost's own
// API is snake_case; that's Ghost's contract, not ours).
//
// publishedAt is camelCase to match what's already live in the production
// Algolia index (see CLAUDE.md / project notes for why).

export const EMBEDDING_MODEL = "@cf/baai/bge-base-en-v1.5";

// The embedding model reads at most 512 tokens and silently drops the rest.
// 300 words plus the title and tags stays within that for nearly every chunk.
export const CHUNK_WORDS = 300;

// bge models expect this in front of a search query, but not in front of the
// indexed passages.
export const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

// Vectorize rejects a larger topK when a query returns metadata.
export const VECTORIZE_MAX_TOP_K = 50;

// Vectorize caps individual metadata string values; keep the stored excerpt
// well under that so upserts never fail on an oversized field.
export const VECTORIZE_TEXT_LIMIT = 1000;

// Algolia's free plan caps a record at 10KB, measured on its JSON. Longer
// posts are split over several records, with some headroom below the cap.
export const ALGOLIA_RECORD_BYTES = 9500;

// Ghost pages indexed alongside the posts, by slug. A page goes to Algolia only, marked with
// `type: "page"`, so the website search box (and Algolia Query Rules there) can return it. It never
// goes to Vectorize, and the MCP search skips it: agents get the author profile from about_author.
export const INDEXED_PAGE_SLUGS = ["about"];
export const PAGE_TYPE = "page";
export function isIndexedPage(page) {
  return INDEXED_PAGE_SLUGS.includes(page?.slug);
}
export function stripHtml(html) {
  return (html || "")
    .replace(/<!\[CDATA\[/g, "")
    .replace(/\]\]>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(parseInt(code, 10)))
    .replace(/\s+/g, " ")
    .trim();
}

// Bookmark cards describe linked pages rather than the article being indexed.
// Embedded styles and scripts are code that stripping tags would leave behind.
function articleText(html) {
  const withoutCode = (html || "").replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
  const withoutBookmarks = withoutCode.replace(
    /<figure\b((?:"[^"]*"|'[^']*'|[^'">])*)>[\s\S]*?<\/figure\s*>/gi,
    (figure, attributes) => {
      const classes = /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attributes);
      return (classes?.[1] ?? classes?.[2] ?? classes?.[3] ?? "").split(/\s+/).includes("kg-bookmark-card")
        ? " "
        : figure;
    },
  );
  return stripHtml(withoutBookmarks);
}

export function chunkText(text, size = CHUNK_WORDS) {
  if (!text) return [];
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const chunks = [];
  for (let i = 0; i < words.length; i += size) {
    chunks.push(words.slice(i, i + size).join(" "));
  }
  return chunks;
}

// Ghost tags come back as [{ name, slug, ... }, ...]; flatten to plain
// strings once, here, so no caller has to know the shape.
export function flattenTags(tags) {
  return (tags || [])
    .map((t) => (typeof t === "string" ? t : t?.name))
    .filter(Boolean);
}

const encoder = new TextEncoder();

// Bytes a string occupies inside a JSON string, without the quotes.
function jsonBytes(value) {
  return encoder.encode(JSON.stringify(value)).length - 2;
}

// Split on word boundaries so each piece fits the byte budget. A single word
// too large for one piece (e.g. a data URL) is cut by characters.
function splitByBytes(text, budget) {
  const maxChars = Math.floor(budget / 6); // JSON escapes take at most 6 bytes
  const words = text.split(" ").flatMap((word) => {
    if (jsonBytes(word) <= budget) return [word];
    const chars = Array.from(word);
    const parts = [];
    for (let i = 0; i < chars.length; i += maxChars) parts.push(chars.slice(i, i + maxChars).join(""));
    return parts;
  });

  const pieces = [];
  let piece = [];
  let size = 0;
  for (const word of words) {
    const bytes = jsonBytes(word);
    if (piece.length && size + 1 + bytes > budget) {
      pieces.push(piece.join(" "));
      piece = [];
      size = 0;
    }
    size += (piece.length ? 1 : 0) + bytes;
    piece.push(word);
  }
  pieces.push(piece.join(" "));
  return pieces;
}

export function algoliaObjectId(postId, index) {
  return index === 0 ? postId : `${postId}#${index}`;
}

export function postIdFromAlgoliaId(objectID) {
  return objectID.split("#")[0];
}

// The Algolia records for one post. Keyed on post.id (stable across slug
// renames), not slug. The first record's objectID is the post id itself; the
// index groups records on `postId` so a post appears once in results.
// `totalRecords` lets the write path find records to remove later. Pages pass
// `{ type: PAGE_TYPE }`; posts carry no `type`, so their records are unchanged.
export function toAlgoliaRecords(post, { type } = {}) {
  const shared = {
    ...(type && { type }),
    postId: post.id,
    slug: post.slug,
    title: post.title || "",
    url: post.url,
    excerpt: post.excerpt || "",
    tags: flattenTags(post.tags),
    publishedAt: post.published_at,
    updatedAt: post.updated_at,
  };
  // Measured with generous placeholders for the per-record fields.
  const overhead = encoder.encode(
    JSON.stringify({ objectID: `${post.id}#999`, ...shared, totalRecords: 999, content: "" }),
  ).length;
  const budget = Math.max(ALGOLIA_RECORD_BYTES - overhead, 1000);
  const pieces = splitByBytes(articleText(post.html), budget);

  return pieces.map((content, i) => ({
    objectID: algoliaObjectId(post.id, i),
    ...shared,
    content,
    totalRecords: pieces.length,
  }));
}

export function vectorizeChunkId(postId, index) {
  return `${postId}#${index}`;
}

// The array of Vectorize chunks for one post: { id, text, metadata }.
// `text` is what gets embedded: the title and public tags, then the chunk.
// `metadata.text` is the chunk alone, capped for storage. Caller (src/write.js,
// scripts/ingest) embeds `text` via EMBEDDING_MODEL and attaches the resulting
// `values` before upserting.
export function toVectorizeChunks(post) {
  const fullText = articleText(post.html);
  const pieces = chunkText(fullText);
  const allTags = flattenTags(post.tags);
  const tags = allTags.join(", ");
  // Ghost's internal tags start with "#" and say nothing to a reader.
  const publicTags = allTags.filter((tag) => !tag.startsWith("#")).join(", ");
  const header = [post.title, publicTags].filter(Boolean).join(". ");
  const totalChunks = pieces.length;

  return pieces.map((chunk, i) => ({
    id: vectorizeChunkId(post.id, i),
    text: header ? `${header}\n${chunk}` : chunk,
    metadata: {
      title: post.title || "",
      url: post.url,
      slug: post.slug,
      tags,
      publishedAt: post.published_at,
      text: chunk.slice(0, VECTORIZE_TEXT_LIMIT),
      chunkIndex: i,
      totalChunks,
    },
  }));
}

// All chunk IDs for a post, given how many chunks it currently has in
// Vectorize. Used to delete every chunk on unpublish/delete.
export function allVectorizeIds(postId, totalChunks) {
  return Array.from({ length: totalChunks }, (_, i) => vectorizeChunkId(postId, i));
}

// Vectorize has no delete-by-prefix. When a post shrinks from N chunks to
// M (M < N), the trailing (N - M) chunks from the old version are orphaned
// unless explicitly deleted. Compare metadata.totalChunks from an existing
// chunk (read before upsert) against the freshly-built chunk count to find
// what to clean up.
export function staleVectorizeIds(postId, oldTotalChunks, newTotalChunks) {
  const ids = [];
  for (let i = newTotalChunks; i < oldTotalChunks; i++) {
    ids.push(vectorizeChunkId(postId, i));
  }
  return ids;
}
