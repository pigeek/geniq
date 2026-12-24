let counter = 0;

/** Deterministic-enough unique id for client-side entities. */
export function uid(prefix = "id"): string {
  counter += 1;
  return `${prefix}_${counter}_${Date.now().toString(36)}`;
}
