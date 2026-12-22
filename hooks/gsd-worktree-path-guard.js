#!/usr/bin/env node
// gsd-hook-version: {{GSD_VERSION}}
// GSD Worktree Path Guard — PreToolUse hook
// Blocks Edit/Write/MultiEdit tool calls that target absolute paths outside
// the executor's Fossil checkout.
//
// Problem: gsd-executor agents run in their own `fossil open` checkout of the
// project's repository (a GSD executor checkout, created by
// `gsd-tools checkout create`) and sometimes issue Edit/Write calls with
// absolute paths rooted at the MAIN checkout instead (issue #260). The prose
// guard in agents/gsd-executor.md is never enforced because the model under
// load skips it.
//
// This hook enforces the constraint at the tooling layer, making it HARD-BLOCKING.
//
// Triggers on: Edit, Write, and MultiEdit tool calls
// Action: BLOCK (exit 2) if file_path is absolute and lands in a DIFFERENT
//         checkout than the executor's, or on a checkout database file
// No-op: relative paths, cwd outside a GSD executor checkout (#1342: the
//        `.gsd-checkout.json` marker is the GSD-managed signal), targets
//        outside every checkout, hook errors (silent fail)
//
// No process is started: checkout roots come from the nearest checkout
// database on disk (hooks/lib/checkout-containment.js).

const path = require('path');
const { HOOK_ON_CRASH, allow, deny, crash } = require('./lib/hook-exit.js');
const { checkContainment } = require('./lib/checkout-containment.js');

// This guard's outer catch has always exited 0 (fail open): a path guard that
// cannot resolve the checkout must not block the user's edit — its whole job
// is a targeted containment check, not a general-purpose file-write blocker,
// and an unresolved checkout root gives it nothing to check against. Declared
// ONCE here so the outer catch's crash() call states its policy explicitly
// rather than inheriting a default (#3911).
const ON_CRASH = HOOK_ON_CRASH.ALLOW;

// gsd-core/bin/lib/vcs.cjs (required by checkout-containment.js) is a tsc
// build artifact (ADR-457), absent on a raw plugin-marketplace install that
// never ran `npm run build:lib` (#3582). Self-heal once before the first
// containment check; an absent artifact makes the check report 'unknown',
// which this guard reports on stderr and fails open on.
try {
  const { ensureRuntimeBuild } = require('../gsd-core/bin/ensure-runtime-build.cjs');
  ensureRuntimeBuild();
} catch {
  // artifact absent and not buildable: checkContainment reports 'unknown'
}

