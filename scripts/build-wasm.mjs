// Builds the Rust generator for the browser and puts it where the page imports it from.
import { spawnSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const target = "wasm32-unknown-unknown";
// Panic messages carry the paths of source files, and this file is published: leave out whose machine it was.
const cargoHome = process.env.CARGO_HOME ?? `${homedir()}/.cargo`;
const remap = [`--remap-path-prefix=${cargoHome}=/cargo`, `--remap-path-prefix=${root}=/geniq/`];
const config = `target.${target}.rustflags=${JSON.stringify(remap)}`;
const build = spawnSync("cargo", ["build", "--release", "--quiet", "--lib", "--target", target, "--config", config], {
  cwd: `${root}/tx`,
  stdio: "inherit",
});
if (build.error || build.status !== 0) {
  console.error(
    build.error
      ? "The generator is written in Rust, and cargo was not found. Install it from https://rustup.rs."
      : `The generator did not build. If the target is missing: rustup target add ${target}`,
  );
  process.exit(1);
}
copyFileSync(`${root}/tx/target/${target}/release/geniq_tx.wasm`, `${root}/src/generator/geniq_tx.wasm`);
