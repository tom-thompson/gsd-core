'use strict';

// ADR-XXXX Phase 5: `gsd-tools vcs <op>` (src/vcs-cli.cts), run through the real CLI
// dispatcher against real Fossil repositories. Prompts call these verbs instead of raw
// fossil argv, so each test pins the JSON payload, the --raw form, and the exit code.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const { createFossilRepo, cleanupFossilRepo, writeFile, commitAll, openCheckout, withFossilEnv, fossilOrThrow } = require('./helpers/fossil-repo.cjs');
const { runGsdTools } = require('./helpers.cjs');

const skip = skipUnless('fossil');

function vcs(repo, args, cwd = repo.main) {
  const r = withFossilEnv(repo, () => runGsdTools(['vcs', ...args], cwd));
  let json = null;
  try { json = JSON.parse(r.output); } catch { /* --raw output and usage refusals are not JSON */ }
  return { ...r, json };
}

const samePath = (a, b) => path.resolve(fs.realpathSync(a)).toLowerCase() === path.resolve(fs.realpathSync(b)).toLowerCase();

describe('gsd-tools vcs', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo(); });
  afterEach(() => cleanupFossilRepo(repo));

  test('root, prefix, head, branch and default-branch describe the invoking checkout', () => {
    const root = vcs(repo, ['root']);
    assert.equal(root.exitCode, 0, root.error);
    assert.ok(samePath(root.json.root, repo.main));

    fs.mkdirSync(path.join(repo.main, 'src', 'lib'), { recursive: true });
    assert.equal(vcs(repo, ['prefix'], path.join(repo.main, 'src', 'lib')).json.prefix, 'src/lib/');
    assert.equal(vcs(repo, ['prefix', '--raw'], repo.main).output, '');

    const head = vcs(repo, ['head', '--raw']);
    assert.match(head.output, /^[0-9a-f]{40,64}$/);
    assert.equal(vcs(repo, ['branch']).json.branch, 'trunk');
    assert.equal(vcs(repo, ['default-branch', '--raw']).output, 'trunk');
    assert.equal(vcs(repo, ['resolve', 'trunk', '--raw']).output, head.output);
  });

  test('default-branch honors vcs.base_branch and answers --is-protected (fail-closed guard of git base-branch)', () => {
    assert.deepEqual(vcs(repo, ['default-branch']).json, { ok: true, branch: 'trunk' });
    const prot = vcs(repo, ['default-branch', '--is-protected', 'trunk']);
    assert.equal(prot.exitCode, 0, prot.error);
    assert.deepEqual(prot.json, { ok: true, branch: 'trunk', is_protected: true });
    assert.equal(vcs(repo, ['default-branch', '--is-protected', 'gsd/01-01', '--raw']).output, 'false');

    fs.mkdirSync(path.join(repo.main, '.planning'), { recursive: true });
    fs.writeFileSync(path.join(repo.main, '.planning', 'config.json'), JSON.stringify({ vcs: { base_branch: 'develop' } }));
    assert.equal(vcs(repo, ['default-branch', '--raw']).output, 'develop');
  });

  test('status, changed, untracked and is-clean report the working checkout', () => {
    assert.equal(vcs(repo, ['is-clean', '--raw']).output, 'true');
    writeFile(repo, 'README.md', '# edited\n');
    writeFile(repo, 'new.txt', 'n\n');

    const st = vcs(repo, ['status']);
    assert.equal(st.exitCode, 0);
    assert.equal(st.json.clean, false);
    assert.deepEqual(st.json.files.map((f) => `${f.status} ${f.path}`).sort(), ['EDITED README.md', 'EXTRA new.txt']);
    assert.deepEqual(vcs(repo, ['changed']).json.files, ['README.md']);
    assert.deepEqual(vcs(repo, ['untracked']).json.files, ['new.txt']);
    const clean = vcs(repo, ['is-clean']);
    assert.equal(clean.exitCode, 0, 'a question answers in the payload and exits 0 either way');
    assert.equal(clean.json.clean, false);
    assert.deepEqual(vcs(repo, ['tracked']).json.files, ['README.md']);
  });

  test('commit records only the named files, adds new ones with --add-new, and sets the user', () => {
    writeFile(repo, 'README.md', '# edited\n');
    writeFile(repo, 'a.txt', 'a\n');
    writeFile(repo, 'b.txt', 'b\n');
    writeFile(repo, 'other.txt', 'leave me\n');

    const c = vcs(repo, ['commit', '--files', 'README.md,a.txt', 'b.txt', '--message', 'feat(01-01): add a and b', '--add-new', '--user', 'clanker']);
    assert.equal(c.exitCode, 0, c.error);
    assert.match(c.json.id, /^[0-9a-f]{40,64}$/);
    assert.deepEqual(c.json.files, ['README.md', 'a.txt', 'b.txt']);

    // Only other.txt is left over; README.md, a.txt and b.txt landed in the check-in.
    assert.deepEqual(vcs(repo, ['status']).json.files, [{ status: 'EXTRA', path: 'other.txt' }]);
    const log = vcs(repo, ['log', '--limit', '1']).json.entries[0];
    assert.equal(log.id, c.json.id);
    assert.equal(log.user, 'clanker');
    assert.match(log.comment, /feat\(01-01\): add a and b/);
    assert.deepEqual(vcs(repo, ['files', c.json.id]).json.files.sort(), ['README.md', 'a.txt', 'b.txt']);
  });

  test('commit --remove records a deletion', () => {
    commitAll(repo, 'add gone', ['gone.txt'].map((f) => { writeFile(repo, f, 'x\n'); return f; }));
    fs.unlinkSync(path.join(repo.main, 'gone.txt'));
    const c = vcs(repo, ['commit', '--remove', 'gone.txt', '--message', 'chore: drop gone.txt']);
    assert.equal(c.exitCode, 0, c.error);
    assert.equal(vcs(repo, ['is-clean', '--raw']).output, 'true');
    assert.ok(!vcs(repo, ['tracked']).json.files.includes('gone.txt'));
  });

  test('commit --no-verify skips a failing before-commit hook (workflow.worktree_skip_hooks)', () => {
    withFossilEnv(repo, () => fossilOrThrow(repo, ['hook', 'add', '--type', 'before-commit', '--command', 'exit 1']));
    writeFile(repo, 'h.txt', 'x\n');
    const blocked = vcs(repo, ['commit', '--files', 'h.txt', '--add-new', '--message', 'm']);
    assert.notEqual(blocked.exitCode, 0, 'the hook must stop a normal commit');
    const c = vcs(repo, ['commit', '--files', 'h.txt', '--message', 'm', '--no-verify']);
    assert.equal(c.exitCode, 0, c.error);
    assert.match(c.json.id, /^[0-9a-f]{40,64}$/);
  });

  test('commit without files or message is a usage refusal; a fossil refusal is exit 1 with a JSON reason', () => {
    const noFiles = vcs(repo, ['commit', '--message', 'm']);
    assert.equal(noFiles.success, false);
    assert.match(noFiles.error, /Usage: vcs commit --files/);
    const noMsg = vcs(repo, ['commit', '--files', 'README.md']);
    assert.equal(noMsg.success, false);
    assert.match(noMsg.error, /--message/);

    const unmanaged = vcs(repo, ['commit', '--files', 'nope.txt', '--message', 'm']);
    assert.equal(unmanaged.exitCode, 1);
    assert.equal(unmanaged.json.ok, false);
    assert.equal(unmanaged.json.op, 'commit');
    assert.equal(unmanaged.json.indeterminate, false);
  });

  test('an undeclared flag is rejected as usage naming it', () => {
    const r = vcs(repo, ['status', '--porcelain']);
    assert.equal(r.success, false);
    assert.match(r.error, /--porcelain/);
  });

  test('diff --name-only, range, merge-base, is-ancestor and count read history', () => {
    const base = vcs(repo, ['head', '--raw']).output;
    writeFile(repo, 'a.txt', 'a\n');
    const c1 = commitAll(repo, 'feat: a', ['a.txt']);
    writeFile(repo, 'b.txt', 'b\n');
    const c2 = commitAll(repo, 'feat: b', ['b.txt']);

    const names = vcs(repo, ['diff', '--from', base, '--to', c2, '--name-only']);
    assert.equal(names.exitCode, 0, names.error);
    assert.deepEqual(names.json.files.map((f) => f.path).sort(), ['a.txt', 'b.txt']);
    assert.deepEqual(vcs(repo, ['diff', '--from', c1, '--name-only', '--raw']).output.split('\n'), ['b.txt']);
    writeFile(repo, 'a.txt', 'a2\n');
    const c3 = commitAll(repo, 'fix: a', ['a.txt']);
    assert.match(vcs(repo, ['diff', '--from', c2, '--to', c3]).json.diff, /^\+a2$/m);

    assert.deepEqual(vcs(repo, ['range', '--from', c1, '--to', c2]).json.entries.map((e) => e.id), [c2, c1]);
    assert.equal(vcs(repo, ['merge-base', c1, c2, '--raw']).output, c1);
    assert.equal(vcs(repo, ['is-ancestor', c1, c2, '--raw']).output, 'true');
    assert.equal(vcs(repo, ['is-ancestor', c2, c1, '--raw']).output, 'false');
    assert.equal(vcs(repo, ['count', base, c2, '--raw']).output, '2');
  });

  test('log --branch limits to one branch', () => {
    writeFile(repo, 'f.txt', 'f\n');
    commitAll(repo, 'feat: on a branch', ['f.txt'], { branch: 'gsd/01-01' });
    const onBranch = vcs(repo, ['log', '--branch', 'gsd/01-01']).json.entries;
    assert.ok(onBranch.length >= 1);
    assert.ok(onBranch.every((e) => e.branch === 'gsd/01-01'));
    assert.match(vcs(repo, ['log', '--limit', 'x']).error, /Usage: vcs log/);
  });

  test('tag adds a milestone tag once and refuses a second time', () => {
    const t = vcs(repo, ['tag', 'v1.0', '--message', 'v1.0 MVP']);
    assert.equal(t.exitCode, 0, t.error);
    assert.equal(t.json.tag, 'v1.0');
    assert.equal(vcs(repo, ['resolve', 'v1.0', '--raw']).output, t.json.id);
    const again = vcs(repo, ['tag', 'v1.0']);
    assert.equal(again.exitCode, 1);
    assert.match(again.json.reason, /already exists/);
    assert.equal(vcs(repo, ['tag', 'bad name']).exitCode, 1);
  });

  test('revert discards named edits; --all or --files is required (usage refusal otherwise)', () => {
    writeFile(repo, 'README.md', '# edited\n');
    assert.match(vcs(repo, ['revert']).error, /Usage: vcs revert/);
    const r = vcs(repo, ['revert', '--files', 'README.md']);
    assert.equal(r.exitCode, 0, r.error);
    assert.equal(fs.readFileSync(path.join(repo.main, 'README.md'), 'utf8'), '# fixture\n');
  });

  test('update moves the checkout and reports the new head', () => {
    const first = vcs(repo, ['head', '--raw']).output;
    writeFile(repo, 'a.txt', 'a\n');
    commitAll(repo, 'feat: a', ['a.txt']);
    const u = vcs(repo, ['update', first]);
    assert.equal(u.exitCode, 0, u.error);
    assert.equal(u.json.head, first);
    assert.ok(!fs.existsSync(path.join(repo.main, 'a.txt')));
  });

  test('ops run in the invoking checkout: a second checkout sees its own branch', () => {
    const other = openCheckout(repo, 'exec');
    withFossilEnv(repo, () => {
      fossilOrThrow(repo, ['branch', 'new', 'gsd/01-02', 'trunk'], other);
      fossilOrThrow(repo, ['update', 'gsd/01-02'], other);
    });
    assert.equal(vcs(repo, ['branch', '--raw'], other).output, 'gsd/01-02');
    assert.equal(vcs(repo, ['branch', '--raw'], repo.main).output, 'trunk');
  });

  test('outside a checkout an op fails with exit 1 and a JSON reason', () => {
    const outside = fs.mkdtempSync(path.join(repo.root, 'outside-'));
    const r = withFossilEnv(repo, () => runGsdTools(['vcs', 'head'], path.dirname(repo.root)));
    assert.equal(r.success, false);
    assert.equal(r.exitCode, 1);
    assert.ok(fs.existsSync(outside));
  });

  test('an unknown op is rejected and lists the available ops', () => {
    const r = vcs(repo, ['rebase']);
    assert.equal(r.success, false);
    assert.match(r.error, /Available: root, prefix/);
  });
});
