// 在 workerd（Cloudflare 的實際執行環境）裡跑工具，用假的 Google API。
// 用途：確認 MCP SDK 與 jose 在 Workers 上能執行（例如不能用 eval）。
//   npx wrangler dev test/workerd-harness.js --port 8788
// 然後對 http://127.0.0.1:8788/mcp 送 JSON-RPC。不需要登入，也不連任何真實服務。
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { buildServer } from "../src/tools.js";
import { fakeGoogle, UID } from "./fixtures.mjs";

export default {
  async fetch(request) {
    const server = buildServer({
      props: { uid: UID, firebaseRefreshToken: "fake" },
      origin: "http://127.0.0.1",
      fetchImpl: fakeGoogle().fetchImpl,
    });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};
