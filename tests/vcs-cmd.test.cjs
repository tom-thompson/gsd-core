'use strict';

// hooks/lib/vcs-cmd.js: the token-walk classifier behind the fossil commit gate
// (gsd-validate-commit.sh) and the workflow guard's force-add block. Each
// spelling below was checked against fossil 2.29's own parsing.

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fc = require('./helpers/fast-check-setup.cjs');
const {
  isVcsSubcommand, skipToSubcommand, tokenize, resolveFossilCommand, isFossilExecutable, chdirArgument, FOSSIL_COMMANDS,
} = require('../hooks/lib/vcs-cmd.js');

describe('isVcsSubcommand(cmd, "commit")', () => {
  for (const cmd of [
    'fossil commit -m "x"',
    'fossil ci -m x',
    'fossil comm -m x',
    'fossil commi -m x',
    'fossil --user bob commit -m x',
    'fossil -U bob ci -m x',
    'fossil --user=bob commit -m x',
    'fossil --chdir /p commit -m x',
    'fossil --chdir=/p commit -m x',
    'fossil -q --nosync commit -m x',
    'FOSSIL_USER=x fossil commit -m x',
    'FOSSIL_USER=x FOO=1 /usr/local/bin/fossil commit -m x',
    'C:\\Tools\\fossil.exe commit -m x',
    'C:/Tools/FOSSIL.EXE ci -m x',
  ]) {
    test(`is a commit: ${JSON.stringify(cmd)}`, () => {
      assert.equal(isVcsSubcommand(cmd, 'commit'), true);
    });
  }

  for (const cmd of [
    'fossil checkout trunk',
    'fossil co trunk',
    'fossil c -m x', // ambiguous prefix: fossil refuses it
    'fossil -R repo.fossil commit -m x', // -R is not global: fossil rejects it before the command
    'fossil --args file.txt', // the command is spliced from a file: unknown
    'git commit -m x',
    'echo fossil commit',
    'fossil status',
    'fossilx commit -m x',
    '',
  ]) {
    test(`is not a commit: ${JSON.stringify(cmd)}`, () => {
      assert.equal(isVcsSubcommand(cmd, 'commit'), false);
    });
  }

  test('never throws on arbitrary input (property)', () => {
    fc.assert(fc.property(fc.string({ maxLength: 200 }), (cmd) => {
      const r = isVcsSubcommand(cmd, 'commit');
      return r === true || r === false;
    }));
  });
});

describe('resolveFossilCommand', () => {
  test('exact names win over prefixes; aliases map to their command', () => {
    assert.equal(resolveFossilCommand('add'), 'add');
    assert.equal(resolveFossilCommand('ci'), 'commit');
    assert.equal(resolveFossilCommand('co'), 'checkout');
    assert.equal(resolveFossilCommand('cherry-pick'), 'cherrypick');
    assert.equal(resolveFossilCommand('stat'), 'changes');
    assert.equal(resolveFossilCommand('addr'), 'addremove');
  });

  test('an ambiguous or unknown word resolves to null', () => {
    for (const w of ['ad', 'c', 'ch', 'che', 'sta', 'nosuchcommand', '', '-q']) {
      assert.equal(resolveFossilCommand(w), null, w);
    }
  });

  test('every listed command resolves to itself or its canonical alias', () => {
    const CANONICAL = { delete: 'rm', forget: 'rm', rename: 'mv', status: 'changes' };
    for (const name of FOSSIL_COMMANDS) assert.equal(resolveFossilCommand(name), CANONICAL[name] || name);
  });
});

describe('skipToSubcommand / chdirArgument / isFossilExecutable', () => {
  test('skipToSubcommand lands on the command word', () => {
    const tokens = tokenize('FOSSIL_USER=x fossil --user bob -q add -f s.env');
    assert.equal(tokens[skipToSubcommand(tokens)], 'add');
  });

  test('--args makes the command unknowable', () => {
    assert.equal(skipToSubcommand(tokenize('fossil --args f')), -1);
  });

  test('chdirArgument returns the last --chdir value, either spelling', () => {
    assert.equal(chdirArgument(tokenize('fossil --chdir /a --chdir=/b add x')), '/b');
    assert.equal(chdirArgument(tokenize('fossil add x')), null);
  });

  test('isFossilExecutable matches the basename only', () => {
    assert.equal(isFossilExecutable('/opt/bin/fossil'), true);
    assert.equal(isFossilExecutable('D:\\f\\fossil.exe'), true);
    assert.equal(isFossilExecutable('fossil-scm'), false);
    assert.equal(isFossilExecutable('git'), false);
  });
});
