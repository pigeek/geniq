// Tests what a change can have broken: `npm run check` before a commit. The Publish action runs it as well.
//
// The generators, the receiver and the backend never see the editor. All that reaches them is the documents in
// backend/tests/fixtures, which the real serializer writes: many waveforms with their FAPI. While those documents and the
// sources of the others stay as they were, their tests would only say again what they said before, so they do not run.
// backend/tests/passed.json tells for which documents and sources they passed last. Commit it with the change.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const RECORD = "backend/tests/passed.json";
const RUST = "rust-toolchain.toml";

/** What each suite reads. Whatever it does not read cannot change what it says. */
export const READS = {
  "tx/": ["tx", "rx/src/ldpc_tables.rs", "rx/src/polar_tables.rs", RUST],
  "rx/": ["rx", RUST],
  "backend/": ["backend", "tx", "rx", RUST, "third_party/ocudu", "docs/conformance"],
};

/** One number for the content of all files in these places, committed or not. Ignored files, like builds, do not count. */
export function fingerprint(root, places) {
  const git = (args, input) => {
    const { status, stdout, stderr } = spawnSync("git", args, { cwd: root, input, encoding: "utf8", maxBuffer: 1 << 28 });
    if (status !== 0) throw new Error(`git ${args[0]}: ${stderr}`);
    return stdout;
  };
  const listed = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...places]).split("\0");
  const files = [...new Set(listed)].filter((path) => path && path !== RECORD && existsSync(join(root, path))).sort();
  // A submodule counts as the commit that is checked out, or where it is not, as the one it is pinned to.
  const content = new Map();
  for (const line of git(["ls-files", "-s", "--", ...places]).split("\n").filter((line) => line.startsWith("160000 "))) {
    const [, pinned, path] = line.match(/^\d+ (\w+) \d\t(.*)$/);
    content.set(path, existsSync(join(root, path, ".git")) ? git(["-C", path, "rev-parse", "HEAD"]).trim() : pinned);
  }
  const own = files.filter((path) => !content.has(path));
  const hashes = git(["hash-object", "--no-filters", "--stdin-paths"], own.join("\n")).trim().split("\n");
  own.forEach((path, i) => content.set(path, hashes[i]));
  return createHash("sha256").update(files.map((path) => `${content.get(path)} ${path}\n`).join("")).digest("hex").slice(0, 16);
}

/** The suites that have something new to say, with the fingerprint of what they read. */
export function due(root, passed, reads = READS) {
  return Object.entries(reads)
    .map(([suite, places]) => ({ suite, now: fingerprint(root, places) }))
    .filter(({ suite, now }) => passed[suite] !== now);
}

const root = fileURLToPath(new URL("..", import.meta.url));

/** Runs a command and shows what it says only if it fails. */
function run(name, command, args, { cwd = ".", env = {} } = {}) {
  const start = performance.now();
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: join(root, cwd), env: { ...process.env, ...env } });
    const said = [];
    child.stdout.on("data", (part) => said.push(part));
    child.stderr.on("data", (part) => said.push(part));
    child.on("error", (error) => said.push(Buffer.from(String(error))));
    child.on("close", (status) => {
      const right = status === 0;
      console.log(`${right ? "✓" : "✗"} ${name} (${((performance.now() - start) / 1000).toFixed(1)} s)`);
      if (!right) console.log(Buffer.concat(said).toString());
      resolve(right);
    });
  });
}
const cargo = (suite) => run(`${suite} tests`, "cargo", ["test", "--release", "--locked", "--quiet"], { cwd: suite });

async function backend() {
  // The tests would build these themselves, each of them waiting for the others.
  const built = await Promise.all([
    run("ocudu binding", "cmake", ["--build", "build/ext", "--parallel"], { cwd: "backend" }),
    ...["tx", "rx"].map((cwd) => run(`${cwd}/ programs`, "cargo", ["build", "--release", "--locked", "--quiet", "--bins"], { cwd })),
  ]);
  if (built.includes(false)) return false;
  const workers = Math.max(1, availableParallelism() - 4);
  return run("backend/ tests", "./.venv/bin/python", ["-m", "pytest", "tests", "-q", "-p", "no:cacheprovider", "-n", String(workers), "--dist", "worksteal"], {
    cwd: "backend",
    env: { PYTHONPATH: "build/ext", OMP_NUM_THREADS: "1", OPENBLAS_NUM_THREADS: "1" },
  });
}

async function main() {
  // The documents come first: they show whether the FAPI is another one.
  if (!(await run("FAPI of the test waveforms", "npm", ["run", "fixtures"]))) return false;
  const passed = JSON.parse(readFileSync(join(root, RECORD), "utf8"));
  const suites = due(root, passed);
  const names = suites.map(({ suite }) => suite).join(", ");
  // The action has no Python and no ocudu, and should not need them: this was done before the commit.
  const inAction = process.env.GITHUB_ACTIONS === "true";
  if (suites.length === 0) console.log("  The signal is the one that was tested: no tests of the generators, the receiver or the backend.");
  else if (inAction) {
    console.log(`✗ The signal was changed and not tested (${names}). Run \`npm run check\` and commit ${RECORD}.`);
    return false;
  } else console.log(`  The signal may be another one: testing ${names} too.`);

  if (!(await run("generator for the browser", "npm", ["run", "wasm"]))) return false;
  const editor = Promise.all([
    run("lint", "npx", ["oxlint"]),
    run("types", "npx", ["tsc", "-b"]),
    run("editor tests", "npx", ["vitest", "run"]),
  ]);
  const signal = suites.map(async ({ suite, now }) => {
    const right = await (suite === "backend/" ? backend() : cargo(suite));
    if (right) passed[suite] = now;
    return right;
  });
  const results = [...(await editor), ...(await Promise.all(signal))];
  if (suites.length > 0) writeFileSync(join(root, RECORD), `${JSON.stringify(passed, null, 2)}\n`);
  return !results.includes(false);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const start = performance.now();
  const right = await main();
  console.log(`${right ? "All right" : "Not right"}, after ${((performance.now() - start) / 1000).toFixed(0)} s.`);
  process.exitCode = right ? 0 : 1;
}
