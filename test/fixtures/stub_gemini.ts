/**
 * A stand-in for Google's generateContent API as `burrow pi` reaches it:
 * through core's relay and the usage gateway. In-process (an injected fetch),
 * so nothing leaves the machine.
 *
 * It refuses with 400 what the real one refuses, so a wrong request fails a
 * test the way it would fail a customer's turn:
 *   - a thinking level the model does not take. The lists are Google's
 *     documentation plus a live check of all three models on 22 Dec 2026.
 *   - a function call returned without its thought signature.
 * `thinkingBudget` is ignored, because the gateway strips it.
 */
import type { FetchLike } from "../../src/pi/proxy.ts";

const ACCEPTED_LEVELS: Record<string, readonly string[]> = {
  "gemini-helium": ["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH"],
  "gemini-4-neon": ["LOW", "MEDIUM", "HIGH", "XHIGH"],
  "gemini-4-carbon": ["LOW", "MEDIUM", "HIGH"],
};
/** An id nobody has seen: only what every current Gemini 4 model takes. */
const COMMON_LEVELS = ["LOW", "MEDIUM", "HIGH"];

export interface Part {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown> };
}
export interface GeminiRequest {
  url: URL;
  model: string;
  headers: Record<string, string>;
  body: {
    contents: { role: string; parts: Part[] }[];
    systemInstruction?: unknown;
    tools?: { functionDeclarations: { name: string }[] }[];
    generationConfig?: { maxOutputTokens?: number; thinkingConfig?: { thinkingLevel?: string; thinkingBudget?: number; includeThoughts?: boolean } };
  };
  declared: string[];
  level: string | undefined;
  status: number;
}
export type Usage = { prompt: number; cached?: number; output?: number; thoughts?: number };
export interface Chunk {
  parts?: Part[];
  finish?: string;
  usage?: Usage;
}
export type Answer = Chunk[] | { status: number; body: string };

export const SIGNATURE = Buffer.from("stub-signature").toString("base64");
export const call = (name: string, args: Record<string, unknown>): Part => ({ functionCall: { name, args }, thoughtSignature: SIGNATURE });

const invalid = (message: string) => new Response(JSON.stringify({ error: { code: 400, message, status: "INVALID_ARGUMENT" } }), { status: 400, headers: { "content-type": "application/json" } });

function sse(chunks: Chunk[]): Response {
  const body = chunks
    .map((c) => {
      const u = c.usage;
      return `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: c.parts ?? [] }, ...(c.finish !== undefined ? { finishReason: c.finish } : {}) }],
        ...(u !== undefined
          ? {
              usageMetadata: {
                promptTokenCount: u.prompt,
                ...(u.cached !== undefined ? { cachedContentTokenCount: u.cached } : {}),
                ...(u.output !== undefined ? { candidatesTokenCount: u.output } : {}),
                ...(u.thoughts !== undefined ? { thoughtsTokenCount: u.thoughts } : {}),
                totalTokenCount: u.prompt + (u.output ?? 0) + (u.thoughts ?? 0),
              },
            }
          : {}),
      })}\r\n\r\n`;
    })
    .join("");
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

export class StubGemini {
  readonly requests: GeminiRequest[] = [];
  /** What the next requests are answered with. Swapped by the test between turns. */
  answer: (req: GeminiRequest) => Answer = () => [{ parts: [{ text: "OK" }], finish: "STOP" }];

  /** Requests under `origin` go here; `other` takes the rest (the install's MCP). */
  fetch(origin: string, other: FetchLike): FetchLike {
    return async (input, init) => {
      if (!input.startsWith(origin)) return await other(input, init);
      const url = new URL(input);
      const headers: Record<string, string> = {};
      new Headers(init.headers).forEach((v, k) => (headers[k] = v));
      const body = JSON.parse(new TextDecoder().decode(init.body as ArrayBuffer)) as GeminiRequest["body"];
      const model = /\/models\/([^/:]+):(?:streamGenerateContent|generateContent)$/.exec(url.pathname)?.[1] ?? "";
      const level = body.generationConfig?.thinkingConfig?.thinkingLevel;
      const req: GeminiRequest = { url, model, headers, body, level, declared: (body.tools ?? []).flatMap((t) => t.functionDeclarations.map((f) => f.name)), status: 200 };
      this.requests.push(req);
      const res = this.respond(req);
      req.status = res.status;
      return res;
    };
  }

  private respond(req: GeminiRequest): Response {
    if (req.model === "") return invalid("no such model or action");
    if (req.level !== undefined && !(ACCEPTED_LEVELS[req.model] ?? COMMON_LEVELS).includes(req.level)) {
      return invalid(`Thinking level ${req.level} is not supported for this model.`);
    }
    for (const turn of req.body.contents) {
      if (turn.parts.some((p) => p.functionCall !== undefined) && !turn.parts.some((p) => p.functionCall !== undefined && p.thoughtSignature === SIGNATURE)) {
        return invalid("Function call is missing a thought_signature.");
      }
    }
    const a = this.answer(req);
    return Array.isArray(a) ? sse(a) : new Response(a.body, { status: a.status, headers: { "content-type": "application/json" } });
  }
}
