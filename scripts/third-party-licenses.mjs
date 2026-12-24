// Writes public/third-party-licenses.txt: the notices that the licences of everything inside the
// published site ask us to pass on. `npm run deploy` runs it, so the site always has the current ones.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n").trim();

const cargo = spawnSync(
  "cargo",
  ["metadata", "--format-version", "1", "--locked", "--filter-platform", "wasm32-unknown-unknown"],
  { cwd: join(root, "tx"), encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] },
);
if (cargo.error || cargo.status !== 0) throw new Error("cargo metadata failed", { cause: cargo.error });

// Where a crate offers a choice of licences we take MIT.
const crates = JSON.parse(cargo.stdout)
  .packages.filter((p) => p.source)
  .map((p) => {
    const dir = dirname(p.manifest_path);
    const file = ["LICENSE-MIT", "LICENSE"].map((name) => join(dir, name)).find(existsSync);
    if (!file) throw new Error(`No licence file found for ${p.name}`);
    return { name: `${p.name} ${p.version}`, text: read(file) };
  });

const npm = ["react", "react-dom", "scheduler"].map((name) => {
  const dir = join(root, "node_modules", name);
  return { name: `${name} ${JSON.parse(read(join(dir, "package.json"))).version}`, text: read(join(dir, "LICENSE")) };
});

const ocudu = {
  name: "OCUDU (LDPC and polar code tables)",
  text: read(join(root, "third_party/LICENSE.ocudu")),
};

// Many crates carry the same text: print it once, under all their names.
const byText = new Map();
for (const { name, text } of [ocudu, ...npm, ...crates]) byText.set(text, [...(byText.get(text) ?? []), name]);

const rule = "=".repeat(80);
const sections = [...byText].map(([text, names]) => `${rule}\n${names.join("\n")}\n${rule}\n\n${text}\n`);
writeFileSync(
  join(root, "public/third-party-licenses.txt"),
  `This site contains software by others, under the licences below.\n\n${sections.join("\n")}`,
);
