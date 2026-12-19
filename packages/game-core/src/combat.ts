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
