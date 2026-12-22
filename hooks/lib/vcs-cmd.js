'use strict';

/**
 * vcs-cmd.js — token-walk fossil command classifier, the single source of
 * truth for "does this shell command run `fossil commit`?" (and friends).
 * Handles what a naive `^fossil\s+commit` regex misses (the #3129 lesson):
 * aliases (`fossil ci`), unique prefixes (`fossil comm`), global options
 * before the command (`fossil --user x --chdir d commit`), env prefixes
 * (`FOSSIL_USER=x fossil commit`) and full paths (`C:\Tools\fossil.exe ci`).
 *
 * Require relative to the hook: require(path.join(__dirname, 'lib', 'vcs-cmd.js')).
 * `tokenize()` delegates to the shared src/token-scanner.cts seam (ADR-3212 §4)
 * through the built gsd-core/bin/lib/token-scanner.cjs, not a sibling hooks/
 * file: hooks are staged as standalone files and a sibling require is a
 * staging dependency that can fail silently.
 */

const path = require('path');
const { tokenizeShellLike } = require(path.join(__dirname, '..', '..', 'gsd-core', 'bin', 'lib', 'token-scanner.cjs'));

/**
 * Fossil's command names (`fossil help -a`, fossil 2.29). Prefix resolution
 * runs over these plus ALIASES below. Unsupported `test-*` commands are left
 * out: every prefix they share (`t`, `te`, `tes`, `test`) is ambiguous in
 * fossil itself or matches only test commands, so leaving them out never
 * resolves a word fossil would reject.
 */
const FOSSIL_COMMANDS = Object.freeze([
  '3-way-merge', 'add', 'addremove', 'alerts', 'all', 'amend', 'annotate', 'artifact', 'attachment',
  'backoffice', 'backup', 'bisect', 'blame', 'branch', 'bundle', 'cache', 'cat', 'cgi', 'changes', 'chat',
  'checkout', 'cherrypick', 'clean', 'clone', 'close', 'commit', 'configuration', 'dbstat', 'deconstruct',
  'delete', 'describe', 'descendants', 'detach', 'diff', 'export', 'extras', 'fdiff', 'finfo', 'forget',
  'fts-config', 'fusefs', 'gdiff', 'get', 'git', 'grep', 'hash-policy', 'help', 'hook', 'http', 'import',
  'info', 'init', 'interwiki', 'leaves', 'login-group', 'ls', 'md5sum', 'merge', 'merge-base', 'merge-info',
  'mv', 'open', 'patch', 'pikchr', 'praise', 'publish', 'pull', 'purge', 'push', 'rebuild', 'reconstruct',
  'redo', 'remote', 'remote-url', 'rename', 'repack', 'reparent', 'revert', 'rm', 'rss', 'scrub', 'search',
  'server', 'settings', 'sha1sum', 'sha3sum', 'shell', 'sql', 'sqlar', 'sqlite3', 'ssl-config', 'stash',
  'status', 'sync', 'system', 'tag', 'tarball', 'ticket', 'timeline', 'tls-config', 'touch', 'tree', 'ui',
  'undo', 'unpublished', 'unset', 'unversioned', 'update', 'user', 'version', 'whatis', 'wiki', 'winsrv',
  'xdiff', 'zip',
]);

/** Alias -> the command it runs. Several names in FOSSIL_COMMANDS are themselves synonyms; those that matter here are folded too. */
const ALIASES = new Map([
  ['ci', 'commit'],
  ['co', 'checkout'],
  ['cherry-pick', 'cherrypick'],
  ['new', 'init'],
  ['uv', 'unversioned'],
  ['status', 'changes'],
  ['delete', 'rm'],
  ['forget', 'rm'],
  ['rename', 'mv'],
]);

const ALL_NAMES = Object.freeze([...FOSSIL_COMMANDS, ...[...ALIASES.keys()].filter((k) => !FOSSIL_COMMANDS.includes(k))]);

function canonical(name) {
  return ALIASES.get(name) || name;
}

/**
 * The command a fossil command word runs, or null when fossil would reject it
 * (unknown or ambiguous prefix). Exact names win over prefixes (`co` is the
 * checkout alias, not a prefix of commit), and a prefix whose every match runs
 * the same command (`cherry` -> cherrypick / cherry-pick) resolves.
 *
 * @param {string} word
 * @returns {string | null}
 */
function resolveFossilCommand(word) {
  if (typeof word !== 'string' || word === '' || word.startsWith('-')) return null;
  if (ALL_NAMES.includes(word)) return canonical(word);
  const hits = new Set(ALL_NAMES.filter((n) => n.startsWith(word)).map(canonical));
  return hits.size === 1 ? [...hits][0] : null;
}

