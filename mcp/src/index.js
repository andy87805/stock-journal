// stock-journal 唯讀 MCP 連接器（Cloudflare Worker）。
//
//   /mcp             MCP 端點（Streamable HTTP），需要 OAuth access token
//   /authorize       登入 + 同意頁（authorize.js）
//   /oauth/token     由 workers-oauth-provider 處理
//   /oauth/register  動態註冊（Claude 的自訂連接器用這個註冊自己）
//   /.well-known/... OAuth 探索文件，由 workers-oauth-provider 產生
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { handleAuthorize } from "./authorize.js";
import { SCOPE } from "./policy.js";
import { buildServer } from "./tools.js";

const DAY = 86400;

const mcpHandler = {
  async fetch(request, env, ctx) {
    // 無狀態：每個請求建一個 server，不需要 Durable Object，也不保留任何資料。
    const server = buildServer({ props: ctx.props, origin: new URL(request.url).origin });
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(request);
  },
};

const defaultHandler = {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/authorize") return handleAuthorize(request, env);
    if (url.pathname === "/") {
      return new Response("stock-journal 唯讀 MCP 連接器。請在 Claude 的「自訂連接器」加入 " + url.origin + "/mcp", {
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
};

// resource（token 的 audience）必須是對外的網址。PUBLIC_URL 有設就用它，
// 否則用實際收到請求的網域（Worker 只會收到自己路由上的請求）。
const providers = new Map();
function providerFor(origin) {
  if (!providers.has(origin)) {
    providers.set(
      origin,
      new OAuthProvider({
        apiRoute: "/mcp",
        apiHandler: mcpHandler,
        defaultHandler,
        authorizeEndpoint: "/authorize",
        tokenEndpoint: "/oauth/token",
        clientRegistrationEndpoint: "/oauth/register",
        scopesSupported: [SCOPE],
        requiredScopes: [SCOPE],
        resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: "stock-journal" },
        accessTokenTTL: 3600,
        // 預設 grant 在 30 天後一律失效，每週排程會每個月被迫重新登入。
        // 改成閒置制：每次 refresh 往後延 45 天，每週有在用就不會過期；停用超過 45 天才要重連。
        refreshTokenTTL: 90 * DAY,
        refreshTokenIdleTTL: 45 * DAY,
      }),
    );
  }
  return providers.get(origin);
}

export default {
  fetch(request, env, ctx) {
    const origin = env.PUBLIC_URL ? new URL(env.PUBLIC_URL).origin : new URL(request.url).origin;
    return providerFor(origin).fetch(request, env, ctx);
  },
};
