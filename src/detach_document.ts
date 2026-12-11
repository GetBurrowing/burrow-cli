/**
 * THE SHARED SHAPE OF EVERY `--detach --json` DOCUMENT.
 *
 * `burrow claude`, `burrow codex` and `burrow hermes` each print one document
 * when started with `--detach --json`. The desktop app decodes them with ONE
 * decoder and extends it additively, so the fields every document carries are
 * declared once, here, and each verb's document extends this. A verb adds
 * fields (claude's `pane_state`, hermes's `outcome`); it never drops one.
 *
 *  - `session`: the tmux session, or null when the run stopped before naming it.
 *  - `state`: the session's three-way state (tmux.ts SessionState) once the
 *    launch settled; `none` when no session was reached.
 *  - `created`: whether THIS run created the session.
 *  - `human_steps`, `error`: as in every machine contract here.
 */
import type { HumanStep } from "./stamp_result.ts";
import type { SessionState } from "./tmux.ts";

export interface DetachBase {
  contract_version: 1;
  session: string | null;
  state: SessionState;
  created: boolean;
  human_steps: HumanStep[];
  error: { code: string; message: string } | null;
}

/** Every {@link DetachBase} field, for docs and tests to enumerate. */
export const DETACH_BASE_FIELDS = ["contract_version", "session", "state", "created", "human_steps", "error"] as const satisfies readonly (keyof DetachBase)[];

const STATES: readonly SessionState[] = ["live", "stale", "none"];

/** Whether a decoded document carries every {@link DetachBase} field with its type. Pure. */
export function isDetachBase(doc: unknown): doc is DetachBase {
  if (doc === null || typeof doc !== "object") return false;
  const d = doc as Record<string, unknown>;
  if (d.contract_version !== 1) return false;
  if (!(d.session === null || typeof d.session === "string")) return false;
  if (typeof d.state !== "string" || !STATES.includes(d.state as SessionState)) return false;
  if (typeof d.created !== "boolean") return false;
  if (!Array.isArray(d.human_steps)) return false;
  if (d.error !== null) {
    const e = d.error as Record<string, unknown> | undefined;
    if (e === undefined || typeof e !== "object" || typeof e.code !== "string" || typeof e.message !== "string") return false;
  }
  return true;
}
