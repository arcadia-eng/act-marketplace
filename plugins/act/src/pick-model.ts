import type { ModelSnap, ProviderSnap } from "./rows.js";

interface PickedModel {
  model: string;
  provider: string;
  leftPercent: number | null;
  metered: boolean;
}

export function pickModel(
  providers: readonly ProviderSnap[],
  models: readonly ModelSnap[],
  opts: { trivial?: boolean } = {},
): PickedModel | null {
  const available = new Map(providers.filter(p => p.connection === "connected").map(p => [p.id, p]));
  const preferMetered = !opts.trivial;
  let best: PickedModel | null = null;
  for (const m of models) {
    const p = available.get(m.provider);
    if (!p || m.available === false || m.planState?.state === "spent") continue;
    const meters = p.meters.filter(x => (!x.model || x.model === m.id) && (!x.models?.length || x.models.includes(m.id)));
    if (meters.some(x => x.exhausted || x.leftPercent <= 0)) continue;
    const left = meters.map(x => x.leftPercent);
    if (m.planState?.leftPercent !== undefined) left.push(m.planState.leftPercent);
    const leftPercent = left.length ? Math.min(...left) : null;
    if (leftPercent === 0 || (leftPercent === null && p.metered)) continue;
    if (best && (best.leftPercent === null) !== (leftPercent === null)) {
      if (leftPercent === null) continue;
    } else if (best && (p.metered === best.metered
      ? (leftPercent ?? 0) <= (best.leftPercent ?? 0)
      : p.metered !== preferMetered)) continue;
    best = { model: m.id, provider: m.provider, leftPercent, metered: p.metered };
  }
  return best;
}
