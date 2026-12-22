/**
 * What of an engine's final assistant message is posted (requirement 2).
 *
 * Reasoning reaches the bridge in two shapes, both measured against pi 1.7.0:
 *
 *  - a SEPARATE FIELD: an OpenAI-compatible server's `reasoning_content` lands
 *    as its own `{ type: "thinking" }` content block. Only `text` blocks are
 *    ever read, so it is dropped by construction.
 *  - INLINE: a model that writes `<think>…</think>` into its text keeps it
 *    there; pi passes it through. {@link stripThinking} removes it, including
 *    a block that was never closed (the model ran out of tokens mid-thought),
 *    and the closing-tag-only shape some chat templates produce (the opening
 *    tag sat in the prompt, so the output starts mid-thought).
 *
 * Text that is ONLY thinking strips to "", and the bridge posts nothing.
 */

/** One content block of a pi assistant message. Only `text` is ever posted. */
export interface ContentBlock {
  type: string;
  text?: string;
  thinking?: string;
}

const CLOSED = /<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi;
const UNCLOSED = /<think(?:ing)?>[\s\S]*$/i;
const CLOSE_ONLY = /^[\s\S]*?<\/think(?:ing)?>/i;

export function stripThinking(text: string): string {
  let out = text.replace(CLOSED, "");
  // An opening tag with no close: everything after it is thinking.
  out = out.replace(UNCLOSED, "");
  // A close with no opening tag (the opening was in the prompt): everything before it is.
  if (/<\/think(?:ing)?>/i.test(out)) out = out.replace(CLOSE_ONLY, "");
  return out.trim();
}

/** The postable text of a final assistant message: its `text` blocks, thinking stripped. */
export function finalText(content: readonly ContentBlock[] | string | undefined): string {
  if (typeof content === "string") return stripThinking(content);
  if (!Array.isArray(content)) return "";
  const text = content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
  return stripThinking(text);
}

/** Added to an answer that ran into the output limit. Plain words: no limits, tokens or costs. */
export const CUT_OFF_LINE = "My answer was cut off before I finished it.";

/** A cut-off answer as it is posted: what there is of it, then one line saying so. */
export function withCutOffLine(partial: string): string {
  if (partial === "") return CUT_OFF_LINE;
  // A code block left open would swallow the line.
  let open: string | null = null;
  for (const line of partial.split("\n")) {
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence === null) continue;
    const [, mark, rest] = fence as unknown as [string, string, string];
    if (open === null) open = mark;
    else if (mark[0] === open[0] && mark.length >= open.length && rest.trim() === "") open = null;
  }
  return `${partial}${open === null ? "" : `\n${open}`}\n\n${CUT_OFF_LINE}`;
}
