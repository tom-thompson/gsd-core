/**
 * fossil-tickets.cts — the standard GSD schema for Fossil tickets (ADR-XXXX §4).
 *
 * Versioned templates live in gsd-core/templates/fossil-tickets/v<N>/ with ordered
 * steps in migrations/. `check` compares the repository's live ticket configuration
 * with the templates, `apply` installs them, `migrate` runs the steps between the
 * installed and the newest version, and new/set/list/queue are thin wrappers over
 * `fossil ticket` that fill in the gsd_* fields.
 *
 * Fossil 2.29 facts (ADR spike): the schema goes in as a `fossil configuration
 * import` file of `config /config N` and `config /reportfmt N` cards, and importing
 * /reportfmt replaces the whole report table, so the full set is always sent. TH1
 * cannot read the user table, so the assignee list is generated here. `fossil
 * ticket set|add` reject unknown fields.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFossil as execFossilSeam, type SpawnResultOutput } from './shell-command-projection.cjs';
import type { ExecFossilFn, VcsResult } from './vcs.cjs';

// ─── Types ────────────────────────────────────────────────────────────────────

export interface TicketsDeps {
  /** Override the fossil runner (default: execFossil from shell-command-projection). */
  exec?: ExecFossilFn;
  /** Per-call timeout in ms (default 30s: a configuration import rewrites tables). */
  timeout?: number;
  /** Override the templates root (default: gsd-core/templates/fossil-tickets). */
  templatesRoot?: string;
  /** Clock in ms, for the configuration card mtimes. */
  now?: () => number;
}

/** The `tickets.*` GSD config keys, resolved with their defaults. */
export interface TicketsConfig {
  agentAssignee: string;
  extraAssignees: string[];
  externalCategories: string[];
  autoCreate: string[];
  /** `tickets.schema_version`; null when not recorded. */
  schemaVersion: number | null;
}

export interface SchemaManifest {
  schema: number;
  description?: string;
  columns: string[];
  statuses: string[];
  active_statuses: string[];
  scopes: string[];
  kinds: string[];
  default_categories: string[];
  unassigned: string;
  agent_caps: string;
  builtin_users: string[];
  config: Record<string, string>;
  reports: Array<{ title: string; file: string }>;
}

export interface Report {
  title: string;
  sql: string;
}

export interface RenderedSchema {
  version: number;
  manifest: SchemaManifest;
  config: Record<string, string>;
  reports: Report[];
}

export interface DriftItem {
  kind: string;
  item: string;
  detail: string;
}

interface ExportedConfig {
  config: Map<string, { mtime: number; value: string }>;
  reports: Map<string, { mtime: number; sqlcode: string; cols: string; jx: string }>;
}

export interface Ticket {
  uuid: string;
  [field: string]: string;
}

type Result<T> = { ok: true } & T;
type Failure = { ok: false; reason: string; detail: string; indeterminate?: boolean };

export const DEFAULT_AGENT = 'clanker';
export const DEFAULT_TIMEOUT_MS = 30_000;
/** Logins and assignee names that are safe in TH1 lists and SQL literals. */
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9_.@+-]*$/;
const UUID_RE = /^[0-9a-f]{4,64}$/i;
const SCHEMA_LINE_RE = /^\s*set\s+gsd_ticket_schema\s+(\d+)\s*$/m;
const MIGRATION_OPS = new Set(['apply_templates', 'remap', 'backfill']);

// ─── Small helpers ────────────────────────────────────────────────────────────

function failure(reason: string, detail: string, indeterminate = false): Failure {
  return { ok: false, reason, detail, ...(indeterminate ? { indeterminate } : {}) };
}

function run(args: string[], cwd: string, deps: TicketsDeps, maxBuffer?: number): SpawnResultOutput {
  const exec = deps.exec ?? execFossilSeam;
  const opts: { cwd: string; timeout: number; maxBuffer?: number } = { cwd, timeout: deps.timeout ?? DEFAULT_TIMEOUT_MS };
  if (maxBuffer !== undefined) opts.maxBuffer = maxBuffer;
  return exec(args, opts);
}

function spawnFailure(r: SpawnResultOutput, what: string): Failure {
  const indeterminate = r.timedOut || r.signal !== null || r.exitCode === 127 || (r.error !== null && r.exitCode !== 0);
  const detail = r.timedOut ? 'timed out' : (r.stderr || r.stdout || (r.error ? r.error.message : '') || `exit ${r.exitCode}`).trim();
  return failure(indeterminate ? 'could_not_tell' : 'fossil_failed', `${what}: ${detail}`, indeterminate);
}

export function sqlQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Normalize text for comparison: LF line ends, no trailing blanks, no trailing blank lines. */
export function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, '\n').split('\n').map(l => l.replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');
}

/** A TH1 list of plain words (names were checked against LOGIN_RE or are list-safe). */
function th1List(items: string[]): string {
  return items.join(' ');
}

/** Parse a TH1 list body: words separated by blanks, `{a b}` grouped. */
export function parseTh1List(body: string): string[] {
  const out: string[] = [];
  const re = /\{([^}]*)\}|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) out.push(m[1] !== undefined ? m[1] : m[2]);
  return out;
}

/** Encode a value for `fossil ticket add|set --quote`. */
export function fossilQuote(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/ /g, '\\s').replace(/\t/g, '\\t').replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r').replace(/\f/g, '\\f').replace(/\v/g, '\\v').replace(/\0/g, '\\0');
}

/** Decode a value printed by `fossil ticket show --quote`. */
export function fossilUnquote(value: string): string {
  const map: Record<string, string> = { s: ' ', t: '\t', n: '\n', r: '\r', f: '\f', v: '\v', '0': '\0', '\\': '\\' };
  return value.replace(/\\(.)/g, (whole, c: string) => (c in map ? map[c] : whole));
}

function uniq(items: string[]): string[] {
  return [...new Set(items)];
}

function julianToIso(value: string): string {
  const jd = Number(value);
  if (!Number.isFinite(jd) || value === '') return '';
  return new Date(Math.round((jd - 2440587.5) * 86_400_000)).toISOString();
}

