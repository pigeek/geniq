// Publishing, with a site on this computer whose servers take a new version one after the other as Cloudflare's do.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ask, publish, published } from "./publish.mjs";

const SERVERS = 6;
/** The last server has a new version after this long. */
const SPREAD_MS = 150;
const timing = { everyMs: 10, quietMs: 250, lastQuietMs: 100, longestMs: 3000, times: 6 };

/** A version as Vite builds it: the page names its script, which names the worker, which nothing else does. */
const version = (n, { worker = n } = {}) => ({
  "index.html": `<script src="/assets/index-${n}.js"></script><link href="/assets/index-${n}.css">`,
  [`assets/index-${n}.js`]: `new Worker(new URL("/assets/worker-${worker}.js", import.meta.url)); fetch("/assets/tx-same.wasm")`,
  [`assets/index-${n}.css`]: `body { order: ${n} }`,
  [`assets/worker-${worker}.js`]: `"worker ${worker}"`,
  "assets/tx-same.wasm": "wasm",
  "favicon.svg": `icon ${n}`,
  _headers: "/*",
});

let servers, turn, lost, site, server, folder;
beforeEach(async () => {
  servers = Array.from({ length: SERVERS }, () => new Map());
  turn = 0;
  lost = () => false;
  server = createServer((request, response) => {
    if (lost()) return request.socket.destroy();
    const files = servers[turn++ % SERVERS];
    const body = files.get(request.url === "/" ? "index.html" : request.url.slice(1));
    response.writeHead(body ? 200 : 404).end(request.method === "HEAD" ? undefined : body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  site = `http://127.0.0.1:${server.address().port}`;
  folder = mkdtempSync(join(tmpdir(), "publish-test-"));
});
afterEach(() => {
  server.close();
  rmSync(folder, { recursive: true, force: true });
});

const read = (dir) =>
  new Map(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name).slice(dir.length + 1), readFileSync(join(e.parentPath, e.name))]));
const deploy = (dir) => {
  const files = read(dir);
  files.delete("_headers");
  servers.forEach((_, i) => setTimeout(() => (servers[i] = files), (i * SPREAD_MS) / (SERVERS - 1)));
};
const dist = (files) => {
  const dir = mkdtempSync(join(folder, "dist-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
};
const start = (files) => {
  const dir = dist(files);
  servers = servers.map(() => read(dir));
};
const run = (files, options) => publish({ site, dist: dist(files), deploy, timing, say: () => {}, ...options });

/** Someone who opens the page again and again, and what was missing each time. */
async function visitor(until) {
  const broken = [];
  let done = false;
  until.finally(() => (done = true)).catch(() => {});
  let visits = 0;
  while (!done) {
    const { missing } = await published(site);
    broken.push(...missing);
    visits++;
  }
  return { broken, visits };
}

describe("publishing", () => {
  it("gives every visitor a page with all of its files", async () => {
    start(version(1));
    const publishing = run(version(2));
    const { broken, visits } = await visitor(publishing);
    await publishing;
    expect(visits).toBeGreaterThan(5);
    expect(broken).toEqual([]);
    expect((await ask(site, "index.html")).body.toString()).toBe(version(2)["index.html"]);
  });

  it("would break pages in one step, as it did before", async () => {
    start(version(1));
    const dir = dist(version(2));
    const { broken } = await visitor(new Promise((resolve) => (deploy(dir), setTimeout(resolve, 2 * SPREAD_MS))));
    expect(broken.length).toBeGreaterThan(0);
  });

  it("keeps the files of the version before, and no older ones", async () => {
    start(version(1));
    await run(version(2));
    expect([...servers[0].keys()].filter((path) => path.includes("-1."))).toEqual(["assets/index-1.css", "assets/index-1.js", "assets/worker-1.js"].sort());
    await run(version(3, { worker: 2 }));
    expect([...servers[0].keys()].filter((path) => path.includes("-1."))).toEqual([]);
    expect([...servers[0].keys()].filter((path) => path.includes("-2.")).sort()).toEqual(["assets/index-2.css", "assets/index-2.js", "assets/worker-2.js"]);
  });

  it("needs one step for the first version, and when no file is new", async () => {
    let steps = 0;
    const counted = (dir) => (steps++, deploy(dir));
    await run(version(1), { deploy: counted });
    expect(steps).toBe(1);
    await run({ ...version(1), "favicon.svg": "another" }, { deploy: counted });
    expect(steps).toBe(2);
    expect(servers[0].get("favicon.svg").toString()).toBe("another");
  });

  it("publishes nothing when the site is that version already, and again when anything of it changes", async () => {
    let steps = 0;
    const counted = (dir) => (steps++, deploy(dir));
    const again = async (files, options) => ((steps = 0), await run(files, { deploy: counted, ...options }), steps);
    expect(await again(version(1))).toBe(1);
    expect(await again(version(1))).toBe(0);
    expect(await again({ ...version(1), _headers: "/assets/*" })).toBe(1);
    expect(await again({ ...version(1), _headers: "/assets/*" }, { settings: "another domain" })).toBe(1);
    expect(await again(version(2))).toBe(2);
    // Half published is not published.
    steps = 0;
    await expect(run(version(3), { deploy: (dir) => (steps++ === 1 ? Promise.reject(new Error("no")) : deploy(dir)) })).rejects.toThrow("no");
    expect(await again(version(2))).toBe(1);
  });

  it("does not switch the page while a server lacks the new files", async () => {
    start(version(1));
    const stuck = (dir) => {
      const files = read(dir);
      servers = servers.map((old, i) => (i === 0 ? old : files));
    };
    await expect(run(version(2), { deploy: stuck, timing: { ...timing, longestMs: 400 } })).rejects.toThrow("not switched");
    expect(new Set(servers.map((files) => files.get("index.html").toString()))).toEqual(new Set([version(1)["index.html"]]));
  });

  it("asks again when a request is lost, and gives up when none is answered", async () => {
    start(version(1));
    let asked = 0;
    lost = () => ++asked % 5 === 0;
    await run(version(2));
    expect(asked).toBeGreaterThan(20);
    lost = () => true;
    await expect(run(version(3))).rejects.toThrow();
    expect(servers[0].get("index.html").toString()).toBe(version(2)["index.html"]);
  });

  it("replaces a published page that is broken already", async () => {
    const { "assets/worker-1.js": _, ...rest } = version(1);
    start(rest);
    await run(version(2));
    expect((await published(site)).missing).toEqual([]);
  });
});
