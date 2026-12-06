import { describe, expect, test } from "bun:test";
import { parseSteerArgs } from "./steer-parse";

describe("parseSteerArgs", () => {
  test("splits threadId and message text", () => {
    expect(parseSteerArgs("thr_123 please add a unit test")).toEqual({
      ok: true,
      threadId: "thr_123",
      text: "please add a unit test",
    });
    expect(parseSteerArgs(["thr_123", "line one", "line two"])).toEqual({
      ok: true,
      threadId: "thr_123",
      text: "line one line two",
    });
  });

  test("rejects missing threadId or empty message", () => {
    expect(parseSteerArgs("")).toMatchObject({ ok: false });
    expect(parseSteerArgs("thr_123")).toMatchObject({ ok: false });
    expect(parseSteerArgs(["thr_123", "   "])).toMatchObject({ ok: false });
  });
});