// ─── Templates ────────────────────────────────────────────────────────────────

export function defaultTemplatesRoot(): string {
  // Compiled to gsd-core/bin/lib/; the templates ship in gsd-core/templates/.
  return path.join(__dirname, '..', '..', 'templates', 'fossil-tickets');
}

function rootOf(deps: TicketsDeps): string {
  return deps.templatesRoot ?? defaultTemplatesRoot();
}

/** Schema versions with a v<N>/manifest.json under the templates root, ascending. */
export function listVersions(root: string): number[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  return names
    .map(n => /^v(\d+)$/.exec(n))
    .filter((m): m is RegExpExecArray => m !== null && fs.existsSync(path.join(root, m[0], 'manifest.json')))
    .map(m => Number(m[1]))
    .sort((a, b) => a - b);
}

export function currentVersion(root: string): number | null {
  const versions = listVersions(root);
  return versions.length ? versions[versions.length - 1] : null;
}

/** Read one version's templates. File paths in the manifest are relative to v<N>/. */
export function loadSchema(root: string, version: number): VcsResult<{ manifest: SchemaManifest; config: Record<string, string>; reports: Report[] }> {
  const dir = path.join(root, `v${version}`);
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as SchemaManifest;
    if (manifest.schema !== version) {
      return { ok: false, reason: `v${version}/manifest.json declares schema ${manifest.schema}`, indeterminate: false };
    }
    const read = (rel: string): string => fs.readFileSync(path.join(dir, rel), 'utf8');
    const config: Record<string, string> = {};
    for (const [name, rel] of Object.entries(manifest.config)) config[name] = read(rel);
    const reports = manifest.reports.map(r => ({ title: r.title, sql: read(r.file) }));
    return { ok: true, value: { manifest, config, reports } };
  } catch (err) {
    return { ok: false, reason: `cannot read ticket schema v${version}: ${(err as Error).message}`, indeterminate: false };
  }
}

export interface RenderInputs {
  agent: string;
  assignees: string[];
  categories: string[];
}

function substitute(text: string, inputs: RenderInputs): string {
  return text
    .replace(/@GSD_AGENT@/g, inputs.agent)
    .replace(/@GSD_ASSIGNEES@/g, th1List(inputs.assignees))
    .replace(/@GSD_CATEGORIES@/g, th1List(inputs.categories));
}

/** Fill the placeholders of one version's templates. */
export function renderSchema(root: string, version: number, inputs: RenderInputs): VcsResult<RenderedSchema> {
  const loaded = loadSchema(root, version);
  if (!loaded.ok) return loaded;
  const { manifest, config, reports } = loaded.value;
  const rendered: Record<string, string> = {};
  for (const [name, text] of Object.entries(config)) rendered[name] = substitute(text, inputs);
  return {
    ok: true,
    value: {
      version,
      manifest,
      config: rendered,
      reports: reports.map(r => ({ title: substitute(r.title, inputs), sql: substitute(r.sql, inputs) })),
    },
  };
}

// ─── Configuration file format ────────────────────────────────────────────────

/**
 * One configuration card: `config /<table> N`, a newline, then the payload,
 * where N is the payload's byte length without the trailing newline.
 */
function card(table: string, payload: string): string {
  return `config /${table} ${Buffer.byteLength(payload, 'utf8')}\n${payload}\n`;
}

/** The import file for a rendered schema plus reports to keep. `mtime` is unix seconds. */
export function buildConfigFile(schema: RenderedSchema, keepReports: Report[], mtime: number): string {
  let out = `# GSD ticket schema v${schema.version}, generated by gsd-tools tickets apply\n`;
  for (const [name, value] of Object.entries(schema.config)) {
    out += card('config', `${mtime} ${sqlQuote(name)} value ${sqlQuote(value)}`);
  }
  for (const r of [...schema.reports, ...keepReports]) {
    out += card('reportfmt', `${mtime} ${sqlQuote(r.title)} cols '' sqlcode ${sqlQuote(r.sql)} jx '{}'`);
  }
  return out;
}

/** Tokens of a card payload: bare words/numbers and SQL-quoted strings. */
function tokenizePayload(payload: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < payload.length) {
    const c = payload[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === "'") {
      let value = '';
      i++;
      while (i < payload.length) {
        if (payload[i] === "'") {
          if (payload[i + 1] === "'") { value += "'"; i += 2; continue; }
          i++;
          break;
        }
        value += payload[i++];
      }
      tokens.push(value);
    } else {
      let word = '';
      while (i < payload.length && !/\s/.test(payload[i])) word += payload[i++];
      tokens.push(word);
    }
  }
  return tokens;
}

/** Parse a `fossil configuration export` file (cards are byte-counted, so this works on bytes). */
export function parseConfigExport(buf: Buffer): ExportedConfig {
  const out: ExportedConfig = { config: new Map(), reports: new Map() };
  let pos = 0;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    const line = buf.subarray(pos, nl < 0 ? buf.length : nl).toString('utf8').replace(/\r$/, '');
    pos = nl < 0 ? buf.length : nl + 1;
    const m = /^config \/(\w+) (\d+)$/.exec(line);
    if (!m) continue;
    const payload = buf.subarray(pos, pos + Number(m[2])).toString('utf8');
    pos += Number(m[2]);
    const tokens = tokenizePayload(payload);
    const mtime = Number(tokens[0]);
    const fields = new Map<string, string>();
    for (let k = 2; k + 1 < tokens.length; k += 2) fields.set(tokens[k], tokens[k + 1]);
    if (m[1] === 'config') {
      out.config.set(tokens[1], { mtime, value: fields.get('value') ?? '' });
    } else if (m[1] === 'reportfmt') {
      out.reports.set(tokens[1], { mtime, sqlcode: fields.get('sqlcode') ?? '', cols: fields.get('cols') ?? '', jx: fields.get('jx') ?? '' });
    }
  }
  return out;
}

