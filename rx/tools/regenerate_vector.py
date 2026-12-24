#!/usr/bin/env python3
"""Regenerate one corpus vector from its compact recipe.

A stored raw IQ capture would be ~1 GB for a long multi-UE vector, so the corpus
stores only a tiny JSON *recipe* (generator + seed + params). This script turns
one recipe back into the full artifact set the Rust sensor consumes:

    recipe.json --(vite-node generator)--> waveform document
                --(dump_reference.py)-----> capture.iq + manifest.json (+ grids)

so nothing large is ever committed; identical seeds reproduce identical bytes.

Run from the repo root (needs both node and the backend venv on PYTHONPATH):

    PYTHONPATH=backend/build/ext:backend/src \
        backend/.venv/bin/python rx/tools/regenerate_vector.py \
        backend/tests/corpus/recipes/vec-0001.json --out /tmp/vec-0001
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]

# Recipe "generator" name → the vite-node script that authors its document.
GENERATORS = {
    "multi-ue-corpus": "scripts/gen-multi-ue-corpus.ts",
    "blind-corpus": "scripts/gen-blind-corpus.ts",
}


def author_document(recipe: dict, doc_path: Path) -> None:
    """Run the TypeScript generator named by the recipe to write the doc JSON."""
    gen = recipe["generator"]
    script = GENERATORS.get(gen)
    if script is None:
        raise SystemExit(f"unknown generator {gen!r}; known: {sorted(GENERATORS)}")
    argv = [
        "npx",
        "vite-node",
        script,
        str(doc_path),
        str(recipe.get("nSlots", 80)),
        str(recipe.get("seed", 1)),
        str(recipe.get("nUe", 128)),
    ]
    env_extra = {}
    if "maxPerSlot" in recipe:
        env_extra["MAX_PER_SLOT"] = str(recipe["maxPerSlot"])
    import os

    env = {**os.environ, **env_extra}
    subprocess.run(argv, cwd=REPO, check=True, env=env)


def dump_vectors(doc_path: Path, out: Path, snr_db: float | None, noise_seed: int) -> None:
    """Run dump_reference.py in-process to produce IQ + manifest for the sensor."""
    sys.argv = ["dump_reference.py", str(doc_path), "--out", str(out)]
    if snr_db is not None:
        sys.argv += ["--snr-db", str(snr_db), "--noise-seed", str(noise_seed)]
    import importlib.util

    spec = importlib.util.spec_from_file_location(
        "dump_reference", REPO / "rx" / "tools" / "dump_reference.py"
    )
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)
    mod.main()


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("recipe", type=Path, help="compact recipe JSON")
    ap.add_argument("--out", type=Path, required=True, help="output dir for IQ + manifest")
    ap.add_argument("--snr-db", type=float, default=None)
    ap.add_argument("--noise-seed", type=int, default=0)
    ap.add_argument("--keep-doc", action="store_true", help="also write the doc into --out")
    args = ap.parse_args()

    recipe = json.loads(args.recipe.read_text(encoding="utf-8"))
    args.out.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as tmp:
        doc_path = (args.out / "document.json") if args.keep_doc else (Path(tmp) / "document.json")
        author_document(recipe, doc_path)
        dump_vectors(doc_path, args.out, args.snr_db, args.noise_seed)
    print(f"regenerated {args.recipe.name} → {args.out}")


if __name__ == "__main__":
    main()
