// Persistent snapshots of past financial years.
//
// Tally can only have one company open at a time in many setups, and firms often
// keep each financial year as a separate company. A snapshot copies a period of
// the open company (every voucher's ledger lines and item lines, the ledgers
// with their groups and balances, and the group tree) into a local SQLite file,
// `~/.account-ai-for-tally/snapshots.sqlite`. Claude can then query last year's
// books while a different company (e.g. the current year) is open in Tally —
// for example to see which ledger/party a similar transaction was booked to.
//
// The store is a sql.js database separate from the 15-minute report cache in
// database.mts. It is loaded from disk on first use and reloaded whenever the
// file changes (the control panel runs in a different process and may write
// it). Writes always start from a fresh copy of the file, so anything a
// `query-snapshots` call did to the in-memory copy is never saved.
import fs from 'node:fs';
import path from 'node:path';
import { getConfigDir } from './config.mjs';
import { runQuery } from './database.mjs';
import { SQL } from './sqljs.mjs';
import { handlePull } from './tally.mjs';

type ColumnType = 'TEXT' | 'REAL' | 'DATE';

interface TableSpec {
  name: string;
  columns: Array<[name: string, type: ColumnType]>;
  indexes: string[][];
}

// Column names match the `name`s of the pull report fields in pull/config.json,
// so a pulled row can be inserted by column name.
const VOUCHER_LINES: TableSpec = {
  name: 'voucher_lines',
  columns: [
    ['date', 'DATE'],
    ['voucher_type', 'TEXT'],
    ['voucher_number', 'TEXT'],
    ['reference', 'TEXT'],
    ['party_ledger', 'TEXT'],
    ['narration', 'TEXT'],
    ['master_id', 'TEXT'],
    ['ledger_name', 'TEXT'],
    ['amount', 'REAL'],
  ],
  indexes: [['snapshot_id'], ['ledger_name'], ['party_ledger']],
};

const INVENTORY_LINES: TableSpec = {
  name: 'inventory_lines',
  columns: [
    ['date', 'DATE'],
    ['voucher_type', 'TEXT'],
    ['voucher_number', 'TEXT'],
    ['party_ledger', 'TEXT'],
    ['narration', 'TEXT'],
    ['master_id', 'TEXT'],
    ['stock_item', 'TEXT'],
    ['quantity', 'REAL'],
    ['rate', 'REAL'],
    ['amount', 'REAL'],
    ['ledger_name', 'TEXT'],
  ],
  indexes: [['snapshot_id'], ['stock_item'], ['party_ledger']],
};

const LEDGERS: TableSpec = {
  name: 'ledgers',
  columns: [
    ['ledger_name', 'TEXT'],
    ['group_name', 'TEXT'],
    ['opening_balance', 'REAL'],
    ['net_debit', 'REAL'],
    ['net_credit', 'REAL'],
    ['closing_balance', 'REAL'],
  ],
  indexes: [['snapshot_id', 'ledger_name']],
};

const ACCOUNT_GROUPS: TableSpec = {
  name: 'account_groups',
  columns: [
    ['group_name', 'TEXT'],
    ['group_parent', 'TEXT'],
    ['bs_pl', 'TEXT'],
    ['dr_cr', 'TEXT'],
    ['affects_gross_profit', 'TEXT'],
  ],
  indexes: [['snapshot_id', 'group_name']],
};

const DATA_TABLES = [VOUCHER_LINES, INVENTORY_LINES, LEDGERS, ACCOUNT_GROUPS];

/** Schema summary for tool descriptions (kept next to the definitions). */
export const SNAPSHOT_SCHEMA_DESCRIPTION = [
  'snapshots(snapshot_id, company, from_date, to_date, label, created_at, voucher_line_count, inventory_line_count, ledger_count)',
  ...DATA_TABLES.map(
    (t) => `${t.name}(snapshot_id, ${t.columns.map(([c]) => c).join(', ')})`,
  ),
].join('; ');

export interface SnapshotInfo {
  snapshot_id: number;
  company: string;
  from_date: string;
  to_date: string;
  label: string | null;
  created_at: string;
  voucher_line_count: number;
  inventory_line_count: number;
  ledger_count: number;
}

export interface CreateSnapshotOptions {
  targetCompany?: string;
  fromDate: string; // YYYY-MM-DD
  toDate: string; // YYYY-MM-DD
  label?: string;
  /** Optional progress callback (e.g. "Pulling 2025-04-01 to 2025-04-30"). */
  onProgress?: (message: string) => void;
}

export function getSnapshotPath(): string {
  return path.join(getConfigDir(), 'snapshots.sqlite');
}

// --- store lifecycle --------------------------------------------------------