// ─── Live repository reads ────────────────────────────────────────────────────

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gsd-tickets-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function exportTicketConfig(cwd: string, deps: TicketsDeps = {}): Result<{ value: ExportedConfig }> | Failure {
  return withTempDir(dir => {
    const file = path.join(dir, 'ticket.cfg');
    const r = run(['configuration', 'export', 'ticket', file], cwd, deps);
    if (r.exitCode !== 0) return spawnFailure(r, 'fossil configuration export ticket');
    return { ok: true as const, value: parseConfigExport(fs.readFileSync(file)) };
  });
}

export function listUsers(cwd: string, deps: TicketsDeps = {}): Result<{ value: string[] }> | Failure {
  const r = run(['user', 'list'], cwd, deps);
  if (r.exitCode !== 0) return spawnFailure(r, 'fossil user list');
  const logins = r.stdout.split(/\r?\n/).map(l => l.trim().split(/\s+/)[0]).filter(l => l && l.length > 0);
  return { ok: true, value: logins };
}

function userCaps(cwd: string, login: string, deps: TicketsDeps): Result<{ value: string }> | Failure {
  const r = run(['user', 'capabilities', login], cwd, deps);
  if (r.exitCode !== 0) return spawnFailure(r, `fossil user capabilities ${login}`);
  return { ok: true, value: r.stdout.trim() };
}

export function ticketFields(cwd: string, deps: TicketsDeps = {}): Result<{ value: string[] }> | Failure {
  const r = run(['ticket', 'ls', 'fields'], cwd, deps);
  if (r.exitCode !== 0) return spawnFailure(r, 'fossil ticket ls fields');
  return { ok: true, value: r.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean) };
}

/** The schema version a ticket-common script declares, or null. */
export function schemaVersionOf(common: string | undefined): number | null {
  if (!common) return null;
  const m = SCHEMA_LINE_RE.exec(common);
  return m ? Number(m[1]) : null;
}

// ─── Config ───────────────────────────────────────────────────────────────────

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every(v => typeof v === 'string') ? value : null;
}

/** Resolve the `tickets.*` keys of a parsed config.json (or null) with their defaults. */
export function ticketsConfigFrom(raw: Record<string, unknown> | null, manifest?: SchemaManifest): TicketsConfig {
  const t = (raw && typeof raw.tickets === 'object' && raw.tickets !== null ? raw.tickets : {}) as Record<string, unknown>;
  const agent = typeof t.agent_assignee === 'string' && LOGIN_RE.test(t.agent_assignee) ? t.agent_assignee : DEFAULT_AGENT;
  const version = typeof t.schema_version === 'number' && Number.isInteger(t.schema_version) ? t.schema_version : null;
  return {
    agentAssignee: agent,
    extraAssignees: stringList(t.extra_assignees) ?? [],
    externalCategories: stringList(t.external_categories) ?? (manifest ? manifest.default_categories : ['bug', 'chore', 'ops', 'support', 'research']),
    autoCreate: stringList(t.auto_create) ?? ['phase', 'plan', 'uat-gap', 'todo', 'backlog'],
    schemaVersion: version,
  };
}

/** `unassigned`, the agent, the repo's logins (minus Fossil's built-in roles), then the extras. */
export function resolveAssignees(users: string[], cfg: TicketsConfig, manifest: SchemaManifest): { assignees: string[]; rejected: string[] } {
  const builtin = new Set(manifest.builtin_users);
  const candidates = uniq([
    manifest.unassigned,
    cfg.agentAssignee,
    ...users.filter(u => !builtin.has(u)).sort(),
    ...cfg.extraAssignees,
  ]);
  return { assignees: candidates.filter(n => LOGIN_RE.test(n)), rejected: candidates.filter(n => !LOGIN_RE.test(n)) };
}

function categoriesFor(cfg: TicketsConfig): string[] {
  return cfg.externalCategories.filter(c => LOGIN_RE.test(c));
}

// ─── check ────────────────────────────────────────────────────────────────────

export interface CheckResult {
  ok: true;
  in_sync: boolean;
  schema: { current: number; installed: number | null; config_recorded: number | null };
  drift: DriftItem[];
  actions: string[];
  assignees: { expected: string[]; live: string[] | null };
  extra_reports: string[];
}

/** The `set assigned_choices {...}` / `set gsd_category_choices {...}` list of a common script. */
function th1ListVar(common: string, name: string): string[] | null {
  const m = new RegExp(`^\\s*set\\s+${name}\\s+\\{([^}]*)\\}\\s*$`, 'm').exec(common);
  return m ? parseTh1List(m[1]) : null;
}

function maskGeneratedLists(common: string): string {
  return common
    .replace(/^(\s*set\s+assigned_choices\s+)\{[^}]*\}/m, '$1{}')
    .replace(/^(\s*set\s+gsd_category_choices\s+)\{[^}]*\}/m, '$1{}');
}

function listDelta(expected: string[], live: string[]): string {
  const add = expected.filter(x => !live.includes(x));
  const drop = live.filter(x => !expected.includes(x));
  return [add.length ? `missing: ${add.join(', ')}` : '', drop.length ? `not expected: ${drop.join(', ')}` : ''].filter(Boolean).join('; ');
}

export interface CheckOptions {
  cwd: string;
  config: TicketsConfig;
  /** False when there is no GSD config file to record the version in. */
  configPresent?: boolean;
}

