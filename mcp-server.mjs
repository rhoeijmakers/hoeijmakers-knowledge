#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const SEARCH_URL = "https://hoeijmakers-search.rob-hoeijmakers.workers.dev/search";

const server = new Server(
  { name: "hoeijmakers-search", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "search_blog",
      description:
        "Search hoeijmakers.net blog posts using semantic (vector) search. Returns relevant passages with titles, URLs, tags and published dates.",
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
    },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { query, top = 5 } = request.params.arguments;

  const url = new URL(SEARCH_URL);
  url.searchParams.set("q", query);
  url.searchParams.set("top", String(Math.min(Math.max(1, top), 10)));

  const response = await fetch(url.toString());
  const text = await response.text();

  if (!response.ok) {
    return {
      content: [{ type: "text", text: `Search failed (${response.status}): ${text}` }],
      isError: true,
    };
  }

  return { content: [{ type: "text", text }] };
});

const transport = new StdioServerTransport();
await server.connect(transport);
