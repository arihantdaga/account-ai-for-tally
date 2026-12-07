import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// Point the store at a throwaway directory before snapshot.mts reads it.
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tally-snap-'));
process.env.TALLY_MCP_CONFIG_DIR = tmpDir;

vi.mock('./tally.mjs', () => ({
  handlePull: vi.fn(),
  reportColumnMetadata: vi.fn(),
}));

const snap = await import('./snapshot.mjs');
const tally = await import('./tally.mjs');
const handlePull = vi.mocked(tally.handlePull);

const d = (y: number, m: number, day: number) => new Date(y, m - 1, day);

// Fake Tally: one voucher (rent) per month requested, a fixed ledger list.
function fakeTally(company = 'Acme FY25-26') {
  const calls: Array<{ report: string; params: Map<string, unknown> }> = [];
  handlePull.mockImplementation(async (report, params) => {
    calls.push({ report, params: new Map(params) });
    switch (report) {
      case 'company-name':
        return { data: company };
      case 'voucher-ledger-lines': {
        const [y, m] = String(params.get('fromDate')).split('-').map(Number);
        const id = `${y}${m}`;
        // shape of the real report: one row per voucher, lines nested
        return {
          data: [
            {
              date: d(y, m, 5),
              voucher_type: 'Payment',
              voucher_number: id,
              reference: undefined,
              party_ledger: 'Landlord',
              narration: 'Office rent\nfor month',
              master_id: id,
              entries: [
                { ledger_name: 'Rent', amount: -50000 },
                { ledger_name: 'HDFC Bank', amount: 50000 },
              ],
            },
            // a voucher with no ledger lines is skipped
            { date: d(y, m, 6), voucher_type: 'Payment', master_id: `x${id}` },
          ],
        };
      }
      case 'voucher-inventory-lines':
        return { data: [] };
      case 'trial-balance':
        return {
          data: [
            {
              ledger_name: 'Rent',
              group_name: 'Indirect Expenses',
              opening_balance: 0,
              net_debit: -600000,
              net_credit: 0,
              closing_balance: -600000,
            },
          ],
        };
      case 'chart-of-accounts':
        return {
          data: [
            {
              group_name: 'Indirect Expenses',
              group_parent: '',
              bs_pl: 'PL',
              dr_cr: 'D',
              affects_gross_profit: 'N',
            },
          ],
        };
      default:
        return { data: undefined, error: `unexpected report ${report}` };
    }
  });
  return calls;
}

beforeEach(() => {
  handlePull.mockReset();
  snap.__resetSnapshotStore();
  fs.rmSync(snap.getSnapshotPath(), { force: true });
});