// biome-ignore lint/suspicious/noExplicitAny: sql.js Database instance is untyped here.
let db: any = null;
let loadedKey: string | null = null;

/** Identity of the file on disk: path + mtime + size (or "missing"). */
function fileKey(p: string): string {
  try {
    const st = fs.statSync(p, { bigint: true });
    return `${p}|${st.mtimeNs.toString()}|${st.size.toString()}`;
  } catch {
    return `${p}|missing`;
  }
}

// biome-ignore lint/suspicious/noExplicitAny: sql.js Database instance is untyped here.
function ensureSchema(target: any): void {
  target.run(`CREATE TABLE IF NOT EXISTS snapshots (
    snapshot_id INTEGER PRIMARY KEY AUTOINCREMENT,
    company TEXT NOT NULL,
    from_date TEXT NOT NULL,
    to_date TEXT NOT NULL,
    label TEXT,
    created_at TEXT NOT NULL,
    voucher_line_count INTEGER NOT NULL DEFAULT 0,
    inventory_line_count INTEGER NOT NULL DEFAULT 0,
    ledger_count INTEGER NOT NULL DEFAULT 0
  );`);
  for (const t of DATA_TABLES) {
    const cols = t.columns
      .map(([c, type]) => `"${c}" ${type === 'REAL' ? 'REAL' : 'TEXT'}`)
      .join(', ');
    target.run(
      `CREATE TABLE IF NOT EXISTS ${t.name} (snapshot_id INTEGER NOT NULL, ${cols});`,
    );
    for (const idx of t.indexes) {
      target.run(
        `CREATE INDEX IF NOT EXISTS idx_${t.name}_${idx.join('_')} ON ${t.name} (${idx.join(', ')});`,
      );
    }
  }
}

