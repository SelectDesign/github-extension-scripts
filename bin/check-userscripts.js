#!/usr/bin/env node
// Fails when a userscript in this repo asks for more reach than the repo allows. Every *.user.js
// file runs in teammates' browsers and updates itself from main, so its metadata block is the
// security boundary. Widening it (a new host to contact, code loaded from elsewhere, a stronger
// Tampermonkey permission) must fail CI until this file is changed on purpose in a reviewed PR.
//
// Usage:
//   node bin/check-userscripts.js                    metadata, source, and syntax checks
//   node bin/check-userscripts.js --base origin/main  also require a version bump for every
//                                                     script that changed since that git ref

"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const REPO_URL = "https://github.com/SelectDesign/github-extension-scripts";
const RAW_BASE = "https://raw.githubusercontent.com/SelectDesign/github-extension-scripts/main";
const ALLOWED_MATCHES = ["https://github.com/*"];
const ALLOWED_CONNECTS = ["api.github.com"];
// Tampermonkey APIs the scripts may use. GM_cookie, GM_download, GM_openInTab, unsafeWindow, and
// the rest stay out because none of the scripts need them.
const ALLOWED_GRANTS = new Set([
  "GM_addStyle",
  "GM_getValue",
  "GM_setValue",
  "GM_deleteValue",
  "GM_xmlhttpRequest",
  "GM_registerMenuCommand",
]);
// Keys that load code from elsewhere or widen where a script runs.
const FORBIDDEN_KEYS = ["require", "resource", "include"];
const FORBIDDEN_SOURCE = [
  { pattern: /\beval\s*\(/, reason: "eval()" },
  { pattern: /\bnew\s+Function\s*\(/, reason: "new Function()" },
  { pattern: /\bunsafeWindow\b/, reason: "unsafeWindow" },
];

const root = path.resolve(__dirname, "..");

function parseArgs(argv) {
  const baseIndex = argv.indexOf("--base");
  return { base: baseIndex >= 0 ? argv[baseIndex + 1] : null };
}

function parseMetadata(source) {
  const block = source.match(/\/\/ ==UserScript==\n([\s\S]*?)\/\/ ==\/UserScript==/);
  if (!block) return null;
  const meta = new Map();
  for (const line of block[1].split("\n")) {
    const entry = line.match(/^\/\/\s+@(\S+)(?:\s+(.*))?$/);
    if (!entry) continue;
    const [, key, value = ""] = entry;
    if (!meta.has(key)) meta.set(key, []);
    meta.get(key).push(value.trim());
  }
  return meta;
}

function sameList(actual, expected) {
  return actual.length === expected.length && actual.every((value, index) => value === expected[index]);
}

function compareVersions(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const diff = (a[index] || 0) - (b[index] || 0);
    if (diff) return diff;
  }
  return 0;
}

function fileAtRef(ref, file) {
  try {
    return execFileSync("git", ["show", `${ref}:${file}`], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function checkScript(file, { base }) {
  const errors = [];
  const source = fs.readFileSync(path.join(root, file), "utf8");
  const meta = parseMetadata(source);
  if (!meta) return [`${file}: missing the // ==UserScript== metadata block`];

  const values = (key) => meta.get(key) || [];
  const single = (key) => values(key)[0];

  if (!single("name")) errors.push("@name is missing");
  if (!/^\d+\.\d+\.\d+$/.test(single("version") || "")) errors.push("@version must look like 1.2.3");
  if (single("namespace") !== REPO_URL) errors.push(`@namespace must be ${REPO_URL}`);
  for (const key of ["updateURL", "downloadURL"]) {
    if (single(key) !== `${RAW_BASE}/${file}`) errors.push(`@${key} must be ${RAW_BASE}/${file}`);
  }
  if (!sameList(values("match"), ALLOWED_MATCHES)) {
    errors.push(`@match must be exactly ${ALLOWED_MATCHES.join(", ")}`);
  }
  if (!sameList(values("connect"), ALLOWED_CONNECTS)) {
    errors.push(`@connect must be exactly ${ALLOWED_CONNECTS.join(", ")}`);
  }
  for (const grant of values("grant")) {
    if (!ALLOWED_GRANTS.has(grant)) errors.push(`@grant ${grant} is not on the allowlist`);
  }
  for (const key of FORBIDDEN_KEYS) {
    if (meta.has(key)) errors.push(`@${key} is not allowed`);
  }
  for (const { pattern, reason } of FORBIDDEN_SOURCE) {
    if (pattern.test(source)) errors.push(`uses ${reason}`);
  }

  try {
    execFileSync(process.execPath, ["--check", path.join(root, file)], { stdio: "pipe" });
  } catch (error) {
    errors.push(`syntax error: ${String(error.stderr || error.message).trim()}`);
  }

  if (base) {
    const previous = fileAtRef(base, file);
    const previousVersion = previous && parseMetadata(previous)?.get("version")?.[0];
    if (previous !== null && previous !== source && previousVersion) {
      if (compareVersions(single("version") || "0.0.0", previousVersion) <= 0) {
        errors.push(`changed since ${base} but @version was not bumped past ${previousVersion}`);
      }
    }
  }

  return errors.map((error) => `${file}: ${error}`);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const files = fs.readdirSync(root).filter((file) => file.endsWith(".user.js")).sort();
  if (!files.length) {
    console.error("No *.user.js files found at the repo root.");
    process.exit(1);
  }
  const errors = files.flatMap((file) => checkScript(file, options));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exit(1);
  }
  console.log(`Checked ${files.length} userscript(s): ${files.join(", ")}`);
}

main();
