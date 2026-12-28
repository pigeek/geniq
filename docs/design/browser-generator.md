# The generator in the browser

The web app turns a waveform into files by itself. There is no server: the page is static, and the
generator is the Rust crate `tx/`, compiled to WebAssembly.

## How a run works

1. The page reduces the waveform to what the generator reads (`generatorInput` in
   `src/domain/serialize.ts`): `fapi`, plus `waveform.si`.
2. `src/generator/run.ts` opens a session on the page. A bad document fails here, before a file exists.
3. Workers start (`generator.worker.ts`, logic in `core.ts`), each with its own WebAssembly instance.
   All but one make slots, in any order. One is the writer.
4. The page passes finished slots to the writer in order. The writer interleaves the fronthaul frames by
   time and streams every file to the folder the user picked.

`tx/src/wasm.rs` is the interface: six C functions, with replies as length-prefixed bytes.

## Files

`NAME.fapi`, `NAME.pcap` and the samples, one file per antenna port, each with a description in JSON:
`NAME.iq`, or `NAME.port0.iq` and so on when there are several. The uplink is a signal of its own and
has its own samples, `NAME.uplink.iq`, at its own centre frequency. Both start at the same instant and are
equally long. The capture holds both links. A link on which nothing is ever sent has no files.

## Decisions

- **Workers do not share memory.** Shared memory needs the COOP and COEP headers on every page that
  serves the app. Separate instances need nothing and scale as well, because slots are independent.
- **Memory does not grow with the output.** At most three slots per worker exist at once; a slow disk
  stops the making. What does grow is the document, which every worker holds, so slots stay text until
  their turn (`tx/src/document.rs`).
- **The page's thread must stay free.** It hands out the work, so anything slow in the dialog slows the
  whole run. The dialog validates once and redraws at most ten times a second.
- **Levels are fixed before the first slot**, from the configured powers. Nothing depends on a peak that
  is only known at the end.
- **Files in a folder replace their old versions only when a run completes.** The browser writes to temporary
  files until they are closed; a stopped or failed run leaves the folder as it was.

## Browsers

There are two ways to the user's disk. The app asks for features, not for browser names (`howToSave` in
`src/generator/browser.ts`), and both need a secure context: HTTPS or localhost.

- **Into a folder** the user picks, where there is `showDirectoryPicker`: desktop Chrome and Edge.
- **As downloads** elsewhere, such as in Safari and Firefox. The files are written to the origin private file
  system, which is on disk, and downloaded from there by URL, so they are not held in memory here either
  (`src/generator/downloads.ts`). What that costs:
  - A signal takes twice its size until its downloads are done, and the browser limits how much a site can store.
  - No browser says when a download is done. Files stay for a minute and the time that copying them at 50 MB/s
    takes, counted from when the dialog is closed or another run is begun. If the page is closed before that, the
    next visit deletes them. A Web Lock for each run's folder tells leftovers from what another tab is using.
  - Safari has no such storage in private windows.

Without either, the editor still works. The start page and the dialog say why it cannot generate.

Playwright's builds of Firefox 162 and WebKit 27.2 for Linux wrote the same files as Chromium, byte for byte, and
914 MB of them took no more memory to download. Safari itself on a Mac has not been tried.

## Checks

- `src/generator/run.test.ts` runs the real module across simulated workers: same bytes as one session
  in sequence, and nothing left behind after a stop, a full disk or a bad document. `downloads.test.ts` does the
  same for private storage, and checks when its files are deleted.
- `backend/tests/test_rust_generator.py` checks the same Rust code, built natively, against ocudu and
  the reference implementation.
- FAPI, capture and descriptions are the same bytes in both builds. The samples differ by about
  −137 dB, because the FFT uses other vector instructions on each.

## Hosting

`npm run build` leaves a static site in `dist/`. Any static host will do; it needs HTTPS and
`application/wasm` as the type of `.wasm` files.

The public site is https://geniq.021forge.com, on Cloudflare. `wrangler.jsonc` has the settings: only
files, no code on the server, which Cloudflare serves without charge or limit on requests.

Every push to `main` publishes it. `.github/workflows/publish.yml` runs `npm run check`, builds the site and publishes it with
`scripts/publish.mjs`; if one of them fails, the site stays as it is. This happens on GitHub's computers. The repository is public,
so do not give it a runner of your own: others could run their code there. The action needs one secret, `CLOUDFLARE_API_TOKEN`, a
token made from Cloudflare's template "Edit Cloudflare Workers", for this account and zone only. Pull requests from forks do not
get it.

**What is tested.** `npm run check` always tests the editor, which takes seconds. The generators, the receiver and the
backend never see the editor: all that reaches them is the documents in `backend/tests/fixtures`, which the real serializer
writes, with the FAPI of many waveforms. So the script writes those first. If they and the sources of the others are what
they were when the tests of the signal last passed (`backend/tests/passed.json`), those tests would only say the same again,
and do not run. If not, they run on your computer, before the commit, and the file changes with them. The action has no
ocudu to run them, and refuses a signal that is not in that file. `rust-toolchain.toml` gives both the same compiler.

By hand, with a Cloudflare login (`npx wrangler login`), `npm run deploy` publishes your working copy, and `npm run deploy -- --dry-run` does everything but publish.

Cloudflare's servers take a new version one after the other, for about a minute, and one visitor's requests go to
several of them. `scripts/publish.mjs` therefore publishes in two steps: first the new files next
to the page that is there, and once every server has them, the new page. If the site is that build already
(`build.txt` says which it is), nothing is published. The files that the page before loads
stay until the next time. So whoever comes gets the old version or the new one, and never a page without its
files.

**Visits.** The public site counts them with Cloudflare Web Analytics, which sets no cookies, and says so on its start page. The
script is only in a build with `VITE_WEB_ANALYTICS_TOKEN`, which the action takes from the repository's variable
`WEB_ANALYTICS_TOKEN`. Do not let Cloudflare add the script by itself ("automatic setup"): that is for the whole domain, and
`scripts/publish.mjs` would find that the live page is not the one that was built.

Everything in `dist/` is public, so two things are done for that:

- `scripts/build-wasm.mjs` takes the paths of your machine out of the WebAssembly file. Rust puts them in
  its panic messages.
- `scripts/third-party-licenses.mjs` writes the notices of everything the site contains to
  `public/third-party-licenses.txt`, ocudu's included: the LDPC and polar tables come from it.

Browsers ask on every visit whether their copy of a file is still good, which is Cloudflare's default. Do
not let them keep `/assets/` for longer in `public/_headers`, although those names change with their content:
the rule would also apply to "not found". Should a page ever be without one of its files, a browser that kept
that answer would show a broken page until the next deployment, reloaded or not.
