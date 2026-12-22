/** A Burrow tools endpoint for tests: one tool, over real HTTP, that can be taken away and brought back on the same port. */
export interface StubToolsMcp {
  /** The install's address (the endpoint is `<url>/mcp`). */
  url: string;
  /** JSON-RPC methods asked for so far. */
  methods: string[];
  up(): void;
  down(): void;
}

export function stubToolsMcp(): StubToolsMcp {
  const methods: string[] = [];
  const serve = (port: number) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port,
      async fetch(req) {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const m = (await req.json()) as { id?: number; method: string; params?: { protocolVersion?: string } };
        methods.push(m.method);
        if (m.id === undefined) return new Response(null, { status: 202 });
        const result =
          m.method === "initialize"
            ? { protocolVersion: m.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "burrow", version: "0" } }
            : { tools: [{ name: "tasks_list", description: "List tasks", inputSchema: { type: "object", properties: {} } }] };
        return Response.json({ jsonrpc: "2.0", id: m.id, result });
      },
    });
  let server: ReturnType<typeof serve> | null = serve(0);
  const port = server.port as number;
  return {
    url: `http://127.0.0.1:${port}`,
    methods,
    up: () => void (server ??= serve(port)),
    down: () => {
      void server?.stop(true);
      server = null;
    },
  };
}
