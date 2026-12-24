// What makes the tests of the signal run again, and what does not.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { due, fingerprint } from "./check.mjs";

const reads = { "tx/": ["tx"], "backend/": ["backend", "tx"] };
let root, passed;
const write = (path, text) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
const again = () => due(root, passed, reads).map(({ suite }) => suite);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "check-test-"));
  git("init");
  write(".gitignore", "target\n");
  write("src/App.tsx", "page");
  write("tx/src/lib.rs", "generator");
  write("backend/tests/fixtures/a.json", '{"fapi":1}');
  git("add", "-A");
  passed = Object.fromEntries(Object.entries(reads).map(([suite, places]) => [suite, fingerprint(root, places)]));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("runs none for a change of the editor that leaves the FAPI as it is", () => {
  write("src/App.tsx", "another page");
  write("tx/target/release/lib", "a build");
  write("backend/tests/passed.json", "{}");
  expect(again()).toEqual([]);
});

it("runs the backend's when a document has another FAPI, or there is a new one", () => {
  write("backend/tests/fixtures/a.json", '{"fapi":2}');
  expect(again()).toEqual(["backend/"]);
  write("backend/tests/fixtures/a.json", '{"fapi":1}');
  expect(again()).toEqual([]);
  write("backend/tests/fixtures/b.json", '{"fapi":1}');
  expect(again()).toEqual(["backend/"]);
});

it("runs all that use the generator when it changes, committed or not, or loses a file", () => {
  write("tx/src/lib.rs", "another generator");
  expect(again()).toEqual(["tx/", "backend/"]);
  git("add", "-A");
  expect(again()).toEqual(["tx/", "backend/"]);
  write("tx/src/lib.rs", "generator");
  expect(again()).toEqual([]);
  rmSync(join(root, "tx/src/lib.rs"));
  expect(again()).toEqual(["tx/", "backend/"]);
});

it("runs them where they never passed", () => {
  passed = {};
  expect(again()).toEqual(["tx/", "backend/"]);
});

it("takes a submodule as the commit that is checked out, and as the pinned one where it is not", () => {
  const library = join(root, "library");
  const commit = (text) => {
    write("library/a.cpp", text);
    for (const args of [["init"], ["add", "-A"], ["-c", "user.name=a", "-c", "user.email=a@b", "commit", "-m", text]])
      execFileSync("git", args, { cwd: library, stdio: "ignore" });
  };
  commit("one");
  git("add", "library");
  const pinned = fingerprint(root, ["library"]);
  commit("two");
  expect(fingerprint(root, ["library"])).not.toBe(pinned);
  rmSync(library, { recursive: true });
  mkdirSync(library);
  expect(fingerprint(root, ["library"])).toBe(pinned);
});