export function checkTickets(opts: CheckOptions, deps: TicketsDeps = {}): CheckResult | Failure {
  const root = rootOf(deps);
  const current = currentVersion(root);
  if (current === null) return failure('no_templates', `no ticket schema templates under ${root}`);
  const exported = exportTicketConfig(opts.cwd, deps);
  if (!exported.ok) return exported;
  const live = exported.value;
  const liveCommon = live.config.get('ticket-common')?.value;
  const installed = schemaVersionOf(liveCommon);
  const recorded = opts.config.schemaVersion;
  const drift: DriftItem[] = [];
  const result = (expected: string[], liveAssignees: string[] | null, extra: string[]): CheckResult => {
    if (opts.configPresent !== false && installed !== null && recorded !== installed) {
      drift.push({ kind: 'config_version', item: 'tickets.schema_version', detail: `GSD config records ${recorded ?? 'nothing'}, repository has ${installed}` });
    }
    const actions = installed === null ? ['apply'] : installed < current ? ['migrate'] : installed > current ? [] : drift.length ? ['apply'] : [];
    return {
      ok: true,
      in_sync: drift.length === 0,
      schema: { current, installed, config_recorded: recorded },
      drift,
      actions,
      assignees: { expected, live: liveAssignees },
      extra_reports: extra,
    };
  };

  if (installed === null) {
    drift.push({ kind: 'not_installed', item: 'ticket-common', detail: 'the GSD ticket schema is not installed (no gsd_ticket_schema line)' });
    return result([], null, []);
  }
  if (installed > current) {
    drift.push({ kind: 'newer_than_tooling', item: 'ticket-common', detail: `repository has schema ${installed}, this GSD knows up to ${current}` });
    return result([], null, []);
  }
  if (installed < current) {
    drift.push({ kind: 'outdated', item: 'ticket-common', detail: `repository has schema ${installed}, current is ${current}: run tickets migrate` });
  }

  const users = listUsers(opts.cwd, deps);
  if (!users.ok) return users;
  const compareVersion = listVersions(root).includes(installed) ? installed : current;
  const loaded = loadSchema(root, compareVersion);
  if (!loaded.ok) return failure('bad_templates', loaded.reason);
  const manifest = loaded.value.manifest;
  const { assignees } = resolveAssignees(users.value, opts.config, manifest);
  const categories = categoriesFor(opts.config);
  const rendered = renderSchema(root, compareVersion, { agent: opts.config.agentAssignee, assignees, categories });
  if (!rendered.ok) return failure('bad_templates', rendered.reason);

  for (const [name, expected] of Object.entries(rendered.value.config)) {
    const liveValue = live.config.get(name)?.value;
    if (liveValue === undefined) {
      drift.push({ kind: 'config', item: name, detail: 'missing (Fossil default in use)' });
      continue;
    }
    const a = name === 'ticket-common' ? maskGeneratedLists(liveValue) : liveValue;
    const b = name === 'ticket-common' ? maskGeneratedLists(expected) : expected;
    if (normalizeText(a) !== normalizeText(b)) drift.push({ kind: 'config', item: name, detail: 'differs from the template' });
  }

  const liveAssignees = liveCommon ? th1ListVar(liveCommon, 'assigned_choices') : null;
  if (liveAssignees === null || listDelta(assignees, liveAssignees) !== '') {
    drift.push({ kind: 'assignees', item: 'assigned_choices', detail: liveAssignees === null ? 'no assignee list' : listDelta(assignees, liveAssignees) });
  }
  const liveCategories = liveCommon ? th1ListVar(liveCommon, 'gsd_category_choices') : null;
  if (liveCategories === null || listDelta(categories, liveCategories) !== '') {
    drift.push({ kind: 'categories', item: 'gsd_category_choices', detail: liveCategories === null ? 'no category list' : listDelta(categories, liveCategories) });
  }

  const fields = ticketFields(opts.cwd, deps);
  if (!fields.ok) return fields;
  const missingColumns = manifest.columns.filter(c => !fields.value.includes(c));
  if (missingColumns.length) drift.push({ kind: 'missing_columns', item: 'ticket', detail: missingColumns.join(', ') });

  const expectedTitles = new Set(rendered.value.reports.map(r => r.title));
  for (const r of rendered.value.reports) {
    const liveReport = live.reports.get(r.title);
    if (!liveReport) drift.push({ kind: 'report_missing', item: r.title, detail: 'report not installed' });
    else if (normalizeText(liveReport.sqlcode) !== normalizeText(r.sql)) drift.push({ kind: 'report_modified', item: r.title, detail: 'report SQL differs from the template' });
  }
  const extra = [...live.reports.keys()].filter(t => !expectedTitles.has(t));

  const agent = opts.config.agentAssignee;
  if (!users.value.includes(agent)) {
    drift.push({ kind: 'agent_user_missing', item: agent, detail: `no Fossil user ${agent}` });
  } else {
    const caps = userCaps(opts.cwd, agent, deps);
    if (!caps.ok) return caps;
    const missing = [...manifest.agent_caps].filter(c => !caps.value.includes(c));
    if (missing.length) drift.push({ kind: 'agent_caps', item: agent, detail: `missing capabilities: ${missing.join('')}` });
  }
  return result(assignees, liveAssignees, extra);
}

// ─── apply ────────────────────────────────────────────────────────────────────

export interface ApplyOptions {
  cwd: string;
  config: TicketsConfig;
  /** Install over an older installed schema without migrating (loses the remaps). */
  force?: boolean;
}

export interface ApplyResult {
  ok: true;
  schema_version: number;
  previous_version: number | null;
  assignees: string[];
  rejected_assignees: string[];
  reports: string[];
  preserved_reports: string[];
  agent: { login: string; created: boolean; caps: string };
}

/** Create the agent user when missing and give it the schema's capabilities (kept: any it already has). */
function ensureAgentUser(cwd: string, login: string, caps: string, users: string[], deps: TicketsDeps): Result<{ created: boolean; caps: string }> | Failure {
  let created = false;
  if (!users.includes(login)) {
    const password = crypto.randomBytes(18).toString('hex');
    const r = run(['user', 'new', login, 'GSD agent', password], cwd, deps);
    if (r.exitCode !== 0) return spawnFailure(r, `fossil user new ${login}`);
    created = true;
  }
  const have = userCaps(cwd, login, deps);
  if (!have.ok) return have;
  const merged = uniq([...have.value, ...caps]).sort().join('');
  if (merged !== [...have.value].sort().join('')) {
    const r = run(['user', 'capabilities', login, merged], cwd, deps);
    if (r.exitCode !== 0) return spawnFailure(r, `fossil user capabilities ${login}`);
  }
  return { ok: true, created, caps: merged };
}

/** A report that is neither stock nor GSD's is the user's own: apply keeps it. */
function isUserReport(title: string): boolean {
  return title !== 'All Tickets' && !title.startsWith('GSD:');
}

