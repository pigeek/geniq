// Publishes dist/ at the address in wrangler.jsonc. `npm run deploy` builds it first.
//
// Cloudflare's servers take a new version one after the other, for about a minute, and a visitor's requests can go to
// several of them. So a page and the files it loads are never published at the same moment: first the new files are added
// next to the page that is there, then the page is switched, and the files of the page before stay until the next time.
// Whichever page a visitor gets, every server has all of its files.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const WRANGLER = "wrangler@4.176.2";
const PAGE = "index.html";
/** Says which build a server has: whether it took the new one, and whether that is published already. */
const STAMP = "build.txt";

/**
 * How long the servers are asked: until all answers were right for `quietMs`, at most `longestMs`. After the page is switched
 * `lastQuietMs` is enough: whoever still gets the page before has its files too.
 */
const TIMING = { everyMs: 1000, quietMs: 45_000, lastQuietMs: 8000, longestMs: 300_000, times: 8 };

/** Asks again when no answer came: that a request was lost says nothing about the site. A wrong answer counts. */
export async function ask(site, path, method = "GET", tries = 3) {
  try {
    return await askOnce(site, path, method);
  } catch (error) {
    if (tries <= 1) throw error;
    return ask(site, path, method, tries - 1);
  }
}

/** Over a connection of its own: one that is kept open stays with one server. */
function askOnce(site, path, method) {
  const url = new URL(path === PAGE ? "" : path, `${site}/`);
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? https : http).request(url, { method, agent: false, timeout: 20_000 }, (response) => {
      const parts = [];
      response.on("data", (part) => parts.push(part));
      response.on("end", () => resolve({ status: response.statusCode, body: Buffer.concat(parts) }));
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error(`${url} did not answer`)));
    request.on("error", reject);
    request.end();
  });
}

/** The page that is published, and every file that it or one of them loads. Empty if there is none. */
export async function published(site) {
  const files = new Map();
  const missing = [];
  const wanted = [PAGE];
  for (const path of wanted) {
    let answer = await ask(site, path);
    for (let again = 0; answer.status !== 200 && path !== PAGE && again < 3; again++) answer = await ask(site, path);
    if (answer.status !== 200) {
      if (path === PAGE && answer.status !== 404) throw new Error(`${site} answers ${answer.status}`);
      missing.push(path);
      continue;
    }
    files.set(path, answer.body);
    if (!/\.(html|js|css)$/.test(path)) continue;
    for (const [name] of answer.body.toString().matchAll(/assets\/[\w.-]+\.\w+/g)) if (!wanted.includes(name)) wanted.push(name);
  }
  return { files, missing };
}

/** Waits until every answer is right, from whichever server it comes. Gives the seconds that took, or null if it never was. */
async function everywhere(checks, quietMs, { everyMs, longestMs, times }) {
  // Not Date.now(): the time of day can be set while this waits, and then the page would be switched too early.
  const start = performance.now();
  let wrongAt = start;
  while (performance.now() - wrongAt < quietMs) {
    if (performance.now() - start > longestMs) return null;
    const answers = await Promise.all(checks.flatMap((check) => Array.from({ length: times }, () => check().catch(() => false))));
    if (answers.includes(false)) wrongAt = performance.now();
    await sleep(everyMs);
  }
  return ((wrongAt - start) / 1000).toFixed(0);
}

/** `settings` is whatever else makes the site what it is. */
export async function publish({ site, dist, deploy, settings = "", timing = TIMING, wait = true, say = console.log }) {
  const page = readFileSync(join(dist, PAGE));
  const own = readdirSync(dist, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dist.length + 1).replaceAll("\\", "/"))
    .sort();
  const hash = createHash("sha256").update(settings);
  for (const path of own) hash.update(`\0${path}\0`).update(readFileSync(join(dist, path)));
  const stamp = hash.digest("hex");
  const stamps = await Promise.all(Array.from({ length: timing.times }, () => ask(site, STAMP)));
  if (stamps.every(({ status, body }) => status === 200 && body.toString() === stamp)) return say(`${site} is this version already.`);

  const { files: before, missing } = await published(site);
  if (missing.length > 0 && before.size > 0) say(`The page that is published now lacks ${missing.join(", ")}.`);

  const there = (path) => async () => (await ask(site, path, "HEAD")).status === 200;
  const folder = mkdtempSync(join(tmpdir(), "geniq-publish-"));
  try {
    cpSync(dist, folder, { recursive: true });
    const kept = [...before.keys()].filter((path) => path !== PAGE && !own.includes(path));
    for (const path of kept) {
      mkdirSync(dirname(join(folder, path)), { recursive: true });
      writeFileSync(join(folder, path), before.get(path));
    }
    const added = own.filter((path) => path.startsWith("assets/") && !before.has(path));
    if (before.has(PAGE) && added.length > 0) {
      say(`Step 1 of 2: adding ${added.join(", ")} next to the page that is published now.`);
      writeFileSync(join(folder, PAGE), before.get(PAGE));
      await deploy(folder);
      if (wait) {
        const seconds = await everywhere(added.map(there), timing.quietMs, timing);
        if (seconds === null) throw new Error("Some servers still lack the new files, so the page was not switched. The site is as it was. Try again.");
        say(`Every server that was asked had them after ${seconds} s.`);
      }
      say(`Step 2 of 2: switching the page. ${kept.length} files of the one before stay.`);
      writeFileSync(join(folder, PAGE), page);
    }
    writeFileSync(join(folder, STAMP), stamp);
    await deploy(folder);
    const isNew = async () => (await ask(site, STAMP)).body.toString() === stamp;
    const assets = [...own.filter((path) => path.startsWith("assets/")), ...kept];
    if (wait) {
      const seconds = await everywhere([isNew, ...assets.map(there)], timing.lastQuietMs, timing);
      if (seconds === null) throw new Error("The new version is published, but some servers do not have it yet.");
      say(`Every server that was asked had the new version after ${seconds} s.`);
    }
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  if (!wait) return;
  // Cloudflare reads _headers and does not serve it.
  for (const path of own.filter((name) => !name.startsWith("_"))) {
    if (!(await ask(site, path)).body.equals(readFileSync(join(dist, path)))) throw new Error(`${site}/${path} is not the file in ${dist}`);
  }
  say(`${site} has the new version, and every file of it is right.`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dist = join(root, "dist");
  if (!existsSync(join(dist, PAGE))) throw new Error("There is no build in dist/. Run `npm run deploy`, which makes one.");
  const settings = readFileSync(join(root, "wrangler.jsonc"), "utf8");
  const domain = settings.match(/"pattern":\s*"([^"]+)"/)[1];
  // Anything else on the command line goes to Wrangler. With --dry-run nothing is published.
  const options = process.argv.slice(2);
  await publish({
    site: `https://${domain}`,
    dist,
    settings,
    wait: !options.includes("--dry-run"),
    deploy: (folder) => {
      const { status, error } = spawnSync("npx", ["--yes", WRANGLER, "deploy", "--assets", folder, ...options], { cwd: root, stdio: "inherit" });
      if (error || status !== 0) throw new Error("Wrangler did not publish it", { cause: error });
    },
  });
}
