'use strict';

// ADR-XXXX §4 (Phase 7c): the standard GSD Fossil ticket schema (src/fossil-tickets.cts).
// Real repositories (tests/helpers/fossil-repo.cjs): apply then check is clean, hand
// edits and new users show as drift, a v1 -> v2 migration (test fixture under
// tests/fixtures/fossil-tickets) keeps ticket data, and queue lists the agent's work.

const { describe, test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { skipUnless } = require('./helpers/bash-probe.cjs');
const {
  createFossilRepo,
  cleanupFossilRepo,
  addUser,
  fossilOrThrow,
  withFossilEnv,
} = require('./helpers/fossil-repo.cjs');
const { createTempDir, cleanup } = require('./helpers.cjs');
const { runTools } = require('./helpers/gsd-tools-cli.cjs');

const ROOT = path.join(__dirname, '..');
const tickets = require(path.join(ROOT, 'gsd-core', 'bin', 'lib', 'fossil-tickets.cjs'));
const SHIPPED = path.join(ROOT, 'gsd-core', 'templates', 'fossil-tickets');
const V2_FIXTURE = path.join(__dirname, 'fixtures', 'fossil-tickets');

const skip = skipUnless('fossil');
const config = tickets.ticketsConfigFrom(null);

function driftKinds(result) {
  return result.drift.map((d) => `${d.kind}:${d.item}`);
}

/** Run module calls with the fixture's FOSSIL_HOME/FOSSIL_USER. */
function inRepo(repo, fn) {
  return withFossilEnv(repo, fn);
}

describe('pure helpers', () => {
  test('a generated config file parses back to the same values, multi-byte text included', () => {
    const schema = {
      version: 1,
      config: { 'ticket-common': "set a {x y}\n# it's — fine\n", 'ticket-table': 'CREATE TABLE ticket(x);\n' },
      reports: [{ title: "GSD: it's", sql: "SELECT 'a' AS '#'\nFROM ticket" }],
    };
    const text = tickets.buildConfigFile(schema, [{ title: 'Mine', sql: 'SELECT 1' }], 1800000000);
    const parsed = tickets.parseConfigExport(Buffer.from(text, 'utf8'));
    assert.equal(parsed.config.get('ticket-common').value, schema.config['ticket-common']);
    assert.equal(parsed.config.get('ticket-common').mtime, 1800000000);
    assert.equal(parsed.config.get('ticket-table').value, schema.config['ticket-table']);
    assert.equal(parsed.reports.get("GSD: it's").sqlcode, schema.reports[0].sql);
    assert.equal(parsed.reports.get('Mine').sqlcode, 'SELECT 1');
  });

  test('fossil --quote encoding round-trips special characters', () => {
    const value = 'a b\tc\nd\\e\r\f';
    assert.equal(tickets.fossilUnquote(tickets.fossilQuote(value)), value);
    assert.equal(tickets.fossilQuote('a b'), 'a\\sb');
  });

  test('TH1 lists: words and brace groups', () => {
    assert.deepEqual(tickets.parseTh1List(' unassigned clanker {two words} x '), ['unassigned', 'clanker', 'two words', 'x']);
  });

  test('assignees: unassigned, agent, real logins sorted, extras; built-in roles and unsafe names left out', () => {
    const loaded = tickets.loadSchema(SHIPPED, 1);
    assert.equal(loaded.ok, true);
    const cfg = tickets.ticketsConfigFrom({ tickets: { extra_assignees: ['ops-team', 'bad name', 'alice'] } });
    const r = tickets.resolveAssignees(['zed', 'admin', 'anonymous', 'nobody', 'developer', 'reader', 'alice'], cfg, loaded.value.manifest);
    assert.deepEqual(r.assignees, ['unassigned', 'clanker', 'admin', 'alice', 'zed', 'ops-team']);
    assert.deepEqual(r.rejected, ['bad name']);
  });

  test('config defaults and overrides', () => {
    const d = tickets.ticketsConfigFrom(null);
    assert.equal(d.agentAssignee, 'clanker');
    assert.deepEqual(d.externalCategories, ['bug', 'chore', 'ops', 'support', 'research']);
    assert.equal(d.schemaVersion, null);
    const o = tickets.ticketsConfigFrom({ tickets: { agent_assignee: 'robot', external_categories: ['x'], schema_version: 1 } });
    assert.equal(o.agentAssignee, 'robot');
    assert.deepEqual(o.externalCategories, ['x']);
    assert.equal(o.schemaVersion, 1);
    assert.equal(tickets.ticketsConfigFrom({ tickets: { agent_assignee: "x'; DROP" } }).agentAssignee, 'clanker');
  });

  test('the shipped templates are v1 and every manifest file exists', () => {
    assert.deepEqual(tickets.listVersions(SHIPPED), [1]);
    const loaded = tickets.loadSchema(SHIPPED, 1);
    assert.equal(loaded.ok, true, loaded.reason);
    assert.equal(tickets.schemaVersionOf(loaded.value.config['ticket-common']), 1);
    assert.ok(loaded.value.reports.some((r) => r.title === 'All Tickets'), 'the stock report is shipped: importing reports replaces them all');
  });

  test('a fossil that times out is could-not-tell, not drift', () => {
    const exec = () => ({ stdout: '', stderr: '', exitCode: 1, signal: null, timedOut: true, error: Object.assign(new Error('t'), { code: 'ETIMEDOUT' }) });
    const r = tickets.checkTickets({ cwd: process.cwd(), config }, { exec });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'could_not_tell');
    assert.equal(r.indeterminate, true);
  });
});

