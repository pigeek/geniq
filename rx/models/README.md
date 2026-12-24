# Detector model weights

`pdcch-detector.json` holds the trained weights for the neural PDCCH region
detector (`src/detector/`). It is a **regenerable build artifact**, not source
data: produce it with

```bash
cargo run --release --bin train_detector -- \
    --manifest <ref-vector dirs...> --out models/pdcch-detector.json --seed 1
```

The model is a small per-RB sliding-window MLP (pure Rust, serde-JSON weights, a
few hundred parameters), so the file is tiny and human-inspectable. Regenerating
from the same corpus and `--seed` reproduces it exactly.

See `docs/design/pdcch-detector.md` for how it works and how well.
