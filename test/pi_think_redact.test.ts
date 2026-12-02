/**
 * The two pure filters between the engine and anything a person reads:
 * reasoning stripping (requirement 2) and the output redactor (requirement 5).
 */
import { describe, expect, test } from "bun:test";
import { makeRedactor, REDACTED } from "../src/pi/redact.ts";
import { finalText, stripThinking } from "../src/pi/think.ts";
import { canary } from "./leak-scan.ts";

describe("requirement 2: stripThinking / finalText", () => {
  test("a closed <think> block is removed", () => {
    expect(stripThinking("<think>plan the answer</think>The answer is 4.")).toBe("The answer is 4.");
  });

  test("several blocks, multi-line, any case", () => {
    expect(stripThinking("A <THINK>x\ny</THINK> B <think>z</think> C")).toBe("A  B  C");
  });

  test("a leading unclosed <think> block is all thinking: nothing posts", () => {
    expect(stripThinking("<think>I ran out of tokens while")).toBe("");
  });

  test("an unclosed block after an answer drops only the thinking", () => {
    expect(stripThinking("Answer first. <think>and then trailing thought")).toBe("Answer first.");
  });

  test("a close with no opening tag (opening tag in the prompt) drops what precedes it", () => {
    expect(stripThinking("reasoning that started in the template</think>\nFinal.")).toBe("Final.");
  });

  test("text that is only thinking strips to empty", () => {
    expect(stripThinking("  <think>only</think>  ")).toBe("");
  });

  test("plain text passes unchanged", () => {
    expect(stripThinking("No tags here.")).toBe("No tags here.");
  });

  test("finalText reads text blocks only: a separate reasoning (thinking) block is dropped", () => {
    expect(
      finalText([
        { type: "thinking", thinking: "SECRET-REASONING-FIELD" },
        { type: "text", text: "ANSWER-AFTER-REASONING" },
      ]),
    ).toBe("ANSWER-AFTER-REASONING");
  });

  test("finalText strips inline thinking across text blocks", () => {
    expect(finalText([{ type: "text", text: "<think>a" }, { type: "text", text: "b</think>OK" }])).toBe("OK");
  });

  test("finalText of no content is empty", () => {
    expect(finalText([])).toBe("");
    expect(finalText(undefined)).toBe("");
  });
});

describe("requirement 5: the redactor", () => {
  const key = canary("endpoint-key");
  const token = canary("runtime-token");
  const r = makeRedactor([key, token]);

  test("the configured key and the runtime token are replaced wherever they appear", () => {
    const out = r(`key=${key}; token in prose ${token} and glued:${key}x`);
    expect(out).not.toContain(key);
    expect(out).not.toContain(token);
    expect(out).toContain(REDACTED);
  });

  test("any Bearer value", () => {
    expect(r("Authorization: Bearer abc.def-ghi_unknown")).toBe(`Authorization: Bearer ${REDACTED}`);
  });

  test("sk-shaped keys", () => {
    expect(r("using sk-proj-AbCdEf123456789 now")).toBe(`using ${REDACTED} now`);
  });

  test("URL userinfo", () => {
    expect(r("fetch https://user:hunter2pass@models.example/v1 failed")).toBe(`fetch https://${REDACTED}@models.example/v1 failed`);
  });

  test("a token query parameter", () => {
    expect(r("wss://x.example/runtime/ws/websocket?runtime_id=a&token=zzz9&vsn=2")).toBe(`wss://x.example/runtime/ws/websocket?runtime_id=a&token=${REDACTED}&vsn=2`);
  });

  test("JSON apiKey / token values", () => {
    expect(r('{"apiKey":"abc123xyz","token": "t0k3n-value","model":"m"}')).toBe(`{"apiKey":"${REDACTED}","token": "${REDACTED}","model":"m"}`);
  });

  test("YAML apiKey / api_key / token values", () => {
    expect(r("  apiKey: plainvalue123")).toBe(`  apiKey: ${REDACTED}`);
    expect(r("api_key: 'quoted-value'")).toBe(`api_key: '${REDACTED}'`);
    expect(r("token=abc")).toBe(`token=${REDACTED}`);
  });

  test("a line with nothing secret is unchanged", () => {
    expect(r("model stub-model listed, 1 provider")).toBe("model stub-model listed, 1 provider");
  });

  test("a value too short to be a credential is not replaced literally", () => {
    expect(makeRedactor(["ab"])("a cab")).toBe("a cab");
  });
});