/** Install one version's templates. Shared by apply and the migrate `apply_templates` step. */
function installSchema(cwd: string, version: number, cfg: TicketsConfig, live: ExportedConfig, deps: TicketsDeps): ApplyResult | Failure {
  const root = rootOf(deps);
  const loaded = loadSchema(root, version);
  if (!loaded.ok) return failure('bad_templates', loaded.reason);
  const manifest = loaded.value.manifest;
  const users = listUsers(cwd, deps);
  if (!users.ok) return users;
  const agent = ensureAgentUser(cwd, cfg.agentAssignee, manifest.agent_caps, users.value, deps);
  if (!agent.ok) return agent;
  const { assignees, rejected } = resolveAssignees(uniq([...users.value, cfg.agentAssignee]), cfg, manifest);
  const rendered = renderSchema(root, version, { agent: cfg.agentAssignee, assignees, categories: categoriesFor(cfg) });
  if (!rendered.ok) return failure('bad_templates', rendered.reason);

  const keep: Report[] = [...live.reports.entries()].filter(([t]) => isUserReport(t)).map(([title, r]) => ({ title, sql: r.sqlcode }));
  // An import only replaces a row whose mtime is newer, so stamp past every live row.
  const liveMtimes = [...live.config.values(), ...live.reports.values()].map(x => x.mtime).filter(Number.isFinite);
  const nowSec = Math.floor((deps.now ?? Date.now)() / 1000);
  const mtime = Math.max(nowSec, ...liveMtimes.map(m => Math.floor(m) + 1));
  const imported = withTempDir(dir => {
    const file = path.join(dir, 'gsd-tickets.cfg');
    fs.writeFileSync(file, buildConfigFile(rendered.value, keep, mtime));
    return run(['configuration', 'import', file], cwd, deps);
  });
  if (imported.exitCode !== 0) return spawnFailure(imported, 'fossil configuration import');

  const after = exportTicketConfig(cwd, deps);
  if (!after.ok) return after;
  const installedNow = schemaVersionOf(after.value.config.get('ticket-common')?.value);
  if (installedNow !== version) {
    return failure('import_not_applied', `after the import the repository reports schema ${installedNow ?? 'none'}, expected ${version}`);
  }
  return {
    ok: true,
    schema_version: version,
    previous_version: schemaVersionOf(live.config.get('ticket-common')?.value),
    assignees,
    rejected_assignees: rejected,
    reports: rendered.value.reports.map(r => r.title),
    preserved_reports: keep.map(r => r.title),
    agent: { login: cfg.agentAssignee, created: agent.created, caps: agent.caps },
  };
}

export function applyTickets(opts: ApplyOptions, deps: TicketsDeps = {}): ApplyResult | Failure {
  const current = currentVersion(rootOf(deps));
  if (current === null) return failure('no_templates', `no ticket schema templates under ${rootOf(deps)}`);
  const exported = exportTicketConfig(opts.cwd, deps);
  if (!exported.ok) return exported;
  const installed = schemaVersionOf(exported.value.config.get('ticket-common')?.value);
  if (installed !== null && installed > current) {
    return failure('newer_than_tooling', `repository has schema ${installed}, this GSD knows up to ${current}`);
  }
  if (installed !== null && installed < current && !opts.force) {
    return failure('outdated_use_migrate', `repository has schema ${installed}; run tickets migrate to reach ${current} (apply --force reinstalls without the data steps)`);
  }
  return installSchema(opts.cwd, current, opts.config, exported.value, deps);
}

// ─── migrate ──────────────────────────────────────────────────────────────────

interface MigrationStep {
  op: string;
  field?: string;
  map?: Record<string, string>;
  value?: string;
}

interface Migration {
  from: number;
  to: number;
  description?: string;
  steps: MigrationStep[];
}

export interface MigrateResult {
  ok: true;
  from: number;
  to: number;
  steps: Array<{ migration: string; op: string; field?: string; changed: number }>;
}

function loadMigration(root: string, from: number): VcsResult<Migration> {
  const file = path.join(root, 'migrations', `${from}-to-${from + 1}.json`);
  try {
    const m = JSON.parse(fs.readFileSync(file, 'utf8')) as Migration;
    if (m.from !== from || m.to !== from + 1 || !Array.isArray(m.steps)) {
      return { ok: false, reason: `${path.basename(file)}: from/to/steps do not match the file name`, indeterminate: false };
    }
    for (const s of m.steps) {
      if (!MIGRATION_OPS.has(s.op)) return { ok: false, reason: `${path.basename(file)}: unknown op ${s.op}`, indeterminate: false };
      if (s.op !== 'apply_templates' && (!s.field || !/^[a-z_][a-z0-9_]*$/.test(s.field) || s.field.startsWith('tkt_'))) {
        return { ok: false, reason: `${path.basename(file)}: ${s.op} needs a non-tkt_ field`, indeterminate: false };
      }
      if (s.op === 'remap' && (typeof s.map !== 'object' || s.map === null)) return { ok: false, reason: `${path.basename(file)}: remap needs a map`, indeterminate: false };
      if (s.op === 'backfill' && typeof s.value !== 'string') return { ok: false, reason: `${path.basename(file)}: backfill needs a string value`, indeterminate: false };
    }
    return { ok: true, value: m };
  } catch (err) {
    return { ok: false, reason: `missing or unreadable migration ${path.basename(file)}: ${(err as Error).message}`, indeterminate: false };
  }
}

export interface MigrateOptions {
  cwd: string;
  config: TicketsConfig;
  /** Login the data changes are made as (default: Fossil's default user). */
  user?: string;
}

