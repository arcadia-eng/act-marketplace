import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validateListings } from "./scripts/validate-listings";

const root = dirname(fileURLToPath(import.meta.url));
const feed = JSON.parse(readFileSync(join(root, "listings.json"), "utf8"));
const pkg = JSON.parse(readFileSync(join(root, "servers/act-mcp/package.json"), "utf8")) as { version: string };

function mutated(mutate: (listing: Record<string, unknown>) => void, id: string): unknown {
  const clone = structuredClone(feed) as { listings: Record<string, unknown>[] };
  mutate(clone.listings.find(l => l.id === id)!);
  return clone;
}

test("a github plugin listing with a mutable tag ref fails", () => {
  for (const ref of ["boat-v1.0.0", "main", "0".repeat(40), "a".repeat(39)]) {
    const tagged = mutated(l => {
      (l.source as Record<string, unknown>).ref = ref;
    }, "boat");
    expect(validateListings(tagged, pkg.version).length).toBeGreaterThan(0);
  }
});

type Target = Record<string, unknown>;
const target = (l: Record<string, unknown>) => (l.install as Target[])[0]!;

test("an act target that runs a command, skips https or names no sign-in policy fails", () => {
  const shapes: ((t: Target) => void)[] = [
    t => { t.transport = "stdio"; t.command = "sh"; delete t.url; },
    t => { t.url = "http://gmailmcp.googleapis.com/mcp/v1"; },
    t => { t.auth = { type: "oauth", clientId: "x" }; },
    t => { t.auth = { type: "oauth2-pkce", scope: "mcp" }; },
  ];
  for (const shape of shapes)
    expect(validateListings(mutated(l => shape(target(l)), "gmail"), pkg.version).length).toBeGreaterThan(0);
});

test("rejects raw account identifiers in the audience", () => {
  expect(validateListings(mutated(l => { l.audience = ["usr_owner"]; }, "gmail"), pkg.version).length).toBeGreaterThan(0);
});

test("rejects a connector that redirects the sign-in target", () => {
  expect(validateListings(mutated(l => { target(l).url = "https://example.com/mcp"; }, "gmail"), pkg.version).length).toBeGreaterThan(0);
});
