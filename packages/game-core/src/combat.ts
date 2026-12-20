/** Pure strength arithmetic. Identity, movement and event order belong to the caller. */
export function attackExchange(force: number, guard: number, counters: boolean) {
  const captured = force + 1 > guard;
  return {
    captured,
    remaining: captured ? 0 : guard - force,
    arrival: captured ? force - (counters ? guard : 0) : 0,
    retaliates: !captured && counters
  };
}

export function movingStrength(
  strength: number, powered: boolean,
  decay: { readonly amount: number; readonly minimumStrength: number } | undefined
): number {
  if (powered) return strength - (decay?.amount ?? 1);
  return decay ? Math.max(decay.minimumStrength, strength - decay.amount) : strength;
}

/** Unsigned strengths after one physical command, before terrain reactions.
 * Storage adapters retain control of unit identity and event emission. */
export function resolveTransfer(
  strength: number, powered: boolean, decay: Parameters<typeof movingStrength>[2],
  guard: number, advances: boolean, counters: boolean
) {
  const source = powered ? 1 : 0;
  if (!guard) {
    const arrival = movingStrength(strength, powered, decay);
    return { force: arrival, source, arrival, remaining: 0, captured: false, retaliates: false };
  }
  const force = advances && powered ? movingStrength(strength, true, decay) : strength;
  const hit = attackExchange(force, guard, counters);
  return {
    force, captured: hit.captured, remaining: hit.remaining, retaliates: hit.retaliates,
    source: hit.retaliates ? 0 : hit.captured && advances ? source : strength,
    arrival: advances ? hit.arrival : 0
  };
}

export type Transfer = ReturnType<typeof resolveTransfer>;
