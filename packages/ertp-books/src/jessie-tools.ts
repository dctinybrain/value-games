export const Nat = (specimen: bigint) => {
  if (typeof specimen !== 'bigint') {
    throw new Error('amount must be bigint');
  }
  if (specimen < 0n) {
    throw new Error('amount must be non-negative');
  }
  return specimen;
};

/** each zone exo checked by `madeWith` in this incarnation, and the powers it closes over */
const powersOfExo = new WeakMap<object, readonly unknown[]>();

/**
 * `exo`, if this is the first call in this incarnation to make it, or a
 * call with the same `powers`. A zone's `exo` answers the one object made
 * by its key, whose methods close over the first call's powers, so a
 * later call with others would silently get the first's: refuse it.
 *
 * @param exo - what `zone.exo` answered
 * @param powers - what its methods close over, compared by identity
 * @param what - what it is, for the error
 */
export const madeWith = <T extends object>(
  exo: T,
  powers: readonly unknown[],
  what: string,
): T => {
  const first = powersOfExo.get(exo);
  if (!first) {
    powersOfExo.set(exo, [...powers]);
  } else if (
    first.length !== powers.length ||
    first.some((p, i) => p !== powers[i])
  ) {
    throw new Error(`${what} was already made with other powers`);
  }
  return exo;
};
