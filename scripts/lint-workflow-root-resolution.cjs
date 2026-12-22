#!/usr/bin/env node
'use strict';

/**
 * lint-workflow-root-resolution.cjs (ADR-4908 §6, #6047): the shell half of the
 * `local/no-raw-root-resolution` ratchet. Workflows are Markdown that agents execute, so
 * ESLint never sees them. A workflow asks `gsd_run query project-context --raw` or `gsd_run vcs root --raw`
 * for a root; it never parses `fossil info`'s `local-root:` itself, and the retired git spellings
 * (`git rev-parse --show-toplevel` / `--git-common-dir`) stay reported so they cannot return.
 * Scope: every `*.md` and `*.sh` under `gsd-core/workflows/`, except the launcher snippet.
 * Not reported: comment lines (first non-blank character `#`); the runtime-launcher
 * assignments (`_GSD_RUNTIME_ROOT=`, `_gsd_rt=`, `_GSD_RT=`), which locate the install that
 * provides `gsd_run` before any query can run; the cross-step handoff directory
 * (`_GSD_HANDOFF=`), which must resolve the same key in every step, with or without
 * `gsd_run`; and ALLOWED_PROMPT_SITES, text a subagent receives verbatim where `gsd_run` is
 * not guaranteed to exist (currently none: executor prompts pin their root as a literal).
 * Known limit: line-oriented and literal. A command assembled at run time is not seen.
 */

const fs = require('node:fs');
const path = require('node:path');

const WORKFLOWS_DIR = path.join('gsd-core', 'workflows');
const LAUNCHER_SNIPPET = '_runtime-launcher.snippet.sh';

const RAW_ROOT_QUERY = /\brev-parse\b[^\n]*--(?:show-toplevel|git-common-dir)\b|\bfossil\s+(?:info|status)\b[^\n]*local-root/;
const LAUNCHER_ASSIGNMENT = /(?:_GSD_RUNTIME_ROOT|_gsd_rt|_GSD_RT|_GSD_HANDOFF)=/;

/** Subagent-prompt text that names the raw query. Each entry must still match a line. */
const ALLOWED_PROMPT_SITES = Object.freeze([]);

function isComment(line) {
  return line.trimStart().startsWith('#');
}

function allowedBy(relPath, line, sites = ALLOWED_PROMPT_SITES) {
  return sites.find((site) => site.file === relPath && line.includes(site.needle));
}

/** The violations of one file: `[{ file, line, text }]`. */
function scanText(text, relPath, sites = ALLOWED_PROMPT_SITES) {
  const found = [];
  const shellFile = relPath.endsWith('.sh');
  let inFence = false;
  text.split(/\r?\n/).forEach((line, index) => {
    if (line.trimStart().startsWith('```')) inFence = !inFence;
    if (!RAW_ROOT_QUERY.test(line)) return;
    // A `#` line is a shell comment only in code; in Markdown prose it is a heading.
    const comment = (shellFile || inFence) && isComment(line);
    if (comment || LAUNCHER_ASSIGNMENT.test(line) || allowedBy(relPath, line, sites)) return;
    found.push({ file: relPath, line: index + 1, text: line.trim().slice(0, 140) });
  });
  return found;
}

function workflowFiles(root) {
  const out = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(?:md|sh)$/.test(entry.name) && entry.name !== LAUNCHER_SNIPPET) out.push(full);
    }
  })(path.join(root, WORKFLOWS_DIR));
  return out.sort();
}

function scanRepo(root) {
  const violations = [];
  for (const file of workflowFiles(root)) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    violations.push(...scanText(fs.readFileSync(file, 'utf8'), rel));
  }
  return violations;
}

/** Allowlist entries that no longer match a line: the list may only shrink. */
function staleAllowlist(root, sites = ALLOWED_PROMPT_SITES) {
  return sites.filter((site) => {
    const file = path.join(root, site.file);
    return !fs.existsSync(file) || !fs.readFileSync(file, 'utf8').split(/\r?\n/).some((l) => l.includes(site.needle));
  });
}

function main() {
  const root = path.resolve(__dirname, '..');
  const violations = scanRepo(root);
  const stale = staleAllowlist(root);
  for (const v of violations) {
    console.error(`${v.file}:${v.line}: raw root resolution; use \`gsd_run query project-context --raw\` (ADR-4908 §6): ${v.text}`);
  }
  for (const s of stale) console.error(`${s.file}: allowlist entry matches no line; remove it: ${s.needle}`);
  if (violations.length > 0 || stale.length > 0) {
    process.exitCode = 1;
    return;
  }
  console.log('lint-workflow-root-resolution: ok');
}

if (require.main === module) main();

module.exports = { scanText, scanRepo, workflowFiles, staleAllowlist, ALLOWED_PROMPT_SITES, RAW_ROOT_QUERY };
