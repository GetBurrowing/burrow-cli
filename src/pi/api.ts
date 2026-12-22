/**
 * The model wires `burrow pi` can have its engine speak, and the values that
 * belong to Google's native one (`google-generative-ai`, core task 01a29ad3).
 *
 * The names are the engine's own `api` ids. An agent host that sets nothing
 * gets {@link OPENAI_API}, and everything generated for it stays as it was.
 */
export const OPENAI_API = "openai-completions";
export const GOOGLE_API = "google-generative-ai";
export const MODEL_APIS = [OPENAI_API, GOOGLE_API] as const;
export type ModelApi = (typeof MODEL_APIS)[number];

export const GOOGLE_CONTEXT_WINDOW = 1_048_576;
/**
 * Output limit per request, thinking included. Deliberately far below what the
 * models allow: the usage gateway sets aside the cost of the FULL limit for
 * every request until it settles, and at 65,536 that was 14 to 180 times what
 * the request really cost, so a small balance would be refused for nothing.
 * It is also under every current Gemini model's own limit (the smallest is 32,768).
 */
export const GOOGLE_MAX_TOKENS = 16_384;

/**
 * The thinking level asked for, and the engine levels switched off.
 *
 * Google answers 400 to a level the model does not take, which would fail every
 * turn. Low, medium and high are the levels every current Gemini 4 model takes;
 * medium is the one tool choice was measured at with the real models. `minimal`
 * is refused by some, and `xhigh` (which the engine offers only when it is
 * mapped) by others, so neither may ever be sent, whatever the engine is asked for.
 *
 * The engine picks Google's level field from the model ID, and no model entry
 * can change that: for an id with no version in it (`gemini-helium`) it sends
 * only a token budget (-1, "decide yourself"), which the gateway strips. Such a
 * model runs at Google's own default level. So an id nobody has seen yet gets
 * medium, or no level at all; both are safe.
 */
export const GOOGLE_THINKING_LEVEL = "medium";
export const GOOGLE_THINKING_LEVEL_MAP = { off: null, minimal: null } as const;

/** How long the endpoint may take to send its first headers: a high thinking level can be slow. Matches core's relay. */
export const GOOGLE_ENDPOINT_TIMEOUT_MS = 600_000;
/** The engine's own idle limit (300 s by default) must outlast the bridge's, or it gives up first. */
export const GOOGLE_ENGINE_IDLE_TIMEOUT_MS = GOOGLE_ENDPOINT_TIMEOUT_MS + 30_000;

/** The engine's tool that finds and loads `deferred` MCP tools. */
export const TOOL_SEARCH = "tool_search";
/** Lists the server in the engine's system prompt, so the model knows what to search for. */
export const BURROW_DESCRIPTION = "Burrow, the team's workspace: its tasks, projects, chat messages, notes, people and files.";

/** Request headers of the engine's Google client that stop at the bridge: a (placeholder) key, and client telemetry. */
export const GOOGLE_DROP_HEADERS: readonly string[] = ["x-goog-api-key", "x-goog-api-client"];
/** Google also takes a key in the URL; none is ever forwarded. */
export const GOOGLE_KEY_PARAM = "key";

/**
 * Cut-off answers in a row that asked for a tool before the bridge stops the
 * turn. The engine never runs a cut-off tool call: it tells the model to send
 * it again, with no limit of its own, so a model that keeps writing too much
 * would go round for ever while the person sees nothing.
 */
export const MAX_CUT_OFF_TOOL_CALLS = 3;