/** Fossil global options that take a following argument (`fossil help -o`, plus the network options). */
const ARGUMENT_TAKING_FLAGS = new Set([
  '--case-sensitive',
  '--chdir',
  '--errorlog',
  '--ssl-identity',
  '-U', '--user',
  '--vfs',
  '--proxy',
]);

/** Fossil global flags that consume no argument. */
const BOOLEAN_FLAGS = new Set([
  '--cgitrace', '--httptrace', '--localtime', '--nocgi', '--no-th-hook',
  '-q', '--quiet', '--sqlstats', '--sqltrace', '--sshtrace', '--systemtrace', '--utc',
  '--accept-any-cert', '--ipv4', '--ipv6', '--nosync',
]);

/** True when `token` names the fossil executable (bare, full path, either slash, `.exe` on Windows). */
function isFossilExecutable(token) {
  if (typeof token !== 'string' || token === '') return false;
  const base = token.split(/[\\/]/).pop();
  return /^fossil(\.exe)?$/i.test(base);
}

/**
 * Tokenize a shell command string. Handles single-quoted strings,
 * double-quoted strings, and unquoted tokens; does NOT perform variable or
 * brace expansion. Delegates to the shared `src/token-scanner.cts` seam.
 *
 * @param {string} cmd
 * @param {{ splitOperators?: boolean }} [opts] #6242: split unquoted `;` `&&` `||` `|` `&` and newlines into their own tokens
 * @returns {string[]}
 */
function tokenize(cmd, opts) {
  return tokenizeShellLike(cmd, opts);
}

// Fossil's own parsing, which the walk follows (verified against fossil 2.29):
//  - the command is the first word after the global options that precede it
//    (global options may also follow it; only the leading ones hide the word);
//  - `-R|--repository` is NOT global: `fossil -R repo commit` is rejected by
//    fossil ("unknown command: -R"), so it is not walked past;
//  - `--args FILE` splices arguments from a file there, so the command cannot
//    be known from the text and the line resolves to nothing.
/**
 * Walk past leading env-prefix assignments, the fossil executable and the
 * global options that precede the command. Returns the index of the command
 * token, or -1 if the tokens do not start a fossil invocation whose command
 * can be located (`--args FILE` makes it unknowable).
 *
 * @param {string[]} tokens
 * @returns {number}
 */
function skipToSubcommand(tokens) {
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
    i++;
  }
  if (i >= tokens.length) return -1;
  if (!isFossilExecutable(tokens[i++])) return -1;

  while (i < tokens.length) {
    const t = tokens[i];
    const eqIdx = t.indexOf('=');
    const flagName = eqIdx !== -1 ? t.slice(0, eqIdx) : t;
    if (flagName === '--args') return -1;
    if (ARGUMENT_TAKING_FLAGS.has(flagName)) {
      i += eqIdx !== -1 ? 1 : 2;
      continue;
    }
    if (BOOLEAN_FLAGS.has(t)) {
      i++;
      continue;
    }
    break;
  }
  return i;
}

/**
 * The value of the last `--chdir DIR` / `--chdir=DIR` anywhere in a fossil
 * invocation's tokens (fossil honors global options after the command too),
 * or null when there is none.
 *
 * @param {string[]} tokens
 * @returns {string | null}
 */
function chdirArgument(tokens) {
  let dir = null;
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t === '--chdir' && k + 1 < tokens.length) dir = tokens[++k];
    else if (t.startsWith('--chdir=')) dir = t.slice('--chdir='.length);
  }
  return dir;
}

/**
 * Return true if `cmd` invokes the fossil command `sub` (by name, alias or
 * unique prefix — `isVcsSubcommand('fossil ci -m x', 'commit')` is true).
 *
 * @param {string} cmd  - Full shell command string (may include env vars, full paths)
 * @param {string} sub  - Command to test for, e.g. 'commit'
 * @returns {boolean}
 */
function isVcsSubcommand(cmd, sub) {
  if (!cmd || !sub) return false;
  const tokens = tokenizeShellLike(cmd);
  const subIdx = skipToSubcommand(tokens);
  if (subIdx === -1 || subIdx >= tokens.length) return false;
  const resolved = resolveFossilCommand(tokens[subIdx]);
  return resolved !== null && resolved === canonical(sub);
}