describe('tickets apply / check on a real repository', { skip }, () => {
  let repo;
  beforeEach(() => { repo = createFossilRepo({ prefix: 'gsd-tickets-' }); });
  afterEach(() => cleanupFossilRepo(repo));

  test('a fresh repository reports not_installed and recommends apply', () => {
    const r = inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false }));
    assert.equal(r.ok, true);
    assert.equal(r.in_sync, false);
    assert.deepEqual(driftKinds(r), ['not_installed:ticket-common']);
    assert.deepEqual(r.actions, ['apply']);
  });

  test('apply then check: no drift, the agent user exists, the full report set replaced the stock one', () => {
    const applied = inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }));
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.schema_version, 1);
    assert.equal(applied.agent.created, true);
    assert.deepEqual(applied.assignees, ['unassigned', 'clanker', 'gsd-test']);

    const r = inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false }));
    assert.equal(r.ok, true);
    assert.deepEqual(r.drift, []);
    assert.equal(r.in_sync, true);
    assert.equal(r.schema.installed, 1);

    const caps = fossilOrThrow(repo, ['user', 'capabilities', 'clanker']);
    for (const c of 'cijknortw') assert.ok(caps.includes(c), `clanker has capability ${c} (got ${caps})`);
    const reports = fossilOrThrow(repo, ['ticket', 'ls', 'reports']);
    assert.match(reports, /All Tickets/);
    assert.match(reports, /GSD: clanker queue/);
    const fields = fossilOrThrow(repo, ['ticket', 'ls', 'fields']).split(/\r?\n/);
    for (const col of ['assigned_to', 'opened_by', 'gsd_scope', 'gsd_kind', 'gsd_parent', 'gsd_checkin']) assert.ok(fields.includes(col), col);
  });

  test('a second apply is idempotent and keeps a user-defined report', () => {
    inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }));
    fossilOrThrow(repo, ['sql', "INSERT INTO reportfmt(owner,title,mtime,cols,sqlcode) VALUES('gsd-test','Mine',now(),'','SELECT tkt_uuid AS ''#'' FROM ticket')"]);
    const again = inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }));
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.agent.created, false);
    assert.deepEqual(again.preserved_reports, ['Mine']);
    const r = inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false }));
    assert.deepEqual(r.drift, []);
    assert.deepEqual(r.extra_reports, ['Mine']);
  });

  test('a hand-edited report is flagged, and apply puts it back', () => {
    inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }));
    fossilOrThrow(repo, ['sql', "UPDATE reportfmt SET sqlcode='SELECT 1 AS ''#''' WHERE title='GSD: Blocked'"]);
    const r = inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false }));
    assert.deepEqual(driftKinds(r), ['report_modified:GSD: Blocked']);
    assert.deepEqual(r.actions, ['apply']);
    inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }));
    assert.deepEqual(inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false })).drift, []);
  });

  test('a hand-edited page is flagged', () => {
    inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }));
    fossilOrThrow(repo, ['sql', "UPDATE config SET value=value||'<p>local</p>', mtime=now() WHERE name='ticket-viewpage'"]);
    const r = inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false }));
    assert.deepEqual(driftKinds(r), ['config:ticket-viewpage']);
  });

  test('a new repository user is assignee drift until apply regenerates the list', () => {
    inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }));
    addUser(repo, 'alice');
    const r = inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false }));
    assert.deepEqual(driftKinds(r), ['assignees:assigned_choices']);
    assert.match(r.drift[0].detail, /missing: alice/);
    const applied = inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }));
    assert.ok(applied.assignees.includes('alice'));
    assert.deepEqual(inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false })).drift, []);
  });

  test('a GSD config that records no version is config_version drift', () => {
    inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }));
    const r = inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: true }));
    assert.deepEqual(driftKinds(r), ['config_version:tickets.schema_version']);
    const recorded = tickets.ticketsConfigFrom({ tickets: { schema_version: 1 } });
    assert.deepEqual(inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config: recorded, configPresent: true })).drift, []);
  });
});

