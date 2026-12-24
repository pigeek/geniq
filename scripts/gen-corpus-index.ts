// Write the corpus as N compact recipes (not IQ, not documents): each is a few
// hundred bytes naming the generator + a distinct seed + randomized params, so
// the whole 1000-vector corpus is a small, versionable directory that
// rx/tools/regenerate_vector.py expands to IQ on demand.
//
//   npx vite-node scripts/gen-corpus-index.ts [dir] [count] [baseSeed]

import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}
const randInt = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));

function main(): void {
  const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const dir = resolve(process.cwd(), args[0] ?? "backend/tests/corpus/recipes");
  const count = Number(args[1] ?? 1000);
  const baseSeed = Number(args[2] ?? 1000);
  mkdirSync(dir, { recursive: true });
  const meta = rng(baseSeed);

  for (let i = 0; i < count; i++) {
    // Randomize the situation each vector exercises: length, UE population and
    // per-slot load all vary, so the corpus spans light and heavy cells.
    const recipe = {
      generator: "multi-ue-corpus",
      seed: baseSeed + i,
      nSlots: randInt(meta, 40, 160),
      nUe: [32, 64, 96, 128][randInt(meta, 0, 3)],
      maxPerSlot: randInt(meta, 2, 6),
    };
    const name = `vec-${String(i + 1).padStart(4, "0")}.json`;
    writeFileSync(resolve(dir, name), JSON.stringify(recipe) + "\n");
  }
  console.log(`wrote ${count} recipes to ${dir} (base seed ${baseSeed})`);
}

main();