afterAll(() => {
  snap.__resetSnapshotStore();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('monthRanges', () => {
  it('splits a financial year into calendar months', () => {
    const r = snap.monthRanges('2025-04-01', '2026-03-31');
    expect(r).toHaveLength(12);
    expect(r[0]).toEqual(['2025-04-01', '2025-04-30']);
    expect(r[10]).toEqual(['2026-02-01', '2026-02-28']);
    expect(r[11]).toEqual(['2026-03-01', '2026-03-31']);
  });

  it('handles partial months and a single day', () => {
    expect(snap.monthRanges('2025-04-15', '2025-05-10')).toEqual([
      ['2025-04-15', '2025-04-30'],
      ['2025-05-01', '2025-05-10'],
    ]);
    expect(snap.monthRanges('2025-04-15', '2025-04-15')).toEqual([
      ['2025-04-15', '2025-04-15'],
    ]);
  });
});

describe('flattenEntries', () => {
  it('produces one row per nested line with the voucher fields', () => {
    expect(
      snap.flattenEntries([
        {
          master_id: '1',
          entries: [{ ledger_name: 'A' }, { ledger_name: 'B' }],
        },
        { master_id: '2' },
      ]),
    ).toEqual([
      { master_id: '1', ledger_name: 'A' },
      { master_id: '1', ledger_name: 'B' },
    ]);
    expect(snap.flattenEntries(undefined)).toEqual([]);
  });
});

describe('isValidIsoDate', () => {
  it('accepts real dates and rejects others', () => {
    expect(snap.isValidIsoDate('2024-02-29')).toBe(true);
    expect(snap.isValidIsoDate('2025-02-29')).toBe(false);
    expect(snap.isValidIsoDate('01-04-2025')).toBe(false);
  });
});

describe('createSnapshot', () => {
  it('pulls month by month and stores lines, ledgers and groups', async () => {
    const calls = fakeTally();
    const info = await snap.createSnapshot({
      fromDate: '2025-04-01',
      toDate: '2026-03-31',
      label: 'FY 2025-26',
    });

    expect(info).toMatchObject({
      company: 'Acme FY25-26',
      voucher_line_count: 24,
      inventory_line_count: 0,
      ledger_count: 1,
      label: 'FY 2025-26',
    });
    expect(
      calls.filter((c) => c.report === 'voucher-ledger-lines'),
    ).toHaveLength(12);
    // no target company → none passed to Tally
    expect(calls.every((c) => !c.params.has('targetCompany'))).toBe(true);

    const out = await snap.querySnapshots(
      "SELECT ledger_name, COUNT(*) AS n, MIN(date) AS first FROM voucher_lines WHERE master_id IN (SELECT master_id FROM voucher_lines WHERE narration LIKE '%rent%') GROUP BY ledger_name ORDER BY ledger_name",
    );
    expect(out).toBe(
      'ledger_name\tn\tfirst\nHDFC Bank\t12\t2025-04-05\nRent\t12\t2025-04-05',
    );

    // newlines in narrations are flattened in TSV output
    const narr = await snap.querySnapshots(
      'SELECT narration FROM voucher_lines LIMIT 1',
    );
    expect(narr).toBe('narration\nOffice rent for month');

    expect(
      await snap.querySnapshots(
        'SELECT group_name, closing_balance FROM ledgers',
      ),
    ).toBe('group_name\tclosing_balance\nIndirect Expenses\t-600000');
  });

  it('passes targetCompany through to every pull', async () => {
    const calls = fakeTally('Acme FY24-25');
    await snap.createSnapshot({
      targetCompany: 'Acme FY24-25',
      fromDate: '2024-04-01',
      toDate: '2024-05-31',
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(
      calls.every((c) => c.params.get('targetCompany') === 'Acme FY24-25'),
    ).toBe(true);
  });

  it('persists to disk and is readable after a reload', async () => {
    fakeTally();
    await snap.createSnapshot({ fromDate: '2025-04-01', toDate: '2025-06-30' });
    expect(fs.existsSync(snap.getSnapshotPath())).toBe(true);

    snap.__resetSnapshotStore();
    const list = snap.listSnapshots();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      company: 'Acme FY25-26',
      from_date: '2025-04-01',
      to_date: '2025-06-30',
      voucher_line_count: 6,
    });
  });

  it('replaces an earlier snapshot of the same company and period', async () => {
    fakeTally();
    const first = await snap.createSnapshot({
      fromDate: '2025-04-01',
      toDate: '2025-04-30',
    });
    const second = await snap.createSnapshot({
      fromDate: '2025-04-01',
      toDate: '2025-04-30',
    });
    expect(second.snapshot_id).not.toBe(first.snapshot_id);
    expect(snap.listSnapshots().map((s) => s.snapshot_id)).toEqual([
      second.snapshot_id,
    ]);
    expect(
      await snap.querySnapshots('SELECT COUNT(*) AS n FROM voucher_lines'),
    ).toBe('n\n2');
  });

  it('keeps snapshots of different periods side by side', async () => {
    fakeTally();
    await snap.createSnapshot({ fromDate: '2025-04-01', toDate: '2025-04-30' });
    await snap.createSnapshot({ fromDate: '2025-05-01', toDate: '2025-05-31' });
    expect(snap.listSnapshots()).toHaveLength(2);
  });

  it('writes nothing when a pull fails', async () => {
    fakeTally();
    await snap.createSnapshot({ fromDate: '2025-04-01', toDate: '2025-04-30' });
    const before = fs.readFileSync(snap.getSnapshotPath());

    handlePull.mockImplementation(async (report) =>
      report === 'company-name'
        ? { data: 'Acme FY25-26' }
        : { data: undefined, error: 'Unable to connect to Tally' },
    );
    await expect(
      snap.createSnapshot({ fromDate: '2025-04-01', toDate: '2025-04-30' }),
    ).rejects.toThrow(/Unable to connect to Tally/);
    expect(fs.readFileSync(snap.getSnapshotPath()).equals(before)).toBe(true);
    expect(snap.listSnapshots()).toHaveLength(1);
  });

  it('fails clearly when the company cannot be determined', async () => {
    handlePull.mockImplementation(async (report) =>
      report === 'list-master'
        ? { data: [{ name: 'A' }, { name: 'B' }] }
        : { data: '' },
    );
    await expect(
      snap.createSnapshot({ fromDate: '2025-04-01', toDate: '2025-04-30' }),
    ).rejects.toThrow(/Could not tell which company/);
  });

  it('falls back to the only loaded company when the name lookup is empty', async () => {
    fakeTally();
    const base = handlePull.getMockImplementation();
    handlePull.mockImplementation(async (report, params) => {
      if (report === 'company-name') return { data: '' };
      if (report === 'list-master') return { data: [{ name: 'Solo Co' }] };
      // biome-ignore lint/style/noNonNullAssertion: set by fakeTally above.
      return base!(report, params);
    });
    const info = await snap.createSnapshot({
      fromDate: '2025-04-01',
      toDate: '2025-04-30',
    });
    expect(info.company).toBe('Solo Co');
  });

  it('rejects a target company that is not loaded', async () => {
    handlePull.mockImplementation(async (report) =>
      report === 'list-master' ? { data: [{ name: 'Other' }] } : { data: '' },
    );
    await expect(
      snap.createSnapshot({
        targetCompany: 'Missing Co',
        fromDate: '2025-04-01',
        toDate: '2025-04-30',
      }),
    ).rejects.toThrow('Company "Missing Co" is not loaded in Tally');
  });

  it('validates dates', async () => {
    await expect(
      snap.createSnapshot({ fromDate: '2025-04-31', toDate: '2025-05-01' }),
    ).rejects.toThrow(/YYYY-MM-DD/);
    await expect(
      snap.createSnapshot({ fromDate: '2025-05-01', toDate: '2025-04-01' }),
    ).rejects.toThrow(/on or before/);
    expect(handlePull).not.toHaveBeenCalled();
  });
});

describe('querySnapshots / deleteSnapshot', () => {
  it('rejects non-SELECT statements and never persists in-memory changes', async () => {
    fakeTally();
    const info = await snap.createSnapshot({
      fromDate: '2025-04-01',
      toDate: '2025-04-30',
    });
    await expect(
      snap.querySnapshots('DELETE FROM voucher_lines'),
    ).rejects.toThrow(/Only SELECT/);
    expect(
      await snap.querySnapshots('SELECT COUNT(*) AS n FROM voucher_lines'),
    ).toBe('n\n2');
    expect(snap.deleteSnapshot(info.snapshot_id)).toBe(true);
    expect(snap.deleteSnapshot(info.snapshot_id)).toBe(false);
    expect(
      await snap.querySnapshots('SELECT COUNT(*) AS n FROM voucher_lines'),
    ).toBe('n\n0');
  });

  it('picks up a file written by another process', async () => {
    fakeTally();
    await snap.createSnapshot({ fromDate: '2025-04-01', toDate: '2025-04-30' });
    const copy = fs.readFileSync(snap.getSnapshotPath());
    snap.deleteSnapshot(snap.listSnapshots()[0].snapshot_id);
    expect(snap.listSnapshots()).toHaveLength(0);

    // simulate the control panel writing the file (mtime/size change)
    fs.writeFileSync(snap.getSnapshotPath(), copy);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(snap.getSnapshotPath(), future, future);
    expect(snap.listSnapshots()).toHaveLength(1);
  });
});