export function migrateTickets(opts: MigrateOptions, deps: TicketsDeps = {}): MigrateResult | Failure {
  const root = rootOf(deps);
  const current = currentVersion(root);
  if (current === null) return failure('no_templates', `no ticket schema templates under ${root}`);
  const exported = exportTicketConfig(opts.cwd, deps);
  if (!exported.ok) return exported;
  const installed = schemaVersionOf(exported.value.config.get('ticket-common')?.value);
  if (installed === null) return failure('not_installed', 'the GSD ticket schema is not installed: run tickets apply');
  if (installed > current) return failure('newer_than_tooling', `repository has schema ${installed}, this GSD knows up to ${current}`);

  // Validate the whole chain before changing anything.
  const chain: Migration[] = [];
  for (let v = installed; v < current; v++) {
    const m = loadMigration(root, v);
    if (!m.ok) return failure('bad_migration', m.reason);
    chain.push(m.value);
  }
  const log: MigrateResult['steps'] = [];
  for (const m of chain) {
    const name = `${m.from}-to-${m.to}`;
    for (const step of m.steps) {
      if (step.op === 'apply_templates') {
        const live = exportTicketConfig(opts.cwd, deps);
        if (!live.ok) return live;
        const r = installSchema(opts.cwd, m.to, opts.config, live.value, deps);
        if (!r.ok) return { ...r, detail: `${name} apply_templates: ${r.detail}` };
        log.push({ migration: name, op: step.op, changed: 0 });
        continue;
      }
      const field = step.field as string;
      const filter = step.op === 'remap'
        ? `${field} IN (${Object.keys(step.map ?? {}).map(sqlQuote).join(', ')})`
        : `coalesce(${field},'')=''`;
      const found = queryTickets(opts.cwd, filter, deps);
      if (!found.ok) return found;
      let changed = 0;
      for (const t of found.value) {
        const value = step.op === 'remap' ? (step.map as Record<string, string>)[t[field]] : (step.value as string);
        if (value === undefined) continue;
        const r = setFields(opts.cwd, t.uuid, { [field]: value }, opts.user, deps);
        if (!r.ok) return { ...r, detail: `${name} ${step.op} ${t.uuid}: ${r.detail}` };
        changed++;
      }
      log.push({ migration: name, op: step.op, field, changed });
    }
  }
  return { ok: true, from: installed, to: current, steps: log };
}

// ─── Ticket reads and writes ──────────────────────────────────────────────────

/** Rows of `fossil ticket show 0 [filter] --quote` (every ticket column). */
export function queryTickets(cwd: string, filter: string | null, deps: TicketsDeps = {}): Result<{ value: Ticket[] }> | Failure {
  const args = ['ticket', 'show', '0'];
  if (filter) args.push(filter);
  args.push('--quote');
  const r = run(args, cwd, deps, 256 * 1024 * 1024);
  if (r.exitCode !== 0) return spawnFailure(r, 'fossil ticket show 0');
  const lines = r.stdout.split(/\r?\n/).filter(l => l.length > 0);
  if (lines.length === 0) return { ok: true, value: [] };
  const header = lines[0].split('\t');
  const rows = lines.slice(1).map(line => {
    const cells = line.split('\t');
    const t: Record<string, string> = {};
    header.forEach((h, i) => { t[h] = fossilUnquote(cells[i] ?? ''); });
    const ticket: Ticket = { ...t, uuid: t.tkt_uuid ?? '' };
    return ticket;
  });
  return { ok: true, value: rows };
}

function setFields(cwd: string, uuid: string, fields: Record<string, string>, user: string | undefined, deps: TicketsDeps): Result<{ uuid: string }> | Failure {
  const args = ['ticket', 'set', uuid];
  for (const [k, v] of Object.entries(fields)) args.push(k, fossilQuote(v));
  args.push('--quote');
  if (user) args.push('--user', user);
  const r = run(args, cwd, deps);
  if (r.exitCode !== 0) return spawnFailure(r, `fossil ticket set ${uuid}`);
  return { ok: true, uuid };
}

function defaultUser(cwd: string, deps: TicketsDeps): string {
  const r = run(['user', 'default'], cwd, deps);
  return r.exitCode === 0 ? r.stdout.trim() : '';
}

/** Fields the CLI fills, by option name. */
export interface TicketFieldOptions {
  title?: string;
  status?: string;
  assign?: string;
  kind?: string;
  scope?: string;
  category?: string;
  milestone?: string;
  phase?: string;
  plan?: string;
  parent?: string;
  wiki?: string;
  branch?: string;
  checkin?: string;
  type?: string;
  priority?: string;
  /** Extra `name=value` pairs for any other column. */
  fields?: string[];
}

interface SchemaContext {
  manifest: SchemaManifest;
  config: TicketsConfig;
  cwd: string;
}

/** Load the installed schema's manifest; refuse when the schema is not installed. */
function installedSchema(cwd: string, cfg: TicketsConfig, deps: TicketsDeps): Result<{ value: SchemaContext }> | Failure {
  const root = rootOf(deps);
  const exported = exportTicketConfig(cwd, deps);
  if (!exported.ok) return exported;
  const installed = schemaVersionOf(exported.value.config.get('ticket-common')?.value);
  if (installed === null) return failure('not_installed', 'the GSD ticket schema is not installed: run tickets apply');
  const version = listVersions(root).includes(installed) ? installed : currentVersion(root);
  if (version === null) return failure('no_templates', `no ticket schema templates under ${root}`);
  const loaded = loadSchema(root, version);
  if (!loaded.ok) return failure('bad_templates', loaded.reason);
  return { ok: true, value: { manifest: loaded.value.manifest, config: cfg, cwd } };
}