// resolveCommitSubject is VCS-neutral string work on a `-m` argument and moved
// here unchanged from the git-era classifier: its review history (below) was
// measured against git, whose names it keeps. One difference from fossil is
// deliberate and lenient: git's default cleanup strips leading blank lines and
// trailing blanks, while `fossil commit -m` stores the comment verbatim. The
// resolver keeps git's normalization, so a fossil subject with trailing blanks
// is measured without them (an over-long subject can be accepted by at most
// that many characters). Nothing is accepted that changes the subject's text.

/**
 * Resolve a `-m` message argument to its SUBJECT — the first line of the commit
 * message — resolving the command-substituted heredoc form to the heredoc
 * BODY's first line.
 *
 * PURE STRING FUNCTION. It deliberately does NOT tokenize or walk the command
 * line: selecting *which* argument is the message stays with the caller, exactly
 * as before, so this cannot change which commands are validated. An earlier
 * revision of this fix did walk tokens and regressed four separate cases —
 * `git commit -- -m WIP` (a pathspec), `git commit --amend && echo -m WIP` (a
 * later command's flag), `-m "" --allow-empty-message` (the scanner drops empty
 * tokens, so the following flag became the subject), and unquoted
 * `git commit -m WIP`. All were allowed upstream and would have started being
 * blocked. Reported in review of #3802.
 *
 * The defect this DOES fix: `gsd-validate-commit.sh` captured the message with
 * `-m[[:space:]]+"([^"]+)"`, and bash `[^"]` matches newlines, so the widely
 * used agent-authored commit idiom
 *
 *     git commit -m "$(cat <<'EOF'
 *     feat(auth): add login flow
 *     EOF
 *     )"
 *
 * captured the whole span up to the final quote at `)"`. Taking its first line
 * yielded the literal `$(cat <<'EOF'`, which can never satisfy Conventional
 * Commits, so every heredoc-form commit was blocked regardless of its message.
 *
 * Recognition is anchored at BOTH ends and requires a command substitution, so
 * an ordinary message merely CONTAINING — or ending in — `<<WORD` is not
 * mistaken for an opener. Without the `^\$\(` anchor,
 * `-m "WIP notes <<EOF\nfix: smuggled subject"` resolved to the second line and
 * ALLOWED a non-conforming commit: an enforcement bypass, not just a
 * misclassification (review of #3802).
 *
 * NOT resolved, by design: an UNQUOTED delimiter (`<<EOF`). bash expands `$var`
 * and `$(...)` in that body, so the literal text here is not what git receives.
 * An earlier revision resolved it anyway and called the gap "the same
 * pre-existing limit as expansions in a plain `-m` argument" — that framing was
 * wrong on both halves: on base the whole heredoc form was blocked, so this fix
 * CREATED the path, and it dodged the length gate as well as the format gate.
 * See the expansion guard in the body (review of #3816, round 4).
 *
 * KNOWN LIMIT: the DOUBLE-QUOTED delimiter spelling (`<<"EOF"`) is resolvable
 * here but unreachable through the caller — `gsd-validate-commit.sh`'s
 * double-quoted `-m` capture stops at the first `"`, which in that spelling is
 * the delimiter's own quote, so the resolver only ever sees a truncated opener
 * and the commit stays blocked. Its single-quoted `-m` capture DOES deliver the
 * spelling intact, which is why an earlier revision's claim of unreachability
 * was false; the caller now gates the resolver on the double-quoted arm alone
 * (review of #3816, round 4), so the claim holds again — for that reason, not
 * by luck. That is the pre-fix behaviour for the whole form (fail closed, a
 * false positive on one rare spelling), and widening the bash capture to span
 * inner quotes would change what is captured for EVERY message containing one —
 * a regression class this fix deliberately does not touch (Codex review of
 * #3816). The same capture truncation blocks a `"` in the SUBJECT LINE itself,
 * where it lands inside the line being measured. It does NOT block a `"` on a
 * later body line: the subject is already complete before the truncation point,
 * so that message resolves and is allowed (measured; an earlier revision of this
 * comment and of the changeset claimed a `"` ANYWHERE blocked, which is false —
 * Codex review of #3816, round 4). The truncation guard below is what keeps the
 * unmeasurable half fail-closed. Two more legal-but-unrecognized spellings
 * stay blocked the same fail-closed way: an env-prefixed cat
 * (`$(A=1 cat <<'EOF'`) and an option-terminated cat (`$(cat -- <<'EOF'`) —
 * recognizing either would mean modelling bash prefix words here, cost with
 * no reported user (review of #3816, round 3).
 *
 * @param {string} messageArg - the raw `-m` argument, already selected by the caller
 * @returns {string} the subject to validate
 */