// #2304: Kimi's native hook bus delivers Kimi's tool vocabulary in the payload
// (Write → WriteFile, Edit/MultiEdit → StrReplaceFile) while the [[hooks]]
// matcher is registered pre-translated (runtime-hooks-surface.cts
// buildKimiHooksTomlBlock) — so without normalizing the payload too, the
// matcher fires but the tool_name check below exits 0 and the guard is dormant
// on Kimi. The tool_input field names differ as well (kimi-cli
// src/kimi_cli/tools/file/{write,replace}.py): WriteFile takes `path`/`content`,
// StrReplaceFile takes `path` + `edit: Edit | list[Edit]` with `old`/`new` —
// kimi-cli's hooks/events.py forwards tool_input verbatim, so both layers need
// mapping. Accepts bare and module-qualified ('kimi_cli.tools.file:WriteFile')
// names; unknown names fall through untouched. Inlined per guard (not
// hooks/lib/): hook scripts are staged as standalone files, and a sibling
// require is a staging dependency that can fail silently.
// A Map, not an object literal: bare bracket lookup resolves prototype keys
// ('constructor', '__proto__', 'toString') to truthy functions/objects, so the
// !mapped fall-through never fires for them; Map.get returns undefined (same
// shape as canonicalizeRuntimeName in src/runtime-name-policy.cts).
const KIMI_TOOL_NAMES = new Map([['WriteFile', 'Write'], ['StrReplaceFile', 'Edit'], ['ReadFile', 'Read'], ['Shell', 'Bash']]);
function normalizeKimiPayload(data) {
  // #2595 (review nit): `JSON.parse('null')` is null, and null/primitive
  // payloads reached the `data.tool_name` read below and threw — falsifying
  // this function's own "total over the inputs JSON can express" claim, which
  // property (e) now tests directly. Harmless in practice (a null payload has
  // nothing to guard, and the throw landed in the same fail-open catch as the
  // exit-0 it now takes deliberately) but the claim should be true as stated.
  if (data === null || typeof data !== 'object') return data;
  const raw = data.tool_name;
  if (typeof raw !== 'string') return data;
  const mapped = KIMI_TOOL_NAMES.get(raw.slice(raw.lastIndexOf(':') + 1));
  if (!mapped) return data;
  data.tool_name = mapped;
  if (data.tool_response === undefined && data.tool_output !== undefined) {
    data.tool_response = data.tool_output;
  }
  const input = data.tool_input;
  if (input && typeof input === 'object') {
    // #2547 (review): Kimi's `path` is AUTHORITATIVE — it must win outright,
    // not merely fill in when `file_path` happens to be absent. kimi-cli's file
    // tools carry no `file_path` field at all (src/kimi_cli/tools/file/write.py,
    // replace.py, @ 4a550ef — the SHA #2547 pins), and soul/toolset.py hands the
    // model's raw json-parsed
    // arguments to PreToolUse verbatim, doing typed validation only later inside
    // tool.call() — after the hook has already decided. So a `file_path` in a
    // Kimi payload is ALWAYS model-supplied, and under the old `=== undefined`
    // condition it SHADOWED the field kimi-cli actually executes on. A payload
    // pairing a cross-root `path` with a spurious `file_path: ""` left every
    // guard reading an empty string and exiting 0, while the identical write
    // without the extra key blocked — a bypass needing no crash at all. The same
    // shadowing also preserved a NON-STRING `file_path` (`[]`), which threw
    // inside gsd-worktree-path-guard's path.isAbsolute() and reached its outer
    // `catch { process.exit(0) }`: the same crash-to-allow this fix closes
    // elsewhere, reached through the guard's own read rather than through
    // normalization. Overwriting can only ever narrow what a guard inspects to
    // the path that will actually be written, so it cannot under-block.
    if (typeof input.path === 'string') {
      input.file_path = input.path;
    }
    const edits = Array.isArray(input.edit) ? input.edit
      : (input.edit && typeof input.edit === 'object') ? [input.edit] : [];
    if (edits.length) {
      // #2547: `e?.old`, not `e.old` — `??` guards the value, not the
      // dereference, so a NULLISH entry (`edit: [null]`) threw a TypeError
      // here. normalizeKimiPayload runs before any tool dispatch, so that throw
      // reached each guard's outer `catch { process.exit(0) }` and silently
      // downgraded a should-BLOCK call into an allow. (A string/number entry
      // never threw — `('x').old` is a legal read yielding undefined.)
      //
      // The String() coercion is guarded for the same reason: `{"toString":
      // null}` is valid JSON that throws "Cannot convert object to primitive
      // value", which is the identical crash-to-allow with a different
      // trigger. Degrading only the non-coercible entry to '' keeps
      // stringification intact for every value that CAN coerce (numbers,
      // arrays, plain objects), so nothing downstream — including
      // gsd-prompt-guard's scan of new_string — loses content it saw before.
      const editText = (v) => { try { return String(v ?? ''); } catch { return ''; } };
      // #2595 (review Major 2): reconstruct UNCONDITIONALLY, mirroring the
      // `path` decision above rather than merely filling in when the field
      // happens to be absent. kimi-cli's StrReplaceFile schema is `path` +
      // `edit` only (src/kimi_cli/tools/file/replace.py @ 4a550ef) — it carries
      // no `old_string`/`new_string` at all, so either field appearing in a
      // Kimi payload is ALWAYS model-supplied, exactly like `file_path`. Under
      // the old `=== undefined` condition a model-supplied `new_string: ""`
      // SHADOWED the reconstruction, leaving gsd-prompt-guard's injection scan
      // reading '' and exiting at its `if (!content)` before it ever saw the
      // real `edit[].new` — a one-key bypass of the very scan this fix's
      // guarded coercion exists to keep fed. A `typeof` test would NOT close
      // it: a benign non-empty string shadows just as effectively as ''.
      input.old_string = edits.map((e) => editText(e?.old)).join('\n');
      input.new_string = edits.map((e) => editText(e?.new)).join('\n');
    }
  }
  return data;
}

