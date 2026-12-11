import { expect, spyOn, test } from "bun:test";
import { PageCursors } from "../src/sanitize";

test("page handles are limited to one binding and tool and expire", () => {
  const clock = spyOn(performance, "now").mockReturnValue(0);
  try {
    const cursors = new PageCursors();
    const handle = cursors.issue("binding-a", "list_sandboxes", "provider-value");
    expect(handle).toMatch(/^cur_[a-f0-9]{32}$/);
    expect(cursors.resolve("binding-a", "list_sandboxes", handle)).toBe("provider-value");
    expect(() => cursors.resolve("binding-b", "list_sandboxes", handle)).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
    expect(() => cursors.resolve("binding-a", "list_snapshots", handle)).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
    clock.mockReturnValue(15 * 60 * 1000);
    expect(() => cursors.resolve("binding-a", "list_sandboxes", handle)).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
  } finally {
    clock.mockRestore();
  }
});

test("page handles evict the oldest entry at capacity", () => {
  const cursors = new PageCursors();
  const first = cursors.issue("binding-a", "list_sandboxes", "first");
  const handles = Array.from({ length: 512 }, () => cursors.issue("binding-a", "list_sandboxes", "next"));
  expect(() => cursors.resolve("binding-a", "list_sandboxes", first)).toThrow(expect.objectContaining({ code: "invalid_arguments" }));
  expect(cursors.resolve("binding-a", "list_sandboxes", handles[0]!)).toBe("next");
});