function resolveCommitSubject(messageArg) {
  // CRLF-tolerant split. With a bare split('\n') every body line kept its \r,
  // so `body.indexOf(delimiter)` never matched on CRLF input: the truncation
  // guard was inert, an empty CRLF message resolved to 'EOF\r' instead of '',
  // and a real 72-char subject measured 73 (review of #3816). Splitting on
  // /\r?\n/ is the repo-wide remedy for this recurring defect class.
  const lines = String(messageArg == null ? '' : messageArg).split(/\r?\n/);
  // The path prefix is a PATH-CHARACTER class, not \S*: `\S*` accepted
  // `id;/bin/cat`, so `$(id;/bin/cat <<'EOF' ...` was resolved to its heredoc
  // body while bash actually runs `id` first and git's real subject is `id`'s
  // OUTPUT — an enforcement bypass (Codex review of #3816). A prefix carrying
  // any shell metacharacter now fails recognition, which falls back to the
  // opener line and the format gate: fail closed, exactly the pre-fix
  // behaviour for the whole form.
  //
  // Whitespace inside the recognition is ASCII space/tab — [ \t], never \s —
  // because JavaScript \s includes Unicode whitespace bash does NOT split on:
  // `$(<NBSP>/bin/cat <<'EOF'` was recognized here while bash reads
  // `<NBSP>/bin/cat` as the executable NAME, so recognition claimed a
  // substitution that does not run cat (Codex review of #3816, round 2). The
  // same ASCII rule as the blank-line skip below, for the same reason.
  // `cat[ \t]*<<`, not `+`: bash accepts `cat<<'EOF'` with no space (review of
  // #3816, round 3), and recognizing it costs nothing — the token before `<<`
  // is still literally `cat`.
  //
  // The path prefix must be ABSOLUTE (Codex review of #3816, round 4). The old
  // `[\w./-]*\/` also accepted `./cat` and `../evil/cat`, so a relative
  // executable that merely ENDS in `cat` was trusted to echo its stdin: with a
  // planted `../evil/cat` printing `WIP injected`, the resolver validated the
  // heredoc body while git's real subject was `WIP injected` (measured
  // base=2 -> head=0 against a real commit). Requiring `/` up front costs
  // nothing real — `/bin/cat` and a bare `cat` both still resolve.
  //
  // AN ABSOLUTE PATH IS NOT AN IDENTITY EITHER (independent review of #3816,
  // round 8). Round 4 stopped at "must be absolute", so any absolute path
  // ENDING in `/cat` was still trusted to echo its stdin — the very thing the
  // round-4 reasoning rejected one spelling earlier. With an executable at
  // `/some/scratch/dir/cat` printing `WIP injected`, the resolver validated
  // the conforming heredoc body while git's real subject was `WIP injected`
  // (measured on bash 3.2.57 and 5.3.15 against a real commit: hook exit 0,
  // `git cat-file -p` subject `WIP injected`, while the same command through
  // `./cat` was already refused). The prefix is now the canonical system
  // locations, which is the only claim a string can support. `/usr/local/bin`
  // is deliberately excluded: it is user-writable on ordinary machines, which
  // is the plantable case this guard exists for.
  //
  // RESIDUAL, not fixable from a string: a bare `cat` shadowed earlier on PATH
  // has the same effect and is indistinguishable here. It is also not a
  // meaningful boundary — anyone who can plant an executable on PATH can run
  // `git commit` directly — so this hook stays an authoring guard, not a
  // security control.
  //
  // The delimiter alternatives are split so the BARE spelling is its own group:
  // `\\(...)` (backslash-quoted) and `(...)` (bare) were one `\\?(...)` branch,
  // which conflated the only two spellings that differ in bash. See the
  // expansion guard below.
  const opener = /^\$\([ \t]*(?:\/(?:usr\/)?bin\/)?cat[ \t]*<<(-?)[ \t]*(?:'([^']+)'|"([^"]+)"|\\([^\s'"();|&<>\\]+)|([^\s'"();|&<>\\]+))[ \t]*$/
    .exec(lines[0]);
  if (!opener) return lines[0];

  // EXPANSION GUARD (review of #3816, round 4 — BLOCKER). Only `<<'D'`, `<<"D"`
  // and `<<\D` suppress expansion. A BARE `<<D` is expanded by bash, so the body
  // captured here is NOT the text git receives, and measuring it is an
  // enforcement bypass in both gates at once:
  //
  //     -m "$(cat <<EOF\nfeat: $UNSET_VAR\nEOF\n)"   git gets `feat:`  -> format gate dodged
  //     -m "$(cat <<EOF\nfeat: ${LONG}\nEOF\n)"      git gets any length -> length gate dodged
  //
  // Both measured base=2 -> head=0 against the real hook. This is NOT the
  // pre-existing plain-`-m` expansion limit an earlier revision claimed it was:
  // on base the whole heredoc form was blocked, so no expansion inside a body
  // ever reached an allow — this fix created the path, and closes it here.
  // Same rule every other guard in this function follows: when the real subject
  // cannot be known, fall back to the opener line, which fails the format gate.
  if (opener[5]) return lines[0];

  // `<<-` strips leading TABS from every body line, including the terminator.
  const stripTabs = opener[1] === '-';
  const delimiter = opener[2] || opener[3] || opener[4];
  const body = lines.slice(1).map((l) => (stripTabs ? l.replace(/^\t+/, '') : l));

  // TRUNCATION GUARD. The capture that produced this argument stops at the first
  // `"`, so a message containing one arrives here missing its tail — and its
  // terminator. Resolving anyway would hand the length gate a PREFIX of the real
  // subject and let an over-long message through, an enforcement hole that did
  // not exist before this fix (review of #3802). A body with no terminator is
  // therefore not resolved at all: returning the opener line fails the format
  // gate, which is exactly what this whole form did before the fix. The fix
  // applies where the capture is complete and changes nothing where it is not.
  const end = body.indexOf(delimiter);

  // POST-TERMINATOR GUARD (review of #3816, round 3 — BLOCKER). Everything
  // after the terminator is still part of the real message once bash
  // substitutes: `-m "$(cat <<'EOF'\nfeat: ok\nEOF\n) <200 a's>"` expands to a
  // single 200+ char subject, but discarding the tail measured 8 and DODGED
  // COMMIT_SUBJECT_TOO_LONG — the same prefix-measurement class the truncation
  // guard below exists for, missed on the other side of the terminator. The
  // canonical idiom's tail is exactly one closing-paren line; anything else
  // means the substitution is composed with more text, so fall back to the
  // opener line — blocked, the pre-fix behaviour for the whole form.
  if (end !== -1) {
    const tail = body.slice(end + 1);
    if (tail.length !== 1 || !/^[ \t]*\)[ \t]*$/.test(tail[0])) return lines[0];
  }

  // git's default `cleanup=whitespace` strips leading blank lines, so the subject
  // is the first NON-EMPTY body line, not blindly the first one. Taking lines[1]
  // returned '' for a body that starts blank and falsely blocked a conforming
  // commit — the very defect class #3802 reports (review of #3802).
  const scan = end === -1 ? body : body.slice(0, end);
  // "Blank" is git's ASCII definition — space and tab — never JavaScript's
  // trim(), whose Unicode whitespace class skips lines git KEEPS: a body whose
  // first line is a NBSP resolved to the SECOND line while git's real subject
  // is the NBSP line — an enforcement bypass (Codex review of #3816, verified
  // against `git stripspace`, which preserves the c2a0 bytes). A Unicode-blank
  // first line is now returned as the subject and fails the format gate: the
  // same fail-closed direction git itself takes.
  const idx = scan.findIndex((l) => !/^[ \t]*$/.test(l));
  if (idx === -1) return end === -1 ? lines[0] : '';

  // Truncation is only fatal to the line it lands IN. A captured line is complete
  // exactly when another line follows it, because the capture kept its newline.
  // So an unterminated body whose subject line is followed by more text is still
  // measurable; only a subject line that runs to the end of a truncated capture
  // is not, and that one falls back to the opener — which fails the format gate,
  // exactly as this whole form did before the fix. Without this, the length gate
  // measured a PREFIX of the real subject and let an over-long message through
  // (review of #3802).
  if (end === -1 && idx >= body.length - 1) return lines[0];

  // git's `cleanup=whitespace` strips whitespace at BOTH ends of the line, not
  // just leading blanks. Measuring the raw line rejected `feat: <66 x's>` plus
  // three trailing spaces as 75 chars when git's actual subject is a conforming
  // 72 — a still-blocked conforming commit, the very defect #3802 reports
  // (review of #3816). Trailing only, here: leading blank-LINE handling is the
  // findIndex above, and `<<-` leading-tab stripping already happened.
  return scan[idx].replace(/[ \t]+$/, '');
}


module.exports = {
  isVcsSubcommand,
  tokenize,
  skipToSubcommand,
  resolveFossilCommand,
  isFossilExecutable,
  chdirArgument,
  resolveCommitSubject,
  FOSSIL_COMMANDS,
};