describe('tickets new / set / list / queue', { skip }, () => {
  let repo;
  beforeEach(() => {
    repo = createFossilRepo({ prefix: 'gsd-tickets-' });
    addUser(repo, 'alice');
    inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }));
  });
  afterEach(() => cleanupFossilRepo(repo));

  const add = (o) => inRepo(repo, () => tickets.newTicket({ cwd: repo.main, config, ...o }));

  test('new fills the gsd_* fields and defaults; set changes status as the agent with a remark', () => {
    const phase = add({ title: 'Phase 03', kind: 'phase', phase: '03', milestone: 'v1.2' });
    assert.equal(phase.ok, true, JSON.stringify(phase));
    const plan = add({ title: 'Plan 03-01', kind: 'plan', phase: '03', plan: '03-01', parent: phase.uuid, wiki: 'GSD/phases/03-auth/03-01-PLAN', assign: 'clanker', comment: "line one\nit's two" });
    assert.equal(plan.ok, true, JSON.stringify(plan));
    assert.equal(plan.fields.status, 'Open');
    assert.equal(plan.fields.gsd_scope, 'gsd');
    assert.equal(plan.fields.opened_by, 'gsd-test');

    const set = inRepo(repo, () => tickets.setTicket({ cwd: repo.main, config, uuid: plan.uuid, status: 'In Progress', branch: 'gsd/03-01', comment: 'started', user: 'clanker' }));
    assert.equal(set.ok, true, JSON.stringify(set));
    const history = fossilOrThrow(repo, ['ticket', 'history', plan.uuid]);
    assert.match(history, /Ticket Change by clanker/);

    const listed = inRepo(repo, () => tickets.listTickets({ cwd: repo.main, config, plan: '03-01' }));
    assert.equal(listed.count, 1);
    const t = listed.tickets[0];
    assert.equal(t.status, 'In Progress');
    assert.equal(t.gsd_parent, phase.uuid);
    assert.equal(t.gsd_wiki, 'GSD/phases/03-auth/03-01-PLAN');
    assert.equal(t.gsd_branch, 'gsd/03-01');
    assert.equal(t.assigned_to, 'clanker');
  });

  test('values outside the schema are refused before fossil runs', () => {
    assert.equal(add({ title: 'x', kind: 'nonsense' }).reason, 'invalid_kind');
    assert.equal(add({ title: 'x', kind: 'plan', status: 'Fixed' }).reason, 'invalid_status');
    assert.equal(add({ title: 'x', kind: 'plan', assign: 'mallory' }).reason, 'unknown_assignee');
    assert.equal(add({ title: 'x', kind: 'external', category: 'nope' }).reason, 'invalid_category');
    const ext = add({ title: 'Rotate certs', kind: 'external', category: 'ops', assign: 'alice' });
    assert.equal(ext.ok, true);
    assert.equal(ext.fields.gsd_scope, 'external');
  });

  test('queue lists only active tickets assigned to the agent, oldest first', () => {
    const first = add({ title: 'Q1', kind: 'plan', assign: 'clanker' });
    const second = add({ title: 'Q2', kind: 'task', assign: 'clanker', status: 'Blocked' });
    add({ title: 'done', kind: 'plan', assign: 'clanker', status: 'Closed' });
    add({ title: 'verified', kind: 'plan', assign: 'clanker', status: 'Verified' });
    add({ title: 'alice', kind: 'plan', assign: 'alice' });
    add({ title: 'nobody', kind: 'todo' });
    const q = inRepo(repo, () => tickets.queueTickets({ cwd: repo.main, config }));
    assert.equal(q.ok, true);
    assert.equal(q.agent, 'clanker');
    assert.deepEqual(q.tickets.map((t) => t.uuid), [first.uuid, second.uuid]);
    const report = fossilOrThrow(repo, ['ticket', 'show', 'GSD: clanker queue']);
    assert.equal(report.split(/\r?\n/).length - 1, 2, 'the queue report agrees with tickets queue');
  });
});

