/**
 * The loopback shim that runs INSIDE the sandbox, beside the engine
 * (requirement 7). The sandbox has only `lo`; its sole way out is the two unix
 * sockets the bridge serves and the agent host binds in. The engine speaks
 * plain HTTP, so each socket gets a TCP port on 127.0.0.1 that relays bytes to
 * it unchanged:
 *
 *   127.0.0.1:<modelPort> ⇄ <socket dir>/model.sock
 *   127.0.0.1:<mcpPort>   ⇄ <socket dir>/mcp.sock
 *
 * It holds nothing: no URL beyond loopback, no credential. A byte relay, not
 * an HTTP proxy, so streaming (SSE) responses pass through untouched.
 */
import { createConnection, createServer, type Server, type Socket } from "node:net";

export const MODEL_SOCKET = "model.sock";
export const MCP_SOCKET = "mcp.sock";
export const DEFAULT_MODEL_PORT = 18431;
export const DEFAULT_MCP_PORT = 18432;

export interface ShimRoute {
  port: number;
  socketPath: string;
}

export interface Shim {
  ports: number[];
  stop(): Promise<void>;
}

function relay(route: ShimRoute, open: Set<Socket>): Promise<Server> {
  const server = createServer((client) => {
    const upstream = createConnection(route.socketPath);
    open.add(client).add(upstream);
    const end = () => {
      client.destroy();
      upstream.destroy();
      open.delete(client);
      open.delete(upstream);
    };
    client.on("close", end);
    upstream.on("close", end);
    client.on("error", end);
    upstream.on("error", end);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(route.port, "127.0.0.1", () => resolve(server));
  });
}

/** Listen on every route's port (0 picks a free one); resolves once all are listening. */
export async function startShim(routes: ShimRoute[]): Promise<Shim> {
  const open = new Set<Socket>();
  const servers = await Promise.all(routes.map((r) => relay(r, open)));
  return {
    ports: servers.map((s) => {
      const a = s.address();
      return typeof a === "object" && a !== null ? a.port : 0;
    }),
    stop: async () => {
      // Keep-alive connections would hold close() open forever.
      for (const s of open) s.destroy();
      await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
    },
  };
}