// biome-ignore lint/suspicious/noExplicitAny: sql.js Database instance is untyped here.
function openFromDisk(): any {
  const p = getSnapshotPath();
  // biome-ignore lint/suspicious/noExplicitAny: sql.js Database instance is untyped here.
  let fresh: any;
  try {
    fresh = fs.existsSync(p)
      ? new SQL.Database(fs.readFileSync(p))
      : new SQL.Database();
    ensureSchema(fresh);
  } catch (err) {
    if (fresh) fresh.close();
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Snapshot file ${p} could not be opened: ${msg}`);
  }
  return fresh;
}

/** The store for reads; reloaded if the file changed since it was loaded. */
// biome-ignore lint/suspicious/noExplicitAny: sql.js Database instance is untyped here.
function getDb(): any {
  const key = fileKey(getSnapshotPath());
  if (db && key === loadedKey) return db;
  const fresh = openFromDisk();
  if (db) db.close();
  db = fresh;
  loadedKey = key;
  return db;
}

/**
 * Apply a change to a fresh copy of the file and write it back atomically
 * (temp file + rename). The in-memory read copy is replaced by the result.
 */
// biome-ignore lint/suspicious/noExplicitAny: sql.js Database instance is untyped here.
function writeStore<T>(mutate: (target: any) => T): T {
  const fresh = openFromDisk();
  let result: T;
  try {
    fresh.run('BEGIN;');
    try {
      result = mutate(fresh);
      fresh.run('COMMIT;');
    } catch (err) {
      fresh.run('ROLLBACK;');
      throw err;
    }
    const p = getSnapshotPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, Buffer.from(fresh.export()));
    fs.renameSync(tmp, p);
  } catch (err) {
    fresh.close();
    throw err;
  }
  if (db) db.close();
  db = fresh;
  loadedKey = fileKey(getSnapshotPath());
  return result;
}

/** Test-only: forget the loaded store so the next call re-reads the file. */
export function __resetSnapshotStore(): void {
  if (db) db.close();
  db = null;
  loadedKey = null;
}

// --- helpers ----------------------------------------------------------------

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a real calendar date in YYYY-MM-DD form. */
export function isValidIsoDate(value: string): boolean {
  const m = ISO_DATE.exec(value);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d
  );
}

const pad = (n: number): string => String(n).padStart(2, '0');

/**
 * Split [fromDate, toDate] into calendar-month chunks so each Tally request
 * stays small. Inputs are YYYY-MM-DD and assumed valid with from <= to.
 */
export function monthRanges(
  fromDate: string,
  toDate: string,
): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let [y, m, d] = fromDate.split('-').map(Number);
  for (;;) {
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    const start = `${y}-${pad(m)}-${pad(d)}`;
    const end = `${y}-${pad(m)}-${pad(lastDay)}`;
    if (end >= toDate) {
      out.push([start, toDate]);
      return out;
    }
    out.push([start, end]);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    d = 1;
  }
}

// biome-ignore lint/suspicious/noExplicitAny: values come from loosely-typed report rows.
function toCell(value: any, type: ColumnType): string | number | null {
  if (value === undefined || value === null) return null;
  if (type === 'DATE') {
    // tally.mts parseDate yields a local-time Date; keep its local Y/M/D.
    if (value instanceof Date && !Number.isNaN(value.getTime())) {
      return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
    }
    return null;
  }
  if (type === 'REAL') {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isNaN(n) ? null : n;
  }
  return String(value);
}

function insertRows(
  // biome-ignore lint/suspicious/noExplicitAny: sql.js Database instance is untyped here.
  target: any,
  spec: TableSpec,
  snapshotId: number,
  // biome-ignore lint/suspicious/noExplicitAny: values come from loosely-typed report rows.
  rows: any[],
): void {
  const cols = spec.columns.map(([c]) => `"${c}"`).join(', ');
  const placeholders = spec.columns.map(() => '?').join(', ');
  const stmt = target.prepare(
    `INSERT INTO ${spec.name} (snapshot_id, ${cols}) VALUES (?, ${placeholders});`,
  );
  try {
    for (const row of rows) {
      stmt.run([
        snapshotId,
        ...spec.columns.map(([c, type]) => toCell(row[c], type)),
      ]);
    }
  } finally {
    stmt.free();
  }
}

/**
 * The voucher reports return one row per voucher with its lines nested under
 * `entries` (Tally's TDL can't emit parent voucher fields on a walked line
 * reliably). Turn that into one row per line carrying the voucher fields.
 */
export function flattenEntries(
  // biome-ignore lint/suspicious/noExplicitAny: report rows are loosely typed.
  vouchers: any[] | undefined,
  // biome-ignore lint/suspicious/noExplicitAny: report rows are loosely typed.
): any[] {
  // biome-ignore lint/suspicious/noExplicitAny: report rows are loosely typed.
  const out: any[] = [];
  for (const v of vouchers ?? []) {
    const { entries, ...voucher } = v;
    if (!Array.isArray(entries)) continue;
    for (const e of entries) out.push({ ...voucher, ...e });
  }
  return out;
}

async function pull(
  report: string,
  params: Array<[string, string]>,
  targetCompany: string | undefined,
  // biome-ignore lint/suspicious/noExplicitAny: report rows are loosely typed.
): Promise<any> {
  const input = new Map<string, string>(params);
  if (targetCompany) input.set('targetCompany', targetCompany);
  const resp = await handlePull(report, input);
  if (resp.error) throw new Error(`${report}: ${resp.error}`);
  return resp.data;
}

/**
 * Name of the company the snapshot is taken from. Asks Tally for the active
 * (or target) company; if that comes back empty, falls back to the list of
 * loaded companies: the requested one if it is loaded, else the only one.
 */
async function resolveCompany(
  targetCompany: string | undefined,
): Promise<string> {
  const name = await pull('company-name', [], targetCompany);
  if (typeof name === 'string' && name.trim() !== '') return name.trim();

  const loaded: string[] = (
    (await pull('list-master', [['collection', 'company']], undefined)) ?? []
  )
    // biome-ignore lint/suspicious/noExplicitAny: report rows are loosely typed.
    .map((r: any) => String(r.name ?? '').trim())
    .filter((n: string) => n !== '');
  if (targetCompany) {
    const match = loaded.find(
      (n) => n.toLowerCase() === targetCompany.toLowerCase(),
    );
    return match ?? '';
  }
  return loaded.length === 1 ? loaded[0] : '';
}

// --- public API -------------------------------------------------------------

let inProgress = false;

/**
 * Pull the period from Tally and store it as a snapshot. A previous snapshot of
 * the same company and period is replaced. Nothing is written unless every
 * pull succeeds.
 */
export async function createSnapshot(
  opts: CreateSnapshotOptions,
): Promise<SnapshotInfo> {
  const { fromDate, toDate } = opts;
  if (!isValidIsoDate(fromDate) || !isValidIsoDate(toDate)) {
    throw new Error(
      'fromDate and toDate must be valid dates in YYYY-MM-DD format',
    );
  }
  if (fromDate > toDate)
    throw new Error('fromDate must be on or before toDate');
  if (inProgress) throw new Error('Another snapshot is already being created');

  inProgress = true;
  try {
    const progress = opts.onProgress ?? (() => {});
    const targetCompany = opts.targetCompany?.trim() || undefined;

    // Confirms Tally is reachable and resolves the company name to store.
    const company = await resolveCompany(targetCompany);
    if (!company) {
      throw new Error(
        targetCompany
          ? `Company "${targetCompany}" is not loaded in Tally`
          : 'Could not tell which company is open in Tally (none, or several are loaded). Pass targetCompany.',
      );
    }

    // biome-ignore lint/suspicious/noExplicitAny: report rows are loosely typed.
    const voucherLines: any[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: report rows are loosely typed.
    const inventoryLines: any[] = [];
    for (const [from, to] of monthRanges(fromDate, toDate)) {
      progress(`Pulling vouchers ${from} to ${to}`);
      const period: Array<[string, string]> = [
        ['fromDate', from],
        ['toDate', to],
      ];
      voucherLines.push(
        ...flattenEntries(
          await pull('voucher-ledger-lines', period, targetCompany),
        ),
      );
      inventoryLines.push(
        ...flattenEntries(
          await pull('voucher-inventory-lines', period, targetCompany),
        ),
      );
    }

    progress('Pulling ledgers and groups');
    const ledgers =
      (await pull(
        'trial-balance',
        [
          ['fromDate', fromDate],
          ['toDate', toDate],
        ],
        targetCompany,
      )) ?? [];
    const groups = (await pull('chart-of-accounts', [], targetCompany)) ?? [];

    progress('Saving snapshot');
    const label = opts.label?.trim() || null;
    const createdAt = new Date().toISOString();
    const snapshotId = writeStore((target) => {
      // Replace an earlier snapshot of the same company + period.
      const old = target.exec(
        'SELECT snapshot_id FROM snapshots WHERE company = ? AND from_date = ? AND to_date = ?;',
        [company, fromDate, toDate],
      );
      for (const row of old[0]?.values ?? [])
        deleteSnapshotRows(target, Number(row[0]));

      target.run(
        `INSERT INTO snapshots (company, from_date, to_date, label, created_at, voucher_line_count, inventory_line_count, ledger_count)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?);`,
        [
          company,
          fromDate,
          toDate,
          label,
          createdAt,
          voucherLines.length,
          inventoryLines.length,
          ledgers.length,
        ],
      );
      const id = Number(
        target.exec('SELECT last_insert_rowid();')[0].values[0][0],
      );
      insertRows(target, VOUCHER_LINES, id, voucherLines);
      insertRows(target, INVENTORY_LINES, id, inventoryLines);
      insertRows(target, LEDGERS, id, ledgers);
      insertRows(target, ACCOUNT_GROUPS, id, groups);
      return id;
    });

    return {
      snapshot_id: snapshotId,
      company,
      from_date: fromDate,
      to_date: toDate,
      label,
      created_at: createdAt,
      voucher_line_count: voucherLines.length,
      inventory_line_count: inventoryLines.length,
      ledger_count: ledgers.length,
    };
  } finally {
    inProgress = false;
  }
}

// biome-ignore lint/suspicious/noExplicitAny: sql.js Database instance is untyped here.
function deleteSnapshotRows(target: any, snapshotId: number): void {
  for (const t of DATA_TABLES) {
    target.run(`DELETE FROM ${t.name} WHERE snapshot_id = ?;`, [snapshotId]);
  }
  target.run('DELETE FROM snapshots WHERE snapshot_id = ?;', [snapshotId]);
}

export function listSnapshots(): SnapshotInfo[] {
  const res = getDb().exec(
    'SELECT snapshot_id, company, from_date, to_date, label, created_at, voucher_line_count, inventory_line_count, ledger_count FROM snapshots ORDER BY company, from_date;',
  );
  if (!res[0]) return [];
  const { columns, values } = res[0];
  // biome-ignore lint/suspicious/noExplicitAny: row cells are dynamic.
  return values.map((row: any[]) => {
    // biome-ignore lint/suspicious/noExplicitAny: built field by field.
    const o: any = {};
    columns.forEach((c: string, i: number) => {
      o[c] = row[i];
    });
    return o as SnapshotInfo;
  });
}

/** Delete a snapshot. Returns false if no snapshot has that id. */
export function deleteSnapshot(snapshotId: number): boolean {
  return writeStore((target) => {
    const exists = target.exec(
      'SELECT 1 FROM snapshots WHERE snapshot_id = ?;',
      [snapshotId],
    );
    if (!exists[0]) return false;
    deleteSnapshotRows(target, snapshotId);
    return true;
  });
}

/** Run a read-only (SELECT / WITH) query against the snapshot store as TSV. */
export function querySnapshots(sql: string): Promise<string> {
  if (!/^\s*(select|with)\b/i.test(sql)) {
    return Promise.reject(
      new Error(
        'Only SELECT (or WITH … SELECT) queries are allowed on snapshots',
      ),
    );
  }
  return runQuery(getDb(), sql);
}
