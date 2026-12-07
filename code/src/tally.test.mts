import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Capture the XML sent to Tally and reply with a canned response, by faking
// node:http's request(). `reply` is either a response body or an error code.
const state: { sent: string[]; reply: string | { code: string } } = {
  sent: [],
  reply: '',
};

vi.mock('node:http', () => {
  const request = (_opts: unknown, onResponse: (res: EventEmitter) => void) => {
    const req = new EventEmitter() as EventEmitter & {
      write: (s: string) => void;
      end: () => void;
    };
    let body = '';
    req.write = (s: string) => {
      body += s;
    };
    req.end = () => {
      state.sent.push(body);
      setImmediate(() => {
        if (typeof state.reply !== 'string') {
          const err = Object.assign(new Error(`connect ${state.reply.code}`), {
            code: state.reply.code,
          });
          req.emit('error', err);
          return;
        }
        const res = new EventEmitter() as EventEmitter & {
          setEncoding: () => EventEmitter;
        };
        res.setEncoding = () => res;
        onResponse(res);
        res.emit('data', state.reply);
        res.emit('end');
      });
    };
    return req;
  };
  return { default: { request }, request };
});

const { handlePull } = await import('./tally.mjs');

beforeEach(() => {
  state.sent = [];
  state.reply = '<DATA><ROW><F01>Cash</F01></ROW></DATA>';
});

describe('handlePull targetCompany', () => {
  it('sends SVCURRENTCOMPANY when a target company is given', async () => {
    const resp = await handlePull(
      'list-master',
      new Map([
        ['collection', 'ledger'],
        ['targetCompany', 'Acme & Co FY25-26'],
      ]),
    );
    expect(resp.error).toBeUndefined();
    expect(resp.data).toEqual([{ name: 'Cash' }]);
    expect(state.sent[0]).toContain(
      '<SVCURRENTCOMPANY>Acme &amp; Co FY25-26</SVCURRENTCOMPANY>',
    );
  });

  it('omits SVCURRENTCOMPANY when no target company is given', async () => {
    await handlePull('list-master', new Map([['collection', 'ledger']]));
    expect(state.sent[0]).not.toContain('SVCURRENTCOMPANY');
  });
});

describe('handlePull errors and empty results', () => {
  it('returns an empty array for a report with no rows', async () => {
    state.reply = '<DATA></DATA>';
    const resp = await handlePull(
      'list-master',
      new Map([['collection', 'ledger']]),
    );
    expect(resp.error).toBeUndefined();
    expect(resp.data).toEqual([]);
  });

  it('reports an error when Tally is unreachable', async () => {
    state.reply = { code: 'ECONNREFUSED' };
    const resp = await handlePull(
      'list-master',
      new Map([['collection', 'ledger']]),
    );
    expect(resp.error).toMatch(/Unable to connect to Tally/);
  });

  it('parses voucher ledger lines', async () => {
    state.reply =
      '<DATA><ROW><F01>5-Apr-25</F01><F02>Payment</F02><F03>12</F03><F04></F04><F05>Landlord</F05><F06>Office rent</F06><F07>991</F07>' +
      '<LEDGER.LIST><L01>Rent</L01><L02>(-)50000</L02></LEDGER.LIST><LEDGER.LIST><L01>HDFC Bank</L01><L02>50000</L02></LEDGER.LIST></ROW></DATA>';
    const resp = await handlePull(
      'voucher-ledger-lines',
      new Map([
        ['fromDate', '2025-04-01'],
        ['toDate', '2025-04-30'],
      ]),
    );
    expect(resp.error).toBeUndefined();
    expect(resp.data[0]).toMatchObject({
      voucher_type: 'Payment',
      party_ledger: 'Landlord',
      master_id: '991',
      entries: [
        { ledger_name: 'Rent', amount: -50000 },
        { ledger_name: 'HDFC Bank', amount: 50000 },
      ],
    });
    expect(resp.data[0].date).toEqual(new Date(2025, 3, 5));
    expect(state.sent[0]).toContain('<SVFROMDATE>1-Apr-2025</SVFROMDATE>');
  });

  it('reads the company name as a scalar', async () => {
    state.reply = '<DATA><ROW><VALUE>Acme FY25-26</VALUE></ROW></DATA>';
    const resp = await handlePull('company-name', new Map());
    expect(resp.data).toBe('Acme FY25-26');
  });
});