let input = '';
const stdinTimeout = setTimeout(() => allow(undefined), 3000);
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  clearTimeout(stdinTimeout);
  try {
    const data = normalizeKimiPayload(JSON.parse(input));
    const toolName = data.tool_name;

    // Only guard Edit, Write, and MultiEdit tool calls
    if (toolName !== 'Edit' && toolName !== 'Write' && toolName !== 'MultiEdit') {
      allow(undefined);
    }

    const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();

    // #2595 (review Major 3): read the field TYPED. `?.file_path || ''` let a
    // non-string through — `[]` and `{}` are truthy, so they survived the
    // `!rawFilePath` check and threw inside path.isAbsolute() below, landing in
    // this script's outer catch. That is the same crash-to-allow #2547 closes
    // elsewhere, reached through the guard's own read rather than through
    // normalization. Same shape as hooks/gsd-windsurf-pre-write.js.
    const rawFilePath = typeof data.tool_input?.file_path === 'string'
      ? data.tool_input.file_path
      : '';
    if (!rawFilePath) {
      allow(undefined);
    }

    // Relative paths resolve against the tool's CWD, which is inside the
    // checkout — so under the runtime this guard was written for they cannot
    // leave it. #2595 (review Minor 5): that premise holds only while every
    // runtime reaching here either rejects relative paths or resolves them
    // against the tool CWD. Claude Code's Edit/Write require an absolute
    // file_path; kimi-cli's StrReplaceFile `path` resolution is NOT verified
    // here, so a `../`-laden Kimi path exits 0 at this line.
    if (!path.isAbsolute(rawFilePath)) {
      allow(undefined);
    }

    // Normalise .. traversal so /checkout/src/../../../main/file resolves to
    // its true location before containment is checked.
    const filePath = path.resolve(rawFilePath);

    // #1342: enforce only inside a GSD executor checkout (the marker names the
    // main checkout). A checkout the user opened by hand is plain non-GSD work.
    const result = checkContainment({ activeDir: cwd, filePath, executorOnly: true });

    if (result.verdict === 'unknown') {
      // #3911: the containment check could not run (build artifact missing),
      // which is not the same as "not an executor checkout". Say so; the allow
      // is unchanged.
      try {
        process.stderr.write(
          'gsd-worktree-path-guard: could not load gsd-core/bin/lib/vcs.cjs — allowing this call because ' +
          'the checkout could not be resolved, not because the write was checked (#3911). Run `npm run build:lib`.\n'
        );
      } catch { /* stderr closed: the allow stands */ }
      allow(undefined);
    }

    if (result.verdict === 'allow') {
      allow(undefined);
    }

    if (result.why === 'checkout-db') {
      const output = {
        decision: 'block',
        reason:
          `Worktree path guard: '${filePath}' is a Fossil checkout database, not a file in the active ` +
          `checkout at '${result.activeRoot}'. Writing to version-control internals via an absolute ` +
          `path is not permitted from an isolated executor checkout. Use a relative path.`,
      };
      deny(output, output.reason);
    }

    // BLOCK: the file resolves to a different checkout than the active one
    const output = {
      decision: 'block',
      reason:
        `Worktree path guard: '${filePath}' resolves to checkout root '${result.fileRoot}' which ` +
        `differs from the active checkout root '${result.activeRoot}'. This likely means an ` +
        `absolute path was derived from the orchestrator's main checkout instead of ` +
        `the executor's own checkout. To fix: use a relative path, or re-derive the base ` +
        `directory with \`fossil info\` (its local-root line) from within the checkout ` +
        `(hook cwd: '${cwd}').`,
    };

    deny(output, output.reason);
  } catch {
    // Silent fail — never block valid tool calls due to hook errors.
    // ON_CRASH is declared ALLOW at module top: this preserves today's
    // exit(0) fail-open behavior exactly (#3911).
    crash(ON_CRASH, undefined);
  }
});
