import type { ProviderSnap } from "./format.js";

export interface ModelCandidate {
  id: string;
  label?: string;
  provider: string;
  planState?: { state?: string };
}

export interface PickedModel {
  model: string;
  provider: string;
  leftPercent: number;
  metered: boolean;
}

const INACTIVE_CONNECTIONS = new Set(["expired", "refused", "ended", "disconnected"]);

export function providerHeadroom(p: ProviderSnap): number | null {
  if (INACTIVE_CONNECTIONS.has(p.connection) || p.connection === "exhausted") return null;
  const meters = p.meters ?? [];
  if (meters.some(m => m.exhausted === true)) return null;
  const percents = meters
    .map(m => m.leftPercent)
    .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  if (percents.some(v => v <= 0)) return null;
  if (percents.length === 0) return p.metered === false ? 100 : null;
  return Math.min(...percents);
}

export function pickModel(
  providers: readonly ProviderSnap[],
  models: readonly ModelCandidate[],
  opts: { trivial?: boolean } = {},
): PickedModel | null {
  const rankedProviders = new Map<string, { leftPercent: number; metered: boolean }>();
  for (const p of providers) {
    const leftPercent = providerHeadroom(p);
    if (leftPercent === null) continue;
    rankedProviders.set(p.id, { leftPercent, metered: p.metered !== false });
  }

  const candidates: PickedModel[] = [];
  for (const m of models) {
    if (m.planState?.state === "spent") continue;
    const prov = rankedProviders.get(m.provider);
    if (!prov) continue;
    candidates.push({
      model: m.id,
      provider: m.provider,
      leftPercent: prov.leftPercent,
      metered: prov.metered,
    });
  }

  if (!candidates.length) return null;

  candidates.sort((a, b) => {
    if (opts.trivial) {
      if (a.metered !== b.metered) return a.metered ? 1 : -1;
    } else if (a.metered !== b.metered) {
      return a.metered ? -1 : 1;
    }
    return b.leftPercent - a.leftPercent;
  });

  return candidates[0]!;
}
