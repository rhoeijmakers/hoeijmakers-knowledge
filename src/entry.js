// Worker entry module. It is separate from index.js because `cloudflare:workers`
// only exists inside the Workers runtime, and the tests import index.js in Node.
import { WorkerEntrypoint } from "cloudflare:workers";
import { searchBlog } from "./read.js";

export { default } from "./index.js";

// Internal search for the private usage dashboard, which re-runs a search through a
// service binding. A named entrypoint has no route, so it is not reachable over HTTP,
// and searchBlog records no usage events.
export class InternalSearch extends WorkerEntrypoint {
  searchBlog(query, topK = 5) {
    return searchBlog(String(query), Math.min(Math.max(Number(topK) || 5, 1), 10), this.env);
  }
}