describe('tickets migrate v1 -> v2 (test fixture)', { skip }, () => {
  let repo;
  let root;
  beforeEach(() => {
    repo = createFossilRepo({ prefix: 'gsd-tickets-' });
    root = createTempDir('gsd-ticket-templates-');
    fs.cpSync(SHIPPED, root, { recursive: true });
  });
  afterEach(() => {
    cleanupFossilRepo(repo);
    cleanup(root);
  });

  test('old tickets keep their data, a status is remapped and the new column is backfilled', () => {
    const deps = { templatesRoot: root };
    assert.equal(inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }, deps)).ok, true);
    const review = inRepo(repo, () => tickets.newTicket({ cwd: repo.main, config, title: 'Plan 02-01', kind: 'plan', phase: '02', plan: '02-01', status: 'Review', assign: 'clanker' }, deps));
    const open = inRepo(repo, () => tickets.newTicket({ cwd: repo.main, config, title: 'Todo', kind: 'todo', milestone: 'v1.0' }, deps));
    assert.equal(review.ok && open.ok, true);
    assert.equal(inRepo(repo, () => tickets.migrateTickets({ cwd: repo.main, config }, deps)).reason, undefined, 'migrate at the current version is a no-op');

    fs.cpSync(V2_FIXTURE, root, { recursive: true });
    const before = inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false }, deps));
    assert.deepEqual(driftKinds(before), ['outdated:ticket-common']);
    assert.deepEqual(before.actions, ['migrate']);
    assert.equal(inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }, deps)).reason, 'outdated_use_migrate');

    const m = inRepo(repo, () => tickets.migrateTickets({ cwd: repo.main, config }, deps));
    assert.equal(m.ok, true, JSON.stringify(m));
    assert.equal(m.from, 1);
    assert.equal(m.to, 2);
    assert.deepEqual(m.steps.map((s) => `${s.op}:${s.changed}`), ['apply_templates:0', 'remap:1', 'backfill:2']);

    const after = inRepo(repo, () => tickets.listTickets({ cwd: repo.main, config }, deps));
    const byUuid = Object.fromEntries(after.tickets.map((t) => [t.uuid, t]));
    assert.equal(byUuid[review.uuid].status, 'In Review');
    assert.equal(byUuid[review.uuid].title, 'Plan 02-01');
    assert.equal(byUuid[review.uuid].gsd_plan, '02-01');
    assert.equal(byUuid[review.uuid].assigned_to, 'clanker');
    assert.equal(byUuid[open.uuid].status, 'Open');
    assert.equal(byUuid[open.uuid].gsd_milestone, 'v1.0');
    const rows = inRepo(repo, () => tickets.queryTickets(repo.main, null)).value;
    assert.deepEqual(rows.map((t) => t.gsd_estimate), ['unknown', 'unknown']);

    const check = inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false }, deps));
    assert.deepEqual(check.drift, []);
    assert.equal(check.schema.installed, 2);
    const q = inRepo(repo, () => tickets.queueTickets({ cwd: repo.main, config }, deps));
    assert.deepEqual(q.tickets.map((t) => t.uuid), [review.uuid], 'the v2 active statuses include In Review');
  });

  test('a migration file with an unknown op stops before anything changes', () => {
    const deps = { templatesRoot: root };
    inRepo(repo, () => tickets.applyTickets({ cwd: repo.main, config }, deps));
    fs.cpSync(V2_FIXTURE, root, { recursive: true });
    fs.writeFileSync(path.join(root, 'migrations', '1-to-2.json'), JSON.stringify({ from: 1, to: 2, steps: [{ op: 'drop_column', field: 'x' }] }));
    const m = inRepo(repo, () => tickets.migrateTickets({ cwd: repo.main, config }, deps));
    assert.equal(m.reason, 'bad_migration');
    const check = inRepo(repo, () => tickets.checkTickets({ cwd: repo.main, config, configPresent: false }, deps));
    assert.equal(check.schema.installed, 1);
  });
});

