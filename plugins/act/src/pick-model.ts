import type { ProviderSnap } from "./format.js";

export interface ModelCandidate {
  id: string;
  provider: string;
  planState?: { state?: string };
}

interface PickedModel {
  model: string;
  provider: string;
  leftPercent: number;
  metered: boolean;
}

const INACTIVE_CONNECTIONS = new Set(["expired", "refused", "ended", "disconnected", "exhausted"]);

function providerHeadroom(p: ProviderSnap): number | null {
  if (INACTIVE_CONNECTIONS.has(p.connection)) return null;
  let minimum = Infinity;
  for (const { exhausted, leftPercent } of p.meters ?? []) {
    if (exhausted === true) return null;
    if (typeof leftPercent !== "number" || !Number.isFinite(leftPercent)) continue;
    if (leftPercent <= 0) return null;
    minimum = Math.min(minimum, leftPercent);
  }
  if (minimum !== Infinity) return minimum;
  return p.metered === false ? 100 : null;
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

  const preferMetered = !opts.trivial;
  let best: PickedModel | null = null;
  for (const m of models) {
    if (m.planState?.state === "spent") continue;
    const quota = rankedProviders.get(m.provider);
    if (!quota) continue;
    if (best && (quota.metered === best.metered
      ? quota.leftPercent <= best.leftPercent
      : quota.metered !== preferMetered)) continue;
    best = { model: m.id, provider: m.provider, ...quota };
  }
  return best;
}
