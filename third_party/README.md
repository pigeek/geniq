# Third-party source

## `ocudu/`

The [OCUDU](https://gitlab.com/ocudu/ocudu) 5G CU/DU stack. The tests in `backend/` compare geniq with its C++ physical layer.
Neither the app nor its generator needs it.

| | |
|---|---|
| Upstream | `https://gitlab.com/ocudu/ocudu.git`, branch `main` |
| Here as | a git submodule, pinned to one commit |
| Licence | BSD-3-Clause-Open-MPI: [LICENSE.ocudu](LICENSE.ocudu) |

The LDPC and polar tables in `rx/src/ldpc_tables.rs` and `rx/src/polar_tables.rs`, which `tx/` uses too, are generated from its
source by the scripts in `rx/tools/`. They are under the same licence.

### Getting it

```bash
git submodule update --init
```

### Updating it

```bash
git -C third_party/ocudu fetch --depth 1 origin main
git -C third_party/ocudu checkout FETCH_HEAD
npm run check                    # builds it and runs the tests of the signal
git add third_party/ocudu
```

A newer version can change the interfaces that `backend/ocudu_py` uses, which shows when it is compiled. A failure in
`test_ocudu_deviations.py` means that ocudu now behaves differently from what `docs/conformance/ocudu-deviations.md` says: review
that entry, and update the version named at the top of that file.

Do not change anything inside `ocudu/`. What we write is outside of it, and what belongs in ocudu should be proposed there.
