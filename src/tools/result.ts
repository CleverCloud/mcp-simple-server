import { inspect, type InspectOptions } from "node:util";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import type { Config } from "../config.ts";

/** Builds a tool response holding a single text block */
export type TextResult = (text: string, isError?: boolean) => CallToolResult;

/**
 * Every tool response goes through the returned function: it masks the API
 * token, should some output echo it, then cuts the text to the output budget.
 */
export function createTextResult({
  apiToken,
  maxOutputLength,
}: Pick<Config, "apiToken" | "maxOutputLength">): TextResult {
  return (text, isError = false) => ({
    content: [{ type: "text", text: truncate(maskToken(text, apiToken), maxOutputLength) }],
    ...(isError && { isError: true }),
  });
}

/** Masks the API token; to apply before any cut, which could leave part of it */
export function maskToken(text: string, apiToken: string): string {
  return text.replaceAll(apiToken, "[REDACTED]");
}

/** Cuts `text` to at most `maxLength` characters, the truncation notice included */
function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const notice = `\n\n... (truncated to the ${maxLength} characters output budget)`;
  return `${cutText(text, maxLength - notice.length)}${notice}`.slice(0, maxLength);
}

/**
 * The first `length` code units of `text`, or one fewer rather than half of a
 * character, such as an emoji, that takes two
 */
export function cutText(text: string, length: number): string {
  const cut = text.slice(0, Math.max(0, length));
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

// Values to render may be huge, cyclic, or come with getters and custom
// inspectors that run code: none of them runs, and the output stays bounded
export const INSPECT_OPTIONS: InspectOptions = {
  depth: 6,
  maxArrayLength: 200,
  maxStringLength: 10_000,
  breakLength: 120,
  customInspect: false,
  getters: false,
};

/** Renders any value with the bounded options, never throwing */
export function inspectSafely(value: unknown): string {
  try {
    return inspect(value, INSPECT_OPTIONS);
  } catch {
    return "(cannot be rendered)";
  }
}
