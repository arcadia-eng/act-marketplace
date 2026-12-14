import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

export interface Feed {
  schemaVersion: number;
  listings: {
    id: string;
    kind: string;
    version: string;
    homepage: string;
    icon: string;
    iconDark?: string;
    source: { type: string; ref?: string; path?: string };
    install: { host: string; transport: string; url?: string; command?: string }[];
  }[];
}

function httpsUrl(v: string): string | null {
  try {
    return new URL(v).protocol === "https:" ? null : "must be an https URL";
  } catch {
    return "must be an https URL";
  }
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(join(root, path), "utf8"));

function iconProblems(l: Feed["listings"][number], field: "icon" | "iconDark", value: string): string[] {
  const where = `listing ${l.id}`;
  const tag = `${l.id}-v${l.version}`;
  const marker = `@${tag}/assets/`;
  const idx = value.indexOf(marker);
  if (idx < 0) {
    return [`${where}: ${field} must be pinned to @${tag}/assets/`];
  }
  const rel = value.slice(idx + marker.length);
  if (!rel || rel.includes("..") || rel.startsWith("/")) {
    return [`${where}: ${field} has invalid asset path "${rel}"`];
  }
  if (!existsSync(join(root, "assets", rel))) {
    return [`${where}: ${field} references missing asset assets/${rel}`];
  }
  return [];
}

function connectorProblems(l: Feed["listings"][number]): string[] {
  const where = `listing ${l.id}`;
  const dir = l.source.path!;
  if (dir !== `connectors/${l.id}`) return [`${where}: source.path must be connectors/${l.id}`];
  if (!existsSync(join(root, dir, "plugin.json")) || !existsSync(join(root, dir, "mcp.json")))
    return [`${where}: ${dir} needs plugin.json and mcp.json`];
  const errors: string[] = [];
  const plugin = readJson(`${dir}/plugin.json`) as { name?: string; version?: string; license?: string };
  if (plugin.name !== l.id) errors.push(`${where}: plugin.json name ${plugin.name} != ${l.id}`);
  if (plugin.version !== l.version) errors.push(`version drift: listing ${l.id} ${l.version} != plugin.json ${plugin.version}`);
  if (plugin.license !== "MIT") errors.push(`${where}: plugin.json license must be MIT`);
  if (l.source.ref !== `${l.id}-v${l.version}`) errors.push(`${where}: source.ref ${l.source.ref} != ${l.id}-v${l.version}`);
  const servers = Object.values((readJson(`${dir}/mcp.json`) as { mcpServers?: Record<string, { url?: string }> }).mcpServers ?? {});
  const dialed = l.install.filter(t => t.host === "act").map(t => t.url);
  if (servers.length !== 1 || dialed.length !== 1 || servers[0]!.url !== dialed[0])
    errors.push(`${where}: mcp.json must name the one url its act install target dials`);
  return errors;
}

export function validateListings(feed: unknown, pkgVersion: string): string[] {
  const errors: string[] = [];
  const schema = JSON.parse(readFileSync(join(root, "listings.schema.json"), "utf8"));
  const ajv = new Ajv2020({ allErrors: true });
  const validate = ajv.compile(schema);
  if (!validate(feed)) {
    for (const e of validate.errors ?? []) errors.push(`schema: ${e.instancePath || "(root)"}: ${e.message}`);
    return errors;
  }
  const typed = feed as Feed;
  const ids = new Set<string>();
  for (const l of typed.listings) {
    const where = `listing ${l.id}`;
    if (ids.has(l.id)) errors.push(`duplicate listing id: ${l.id}`);
    ids.add(l.id);
    for (const [k, v] of [["homepage", l.homepage], ["icon", l.icon], ["iconDark", l.iconDark]] as const) {
      if (v !== undefined) {
        const problem = httpsUrl(v);
        if (problem) errors.push(`${where}: ${k} ${problem} (got "${v}")`);
      }
    }
    errors.push(...iconProblems(l, "icon", l.icon));
    if (l.iconDark !== undefined) errors.push(...iconProblems(l, "iconDark", l.iconDark));
    for (const [i, t] of l.install.entries()) {
      if (t.transport === "http") {
        if (t.url === undefined) errors.push(`${where}: install[${i}] (http) needs a url`);
        else {
          try {
            const u = new URL(t.url);
            if (u.protocol !== "https:" && u.protocol !== "http:") errors.push(`${where}: install[${i}].url must be http(s)`);
            if (t.host === "act" && u.protocol !== "https:") errors.push(`${where}: install[${i}].url for the act host must be https`);
          } catch {
            errors.push(`${where}: install[${i}].url must be a parseable http(s) URL (got "${t.url}")`);
          }
        }
      } else if (t.transport === "stdio" && t.command === undefined) {
        errors.push(`${where}: install[${i}] (stdio) needs a command`);
      }
    }
    if (l.source.type === "github" && l.source.path?.startsWith("connectors/")) errors.push(...connectorProblems(l));
    if (l.kind === "plugin" && l.source.type === "github" && !/^[0-9a-f]{40}$/.test(l.source.ref ?? "")) {
      errors.push(`${where}: source.ref must be an immutable 40-char commit SHA (got "${l.source.ref ?? ""}")`);
    }
  }
  const mcp = typed.listings.find(l => l.id === "act-mcp");
  if (!mcp) {
    errors.push("the act-mcp listing is missing");
    return errors;
  }
  if (mcp.version !== pkgVersion) errors.push(`version drift: listing ${mcp.version} != package ${pkgVersion}`);
  if (mcp.source.type === "github" && mcp.source.ref !== `act-mcp-v${pkgVersion}`)
    errors.push(`source.ref ${mcp.source.ref} != act-mcp-v${pkgVersion}`);
  return errors;
}

if (import.meta.main) {
  const feed = JSON.parse(readFileSync(join(root, "listings.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(root, "servers/act-mcp/package.json"), "utf8")) as { version: string };
  const errors = validateListings(feed, pkg.version);
  if (errors.length) {
    for (const e of errors) console.error(e);
    process.exit(1);
  }
  console.log(`listings.json ok: ${(feed as Feed).listings.length} listing(s), act-mcp ${pkg.version}`);
}
