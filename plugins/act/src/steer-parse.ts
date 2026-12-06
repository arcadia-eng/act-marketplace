export type SteerParseResult =
  | { ok: true; threadId: string; text: string }
  | { ok: false; error: string };

export function parseSteerArgs(input: string | readonly string[]): SteerParseResult {
  const raw = typeof input === "string" ? input.trim() : input.join(" ").trim();
  if (!raw) return { ok: false, error: "threadId and message are required" };
  const match = /^(\S+)\s+([\s\S]+)$/.exec(raw);
  if (!match) return { ok: false, error: "both threadId and message are required" };
  const threadId = match[1]!;
  const text = match[2]!.trim();
  if (!text) return { ok: false, error: "message is required" };
  return { ok: true, threadId, text };
}