describe('gsd-tools tickets (CLI)', { skip }, () => {
  let repo;
  beforeEach(() => {
    repo = createFossilRepo({ prefix: 'gsd-tickets-cli-' });
    fs.mkdirSync(path.join(repo.main, '.planning'));
    fs.writeFileSync(path.join(repo.main, '.planning', 'config.json'), JSON.stringify({ tickets: { external_categories: ['bug', 'ops'] } }, null, 2));
  });
  afterEach(() => cleanupFossilRepo(repo));

  const cli = (args) => inRepo(repo, () => runTools(['tickets', ...args], repo.main));

  test('apply records the schema version in GSD config; check is then clean; new/set/queue answer JSON', () => {
    const applied = cli(['apply']);
    assert.equal(applied.exitCode, 0, applied.stderr || applied.stdout);
    const a = JSON.parse(applied.stdout);
    assert.equal(a.ok, true);
    assert.equal(a.config_recorded, true);
    const cfg = JSON.parse(fs.readFileSync(path.join(repo.main, '.planning', 'config.json'), 'utf8'));
    assert.equal(cfg.tickets.schema_version, 1);
    assert.deepEqual(cfg.tickets.external_categories, ['bug', 'ops'], 'other tickets.* keys are kept');

    const check = JSON.parse(cli(['check']).stdout);
    assert.equal(check.in_sync, true, JSON.stringify(check.drift));

    const created = cli(['new', '--title', 'Plan 01-01', '--kind', 'plan', '--plan', '01-01', '--assign', 'clanker', '--as-agent']);
    assert.equal(created.exitCode, 0, created.stderr || created.stdout);
    const uuid = JSON.parse(created.stdout).uuid;
    assert.equal(JSON.parse(created.stdout).fields.opened_by, 'clanker');

    const bad = cli(['set', uuid, '--status', 'Fixed']);
    assert.equal(bad.exitCode, 1);
    assert.equal(JSON.parse(bad.stdout).reason, 'invalid_status');

    assert.equal(cli(['set', uuid, '--status', 'Review', '--checkin', 'abc123', '--as-agent']).exitCode, 0);
    const queue = JSON.parse(cli(['queue']).stdout);
    assert.deepEqual(queue.tickets.map((t) => [t.uuid, t.status, t.gsd_checkin]), [[uuid, 'Review', 'abc123']]);
    const listed = JSON.parse(cli(['list', '--status', 'Review', '--status', 'Open']).stdout);
    assert.equal(listed.count, 1);
  });

  test('an unknown subcommand and an undeclared flag are usage errors', () => {
    assert.notEqual(cli(['bogus']).exitCode, 0);
    const r = cli(['check', '--nope']);
    assert.notEqual(r.exitCode, 0);
    assert.match(r.stderr + r.stdout, /--nope/);
  });
});