/** Validate the options against the schema and map them to ticket columns. */
function fieldsFromOptions(o: TicketFieldOptions, s: SchemaContext, deps: TicketsDeps): Result<{ value: Record<string, string> }> | Failure {
  const f: Record<string, string> = {};
  const pick = (opt: string | undefined, column: string, allowed?: string[], label = column): Failure | null => {
    if (opt === undefined || opt === null) return null;
    if (allowed && !allowed.includes(opt)) return failure(`invalid_${label}`, `${label} must be one of: ${allowed.join(', ')} (got ${opt})`);
    f[column] = opt;
    return null;
  };
  const errs = [
    pick(o.title, 'title'),
    pick(o.status, 'status', s.manifest.statuses),
    pick(o.kind, 'gsd_kind', s.manifest.kinds, 'kind'),
    pick(o.scope, 'gsd_scope', s.manifest.scopes, 'scope'),
    pick(o.category, 'gsd_category', s.config.externalCategories, 'category'),
    pick(o.milestone, 'gsd_milestone'),
    pick(o.phase, 'gsd_phase'),
    pick(o.plan, 'gsd_plan'),
    pick(o.wiki, 'gsd_wiki'),
    pick(o.branch, 'gsd_branch'),
    pick(o.checkin, 'gsd_checkin'),
    pick(o.type, 'type'),
    pick(o.priority, 'priority'),
  ].filter((e): e is Failure => e !== null);
  if (errs.length) return errs[0];
  if (o.parent !== undefined) {
    if (!UUID_RE.test(o.parent)) return failure('invalid_parent', `parent must be a ticket uuid (got ${o.parent})`);
    f.gsd_parent = o.parent;
  }
  if (o.assign !== undefined) {
    const users = listUsers(s.cwd, deps);
    if (!users.ok) return users;
    const { assignees } = resolveAssignees(users.value, s.config, s.manifest);
    if (!assignees.includes(o.assign)) return failure('unknown_assignee', `assignee must be one of: ${assignees.join(', ')} (got ${o.assign})`);
    f.assigned_to = o.assign;
  }
  for (const pair of o.fields ?? []) {
    const eq = pair.indexOf('=');
    const name = eq > 0 ? pair.slice(0, eq) : '';
    if (!/^[a-z_][a-z0-9_]*$/.test(name) || name.startsWith('tkt_')) return failure('invalid_field', `--field needs name=value with a non-tkt_ column name (got ${pair})`);
    f[name] = pair.slice(eq + 1);
  }
  return { ok: true, value: f };
}

export interface NewTicketOptions extends TicketFieldOptions {
  cwd: string;
  config: TicketsConfig;
  comment?: string;
  user?: string;
}

export function newTicket(opts: NewTicketOptions, deps: TicketsDeps = {}): Result<{ uuid: string; fields: Record<string, string> }> | Failure {
  if (!opts.title) return failure('usage', 'tickets new needs --title');
  if (!opts.kind) return failure('usage', 'tickets new needs --kind');
  const schema = installedSchema(opts.cwd, opts.config, deps);
  if (!schema.ok) return schema;
  const mapped = fieldsFromOptions(opts, schema.value, deps);
  if (!mapped.ok) return mapped;
  const f = mapped.value;
  f.status = f.status ?? 'Open';
  f.gsd_scope = f.gsd_scope ?? (opts.kind === 'external' ? 'external' : 'gsd');
  f.assigned_to = f.assigned_to ?? schema.value.manifest.unassigned;
  f.opened_by = opts.user || defaultUser(opts.cwd, deps);
  if (opts.comment) {
    f.comment = opts.comment;
    f.mimetype = 'text/x-markdown';
  }
  const args = ['ticket', 'add'];
  for (const [k, v] of Object.entries(f)) args.push(k, fossilQuote(v));
  args.push('--quote');
  if (opts.user) args.push('--user', opts.user);
  const r = run(args, opts.cwd, deps);
  if (r.exitCode !== 0) return spawnFailure(r, 'fossil ticket add');
  const m = /succeeded for ([0-9a-f]+)/i.exec(r.stdout);
  if (!m) return failure('fossil_failed', `fossil ticket add printed no ticket id: ${r.stdout.trim()}`);
  return { ok: true, uuid: m[1], fields: f };
}

export interface SetTicketOptions extends TicketFieldOptions {
  cwd: string;
  config: TicketsConfig;
  uuid: string;
  /** Appended as a remark (icomment), like the web edit page. */
  comment?: string;
  user?: string;
}

export function setTicket(opts: SetTicketOptions, deps: TicketsDeps = {}): Result<{ uuid: string; fields: Record<string, string> }> | Failure {
  if (!opts.uuid || !UUID_RE.test(opts.uuid)) return failure('usage', 'tickets set needs a ticket uuid');
  const schema = installedSchema(opts.cwd, opts.config, deps);
  if (!schema.ok) return schema;
  const mapped = fieldsFromOptions(opts, schema.value, deps);
  if (!mapped.ok) return mapped;
  const f = mapped.value;
  if (opts.comment) {
    const login = opts.user || defaultUser(opts.cwd, deps);
    Object.assign(f, { icomment: opts.comment, mimetype: 'text/x-markdown', login, username: login });
  }
  if (Object.keys(f).length === 0) return failure('usage', 'tickets set needs at least one field to change');
  const r = setFields(opts.cwd, opts.uuid, f, opts.user, deps);
  if (!r.ok) return r;
  return { ok: true, uuid: opts.uuid, fields: f };
}

export interface ListOptions {
  cwd: string;
  config: TicketsConfig;
  status?: string[];
  assign?: string;
  kind?: string;
  scope?: string;
  milestone?: string;
  phase?: string;
  plan?: string;
  parent?: string;
  /** Only the active statuses (not Verified, Closed or Deferred). */
  open?: boolean;
  limit?: number;
}

const LIST_COLUMNS = ['title', 'status', 'assigned_to', 'opened_by', 'gsd_scope', 'gsd_kind', 'gsd_category', 'gsd_milestone', 'gsd_phase', 'gsd_plan', 'gsd_parent', 'gsd_wiki', 'gsd_branch', 'gsd_checkin', 'type', 'priority'];

function summarize(t: Ticket): Record<string, string> {
  const out: Record<string, string> = { uuid: t.uuid };
  for (const c of LIST_COLUMNS) out[c] = t[c] ?? '';
  out.created = julianToIso(t.tkt_ctime ?? '');
  out.modified = julianToIso(t.tkt_mtime ?? '');
  return out;
}

export function listTickets(opts: ListOptions, deps: TicketsDeps = {}): Result<{ count: number; tickets: Array<Record<string, string>> }> | Failure {
  const schema = installedSchema(opts.cwd, opts.config, deps);
  if (!schema.ok) return schema;
  const clauses: string[] = [];
  const statuses = opts.status && opts.status.length ? opts.status : opts.open ? schema.value.manifest.active_statuses : [];
  if (statuses.length) clauses.push(`status IN (${statuses.map(sqlQuote).join(', ')})`);
  const eq: Array<[string | undefined, string]> = [
    [opts.assign, 'assigned_to'], [opts.kind, 'gsd_kind'], [opts.scope, 'gsd_scope'], [opts.milestone, 'gsd_milestone'],
    [opts.phase, 'gsd_phase'], [opts.plan, 'gsd_plan'], [opts.parent, 'gsd_parent'],
  ];
  for (const [value, column] of eq) if (value !== undefined) clauses.push(`${column}=${sqlQuote(value)}`);
  const found = queryTickets(opts.cwd, clauses.length ? clauses.join(' AND ') : null, deps);
  if (!found.ok) return found;
  const sorted = found.value.sort((a, b) => Number(a.tkt_ctime) - Number(b.tkt_ctime));
  const limited = opts.limit && opts.limit > 0 ? sorted.slice(0, opts.limit) : sorted;
  return { ok: true, count: limited.length, tickets: limited.map(summarize) };
}

/** The agent's work queue: tickets assigned to the agent in an active status, oldest first. */
export function queueTickets(opts: { cwd: string; config: TicketsConfig; limit?: number }, deps: TicketsDeps = {}): Result<{ agent: string; count: number; tickets: Array<Record<string, string>> }> | Failure {
  const r = listTickets({ cwd: opts.cwd, config: opts.config, assign: opts.config.agentAssignee, open: true, limit: opts.limit }, deps);
  if (!r.ok) return r;
  return { ok: true, agent: opts.config.agentAssignee, count: r.count, tickets: r.tickets };
}

// ─── CLI (gsd-tools tickets <sub>) ────────────────────────────────────────────

export const TICKETS_SUBCOMMANDS: readonly string[] = Object.freeze(['check', 'apply', 'migrate', 'new', 'set', 'list', 'queue']);

/** The slice of ProjectContext the CLI needs. */
export interface TicketsCliContext {
  projectRoot: string;
  planningRoot: string;
  worktreeRoot: string;
}

type Parsed = Record<string, unknown>;

function str(parsed: Parsed, name: string): string | undefined {
  const v = parsed[name];
  return typeof v === 'string' ? v : undefined;
}

function list(parsed: Parsed, name: string): string[] {
  const v = parsed[name];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  return typeof v === 'string' ? [v] : [];
}

function configFile(ctx: TicketsCliContext): string {
  return path.join(ctx.planningRoot, 'config.json');
}

/** Read `.planning/config.json` without failing: a missing or unreadable file reads as no config. */
export function readProjectConfig(ctx: TicketsCliContext): { raw: Record<string, unknown> | null; present: boolean } {
  try {
    const parsed = JSON.parse(fs.readFileSync(configFile(ctx), 'utf8')) as unknown;
    return { raw: parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null, present: true };
  } catch {
    return { raw: null, present: fs.existsSync(configFile(ctx)) };
  }
}

/** Writes `tickets.schema_version` (the router passes config.cjs's setConfigValue). */
export type RecordVersionFn = (version: number) => void;

/** Record the installed version when the project has a GSD config file. */
function recordVersion(ctx: TicketsCliContext, version: number, record: RecordVersionFn | undefined): boolean {
  if (!record || !fs.existsSync(configFile(ctx))) return false;
  record(version);
  return true;
}

function fieldOptions(parsed: Parsed): TicketFieldOptions {
  const o: TicketFieldOptions = {};
  const names: Array<keyof TicketFieldOptions> = ['title', 'status', 'assign', 'kind', 'scope', 'category', 'milestone', 'phase', 'plan', 'parent', 'wiki', 'branch', 'checkin', 'type', 'priority'];
  for (const n of names) {
    const v = str(parsed, n);
    if (v !== undefined) (o as Record<string, unknown>)[n] = v;
  }
  const fields = list(parsed, 'field');
  if (fields.length) o.fields = fields;
  return o;
}

/**
 * Run one `tickets` subcommand. `args` is the argv after `tickets <sub>`;
 * `parsed` the flags parsed against the verb's CLI_SURFACE spec. Never throws
 * for an expected failure: the result carries ok:false and a reason.
 */
export function runTicketsCommand(ctx: TicketsCliContext, sub: string, args: string[], parsed: Parsed, record?: RecordVersionFn, deps: TicketsDeps = {}): Record<string, unknown> {
  const cwd = ctx.worktreeRoot || ctx.projectRoot;
  const { raw, present } = readProjectConfig(ctx);
  const config = ticketsConfigFrom(raw);
  const user = parsed['as-agent'] === true ? config.agentAssignee : str(parsed, 'user');
  const limitText = str(parsed, 'limit');
  const limit = limitText !== undefined ? Number.parseInt(limitText, 10) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 0)) return failure('usage', '--limit needs a non-negative integer');
  switch (sub) {
    case 'check':
      return { ...checkTickets({ cwd, config, configPresent: present }, deps) };
    case 'apply': {
      const r = applyTickets({ cwd, config, force: parsed.force === true }, deps);
      return r.ok ? { ...r, config_recorded: recordVersion(ctx, r.schema_version, record) } : { ...r };
    }
    case 'migrate': {
      const r = migrateTickets({ cwd, config, user }, deps);
      return r.ok ? { ...r, config_recorded: recordVersion(ctx, r.to, record) } : { ...r };
    }
    case 'new':
      return { ...newTicket({ cwd, config, ...fieldOptions(parsed), comment: str(parsed, 'comment'), user }, deps) };
    case 'set':
      return { ...setTicket({ cwd, config, uuid: args[0] ?? '', ...fieldOptions(parsed), comment: str(parsed, 'comment'), user }, deps) };
    case 'list':
      return {
        ...listTickets({
          cwd, config, status: list(parsed, 'status'), assign: str(parsed, 'assign'), kind: str(parsed, 'kind'), scope: str(parsed, 'scope'),
          milestone: str(parsed, 'milestone'), phase: str(parsed, 'phase'), plan: str(parsed, 'plan'), parent: str(parsed, 'parent'),
          open: parsed.open === true, limit,
        }, deps),
      };
    case 'queue':
      return { ...queueTickets({ cwd, config, limit }, deps) };
    default:
      return failure('usage', `unknown tickets subcommand ${sub}; available: ${TICKETS_SUBCOMMANDS.join(', ')}`);
  }
}
