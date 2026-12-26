/// <reference types="bun" />
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import type { DividendYieldBasis } from './update-data';
import {
  CLOSED_FUNDS, CONTROL_NAMES, closedFund, createRequestGate, createRequestQueue, fetchWithRetry, issuerFrequency, issuerPricesUrl, parseIssuerCatalog,
  parseIssuerDistributions, parseIssuerFacts, parseIssuerFlight, parseIssuerHoldings, parseIssuerPrices, parseIssuerReturns,
  readConfig, resolveControls, installSystemCa, isCertError, retainUnavailable, samePublishedContent, sourceDate, sourceNumber, unzipIssuerWorkbook,
  withRequestLane, workbookRows, writePages, removeStalePages,
  runUpdater, setApiRoot, writeFileAtomic, writeIfChanged, isoStamp, readCursorScopes, writeCursorScope,
  loadFundTickerTable, resetSecState, RUN_SOFT_DEADLINE_MS, HOLDINGS_GUARD_RELAX, holdingsWeightCount, issuerHoldingTicker, tooNewForHistory,
  nportHoldingsSheet, nportIsFresh, nportTickers, parseNportFiling, parseSecCompanyNames, parseSecFundTickers,
  formatIssuerDate, holdingsGuard, normalizeNumberText, numberOrNull, formatEdgarDate, toIsoDate, isoToEpoch, parseRange, parseAumRange, HISTORY_HEADERS, YAHOO_HISTORY_HEADERS, navTotalReturnDays, normalizeHoldingName, pickEftsCik, parseChart, annualizedToTotal, totalToAnnualized, indicatedYield, inferDistributionFrequency, priceReturns, lastCompletedQuarterEnd, deriveCatalogMetrics, returnsBasisLabel, performanceAsOf, dividendYieldBasisFromKind, normalizeYieldBasis, DIVIDEND_YIELD_BASES,
  cliFlags, CLI_FLAGS_HELP,
} from './update-data';

// ---------------------------------------------------------------------------
// Clean, portable environment: no exported control variable leaks in, the time zone is pinned,
// fetch / process.exitCode / env are restored after every test.
// ---------------------------------------------------------------------------

const realFetch = globalThis.fetch;
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  savedEnv = { ...process.env };
  for (const key of Object.keys(process.env)) {
    if ((CONTROL_NAMES as readonly string[]).includes(key) || key.startsWith('CAPITAL_GROUP_') || key === 'HISTORICAL_PAGE_SIZE' || key === 'GITHUB_STEP_SUMMARY' || key === 'MOCK_FAIL') delete process.env[key];
  }
  process.env.TZ = 'UTC';
});
afterEach(() => {
  globalThis.fetch = realFetch;
  process.exitCode = 0;
  for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
  Object.assign(process.env, savedEnv);
});

const read = (path: string) => readFileSync(new URL(`../${path}`, pathToFileURL(__filename).href), 'utf8');

// ---------------------------------------------------------------------------
// Inline samples (small, representative shapes of the issuer payloads)
// ---------------------------------------------------------------------------

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of Array.from(bytes)) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
/** Minimal ZIP writer (stored or deflated entries) so workbooks can be built inline. */
function zip(files: Record<string, string>, deflate = false): Buffer {
  const parts: Buffer[] = [], directory: Buffer[] = []; let offset = 0;
  for (const [name, xml] of Object.entries(files)) {
    const path = Buffer.from(name), raw = Buffer.from(xml), data = deflate ? deflateRawSync(raw) : raw, crc = crc32(raw), method = deflate ? 8 : 0;
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(raw.length, 22); local.writeUInt16LE(path.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(raw.length, 24); central.writeUInt16LE(path.length, 28); central.writeUInt32LE(offset, 42);
    parts.push(local, path, data); directory.push(central, path); offset += local.length + path.length + data.length;
  }
  const end = Buffer.alloc(22), dir = Buffer.concat(directory), count = Object.keys(files).length; end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(count, 8); end.writeUInt16LE(count, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}
const cell = (ref: string, text: string) => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`;
const HOLDINGS_HEADER = ['Security Name', 'Ticker', 'ISIN', 'CUSIP', 'Asset Type', 'Market Value', 'Shares or Principal Amount', 'Percent of Net Assets'];
function holdingsWorkbook(ticker: string, rows: string[][]): Buffer {
  const line = (r: number, values: string[]) => `<row r="${r}">${values.map((v, i) => cell(`${String.fromCharCode(65 + i)}${r}`, v)).join('')}</row>`;
  const sheet = `<worksheet><sheetData>${line(1, [`${ticker} - Capital Group Core Equity ETF Holdings As Of 9/24/2026`])}${line(2, HOLDINGS_HEADER)}${rows.map((row, i) => line(3 + i, row)).join('')}</sheetData></worksheet>`;
  return zip({ 'xl/worksheets/sheet1.xml': sheet }, true);
}
const HOLDINGS_ROWS = [
  ['Microsoft Corp', 'MSFT', 'US5949181045', '594918104', 'Equity', '1000', '10', '0.05'],
  ['Amazon.com Inc', 'AMZN', 'US0231351067', '023135106', 'Equity', '2000', '20', '0.8762'],
  ['Cash', '--', '--', '--', 'Cash', '10', '10', '0.01'],
];
const factsSample = (ticker = 'CGUS') => ({
  details: {
    abbreviatedName: ticker, name: 'Capital Group Core Equity ETF', assetClass: 'Equity', subAssetClass: 'U.S.', cikNumber: '1870102',
    inceptionDate: '2/22/22', cusip: '14020V108', benchmarkName: 'S&P 500 Index',
    expenseRatio: { grossExpenseRatio: '0.33', netExpenseRatio: '0.33' },
    yield: { asOfDate: '8/31/26', grossSecYield: '0.77', netSecYield: '0.77', navDistributionRate: '0.82' },
    fundFacts: { primaryExchange: 'NYSE Arca, Inc.', regularDividendsPaid: 'Mar., Jun., Sep., Dec.' },
    monthlyReturns: { asOfDate: '8/31/26', navMonth1: '0.83', navYtdMonthly: '12.54', navYear1: '17.81', navYear3: '21.02', navYear5: null, navYear10: null, navLifetime: '10.1', marketPriceYear1: '17.77' },
    quarterlyReturns: { asOfDate: '8/31/26', navYear1: '17.81' },
  },
  dailyDetails: {
    fundFacts: { assetsInMillionDate: '9/24/26', assetsInMillions: '11925.5' },
    priceDistribution: { navPrice: '44.89', marketPrice: '44.91', premiumDiscount: '0.06', asOfDate: '9/25/26' },
  },
});
const pricesSample = (ticker = 'CGUS') => ({
  inceptionDate: '02/22/2022', quotron: ticker,
  premiumDiscountDetails: [
    { asOfDate: '02/22/2022', period: 'daily', values: { nav: '24.63', marketPrice: '24.63', premiumDiscount: null } },
    { asOfDate: '02/23/2022', period: 'daily', values: { nav: '24.25', marketPrice: '24.26', premiumDiscount: '0.04' } },
    { asOfDate: '02/24/2022', period: 'daily', values: { nav: null, marketPrice: null, premiumDiscount: null } },
  ],
});
const distributionsSample = {
  asOfDate: '09/25/2026',
  distributions: [
    { exDate: '06/29/2022', recordDate: '06/30/2022', payDate: '07/01/2022', reinvestNav: null, totalDistributions: '0.0475' },
    { exDate: '03/30/2022', recordDate: '03/31/2022', payDate: '04/01/2022', reinvestNav: null, totalDistributions: '0.0287' },
  ],
};
const flightHtml = (data: unknown, split = 40) => {
  const stream = `6:[["$","$L",null,{"data":${JSON.stringify(data)}}]]`;
  return [stream.slice(0, split), stream.slice(split)].map((text) => `<script>self.__next_f.push(${JSON.stringify([1, text])})</script>`).join('');
};

function chartFixture(options: { closes?: (number | null)[]; adj?: (number | null)[]; dividends?: Record<string, { date: number; amount: number }> } = {}) {
  const start = Date.UTC(2020, 0, 2) / 1000;
  const closes = options.closes ?? [100, 105, 110, 111, 120];
  const adj = options.adj ?? closes;
  const timestamps = closes.map((_, index) => start + index * 86_400);
  return {
    chart: {
      result: [
        {
          meta: {
            fullExchangeName: 'NasdaqGS',
            longName: 'Capital Group Core Equity ETF',
            navPrice: 706.3,
            regularMarketPrice: 706.32,
            regularMarketTime: Date.UTC(2026, 7, 21, 20, 0) / 1000,
            firstTradeDate: start,
          },
          timestamp: timestamps,
          indicators: { quote: [{ close: closes, volume: timestamps.map(() => 1000) }], adjclose: [{ adjclose: adj }] },
          events: { dividends: options.dividends ?? {} },
        },
      ],
    },
  };
}

const pctChangeOf = (start: number, end: number): number => ((end - start) / start) * 100;
type Knobs = {
  catalog?: string[];
  dead?: Record<string, string[]>; // ticker (or ALL) -> sources: facts, holdings, history, yahoo
  facts?: Record<string, { net?: string; gross?: string; secYield?: string | null; inception?: string; returns?: Record<string, string | null>; nav?: string; priceDate?: string; assets?: string }>;
  // fact dates on the fund page: an ISR prerender can be weeks older than the published facts
  factDates?: Record<string, { assets?: string; yield?: string; quarter?: string }>;
  noDistributions?: boolean;
  historyDays?: number;
  yahooDays?: number;
  yahooLaterDays?: number; // the Yahoo chart ends this many days after the published series
  holdingsDate?: string;
  nport?: { repPdDate: string; noWeights?: boolean } | null;
  secDelayMs?: number;
};
const mockDays = (count: number, later = 0): string[] => Array.from({ length: count }, (_, index) => new Date(Date.parse('2026-09-25T00:00:00Z') + later * 86_400_000 - (count - 1 - index) * 86_400_000).toISOString().slice(0, 10));
const usDate = (iso: string): string => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
const mockCounts = new Map<string, number>();
const mockUrls: string[] = [];

function installIssuerMock(knobs: Knobs = {}): () => void {
  const original = globalThis.fetch;
  mockCounts.clear(); mockUrls.length = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input); mockUrls.push(url);
    const count = (key: string) => mockCounts.set(key, (mockCounts.get(key) ?? 0) + 1);
    const ticker = (/\/details\/([a-z0-9]+)/i.exec(url)?.[1] ?? /\/etfs\/([A-Z0-9]+)\//.exec(url)?.[1] ?? /chart\/([A-Z0-9]+)/.exec(url)?.[1] ?? '').toUpperCase();
    const dead = new Set(knobs.dead?.[ticker] ?? knobs.dead?.ALL ?? []);
    const gone = () => new Response('missing', { status: 404 });
    if (url.endsWith('exchange-traded-funds.html')) {
      return new Response((knobs.catalog ?? ['CGUS']).map((item) => `<a href="/advisor/investments/exchange-traded-funds/details/${item.toLowerCase()}">${item}</a>`).join(''));
    }
    if (url.includes('/details/')) {
      count('facts');
      if (dead.has('facts')) return gone();
      const own = knobs.facts?.[ticker] ?? {};
      const facts = factsSample(ticker) as any;
      facts.details.expenseRatio = { grossExpenseRatio: own.gross ?? '0.45', netExpenseRatio: own.net ?? '0.33' };
      if (own.inception) facts.details.inceptionDate = own.inception;
      if (own.secYield !== undefined) facts.details.yield.netSecYield = own.secYield;
      if (own.returns) facts.details.monthlyReturns = own.returns;
      if (own.nav) facts.dailyDetails.priceDistribution.navPrice = own.nav;
      if (own.priceDate) facts.dailyDetails.priceDistribution.asOfDate = own.priceDate;
      if (own.assets) facts.dailyDetails.fundFacts.assetsInMillions = own.assets;
      const dates = knobs.factDates?.[ticker];
      if (dates?.assets) facts.dailyDetails.fundFacts.assetsInMillionDate = dates.assets;
      if (dates?.yield) facts.details.yield.asOfDate = dates.yield;
      if (dates?.quarter) facts.details.quarterlyReturns.asOfDate = dates.quarter;
      return new Response(flightHtml(facts));
    }
    if (url.includes('/download/daily-holdings')) {
      if (dead.has('holdings')) return gone();
      return new Response(new Uint8Array(holdingsWorkbookDated(ticker, knobs.holdingsDate ?? '9/24/2026')));
    }
    if (url.includes('/historical-distributions')) {
      if (dead.has('history')) return gone();
      return Response.json(knobs.noDistributions ? { asOfDate: '09/25/2026', distributions: [] } : distributionsSample);
    }
    if (url.includes('/premium-discount-details')) {
      if (dead.has('history')) return gone();
      const dayList = mockDays(knobs.historyDays ?? 400);
      return Response.json({ inceptionDate: '02/22/2022', quotron: ticker, premiumDiscountDetails: dayList.map((day, index) => ({ asOfDate: usDate(day), period: 'daily', values: { nav: String(24 + index * 0.05), marketPrice: String(24 + index * 0.05), premiumDiscount: '0.05' } })) });
    }
    if (url.includes('query1.finance.yahoo.com/v8/finance/chart')) {
      if (dead.has('yahoo')) return gone();
      // the chart request of the swing, dividends and benchmark blocks (period1=0, includePrePost=false) always answers the full 300-day series: yahooDays and yahooLaterDays shape the history request only
      const blockChart = url.includes('includePrePost=false');
      const dayList = blockChart ? mockDays(300) : mockDays(knobs.yahooDays ?? 300, knobs.yahooLaterDays);
      const price = (day: string) => Math.round((40 + (Date.parse(`${day}T00:00:00Z`) - Date.parse('2024-01-01T00:00:00Z')) / 86_400_000 * 0.01) * 100) / 100;
      const stamps = dayList.map((day) => Math.floor(Date.parse(`${day}T00:00:00Z`) / 1000));
      const paid = Date.parse('2026-09-21T00:00:00Z') / 1000; // one of the last days of the default answer, the same in every window
      return Response.json({ chart: { result: [{ timestamp: stamps, indicators: { quote: [{ close: dayList.map(price), volume: dayList.map(() => 1) }], adjclose: [{ adjclose: dayList.map(price) }] }, events: { dividends: { [String(paid)]: { amount: 0.25, date: paid } } }, meta: { regularMarketPrice: 44, exchangeName: 'NYSE', firstTradeDate: stamps[0], dataGranularity: '1d' } }], error: null } });
    }
    if (url.includes('company_tickers_mf.json')) {
      count('company_tickers_mf');
      await Bun.sleep(knobs.secDelayMs ?? 0);
      return Response.json({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [[1870102, 'S000068402', 'C000218810', ticker || 'CGUS']] });
    }
    if (url.includes('company_tickers.json')) return Response.json({ 0: { ticker: 'AAPL', title: 'Apple Inc.' }, 1: { ticker: 'MSFT', title: 'MICROSOFT CORP' } });
    if (url.includes('data.sec.gov/submissions/')) return gone();
    if (url.includes('browse-edgar')) {
      return knobs.nport ? new Response(`<feed><entry><accession-number>0001870102-26-000001</accession-number><filing-date>${knobs.nport.repPdDate}</filing-date><filing-href>https://www.sec.gov/Archives/edgar/data/1870102/000187010226000001/0001870102-26-000001-index.htm</filing-href><filing-type>NPORT-P</filing-type></entry></feed>`) : gone();
    }
    if (url.endsWith('primary_doc.xml') && knobs.nport) {
      return new Response(`<nportRegDoc><genInfo><regName>Capital Group Exchange-Traded Fund Trust</regName><regCik>0001870102</regCik><seriesName>Capital Group Core Equity ETF</seriesName><seriesId>S000068402</seriesId><repPdDate>${knobs.nport.repPdDate}</repPdDate></genInfo>${[['Apple Inc', '037833100', '10', '1000', '45'], ['Microsoft Corp', '594918104', '5', '700', '30'], ['Amazon.com Inc', '023135106', '4', '', '20']].map(([name, cusip, balance, value, weight]) => `<invstOrSec><name>${name}</name><cusip>${cusip}</cusip><balance>${balance}</balance>${value ? `<valUSD>${value}</valUSD>` : ''}${knobs.nport?.noWeights ? '' : `<pctVal>${weight}</pctVal>`}<curCd>USD</curCd><assetCat>EC</assetCat></invstOrSec>`).join('')}</nportRegDoc>`);
    }
    throw new Error(`unexpected request: ${url}`);
  }) as typeof fetch;
  return () => { globalThis.fetch = original; };
}
// holdingsWorkbook() hard-codes the 9/24/2026 title date; this variant sets it
function holdingsWorkbookDated(ticker: string, date: string): Buffer {
  const line = (r: number, values: string[]) => `<row r="${r}">${values.map((v, i) => cell(`${String.fromCharCode(65 + i)}${r}`, v)).join('')}</row>`;
  const sheet = `<worksheet><sheetData>${line(1, [`${ticker} - Capital Group Core Equity ETF Holdings As Of ${date}`])}${line(2, HOLDINGS_HEADER)}${HOLDINGS_ROWS.map((row, i) => line(3 + i, row)).join('')}</sheetData></worksheet>`;
  return zip({ 'xl/worksheets/sheet1.xml': sheet }, true);
}

const defaultApiRoot = new URL('../api/capital-group/', pathToFileURL(__filename).href);
async function withFeed(knobs: Knobs, work: (feed: { root: URL; dir: string; run: (env?: Record<string, string>, next?: Knobs, extra?: Partial<Parameters<typeof runUpdater>[0]>) => ReturnType<typeof runUpdater>; row: (ticker: string) => Promise<any>; meta: (ticker: string) => Promise<any> }) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'cg-fix-'));
  const root = new URL(`file://${dir}/`);
  let restore = installIssuerMock(knobs);
  const quiet = console.log; const quietWarn = console.warn;
  try {
    console.log = () => undefined; console.warn = () => undefined;
    const run = async (env: Record<string, string> = {}, next?: Knobs, extra: Partial<Parameters<typeof runUpdater>[0]> = {}) => {
      if (next) { restore(); restore = installIssuerMock(next); }
      return runUpdater({ config: readConfig({ REQUEST_SLEEP: '0', MAX_RETRIES: '1', EDGAR_FALLBACK: '0', SKIP_YAHOO: '0', ...env }), apiRoot: root, ...extra });
    };
    const row = async (ticker: string) => JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).funds.find((fund: any) => fund.ticker === ticker);
    const meta = async (ticker: string) => JSON.parse(await readFile(join(dir, 'funds', ticker, 'meta.json'), 'utf8'));
    await work({ root, dir, run, row, meta });
  } finally {
    console.log = quiet; console.warn = quietWarn;
    restore(); setApiRoot(defaultApiRoot);
    await rm(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// controls: resolver, strict validation, defaults, docs and workflow stay in sync (no network)
// ---------------------------------------------------------------------------

const configFile = () => JSON.parse(read('scripts/update-data.config.json'));

describe('controls', () => {
  test('precedence is file < advanced < nonblank inputs < env/protected, with brand aliases', () => {
    const c = resolveControls({ CONCURRENCY: 2, TICKERS: 'CGUS' }, { CONCURRENCY: 3, TICKERS: 'CGCP' }, { CONCURRENCY: '4', TICKERS: '' }, { CAPITAL_GROUP_CONCURRENCY: '5', CONCURRENCY: '6' });
    expect(c.CONCURRENCY).toBe('5'); expect(c.TICKERS).toBe('CGCP');
    expect(resolveControls({ CONCURRENCY: 2 }, {}, { CONCURRENCY: '4' }).CONCURRENCY).toBe('4');
    expect(resolveControls({ CONCURRENCY: 2 }, { CONCURRENCY: 3 }).CONCURRENCY).toBe('3');
    expect(resolveControls({ CONCURRENCY: 2 }, {}, { CONCURRENCY: '' }).CONCURRENCY).toBe('2'); // blank input does not override
    expect(resolveControls({ TICKERS: 'CGUS' }, { TICKERS: '' }, { TICKERS: '' }).TICKERS).toBe(''); // explicit empty advanced does
    expect(resolveControls({ TICKERS: 'CGUS' }, {}, {}, { TICKERS: '' }).TICKERS).toBe(''); // explicit empty env wins
    expect(resolveControls({ SKIP_YAHOO: true }, {}, {}, { SKIP_YAHOO: 'false' }).SKIP_YAHOO).toBe('false');
    expect(resolveControls({ MAX_FETCHES: 0 }, {}, {}, { CAPITAL_GROUP_LIMIT: '7' }).MAX_FETCHES).toBe('7');
    expect(resolveControls({ HISTORY_PAGE_SIZE: 10 }, {}, {}, { HISTORICAL_PAGE_SIZE: '20' }).HISTORY_PAGE_SIZE).toBe('20');
    expect(resolveControls({}, {}, {}, { UNRELATED: 'x' })).toEqual({});
    const file = configFile();
    expect(resolveControls(file, { SEC_UA: 'adv' }, { SEC_UA: 'in' }, { SEC_UA: 'protected' }).SEC_UA).toBe('protected');
    expect(resolveControls(file, { SEC_UA: 'adv' }, { SEC_UA: 'in' }, {}).SEC_UA).toBe('in');
  });

  test('strict validation: bad values, unknown keys, non-scalars, CR/LF/NUL and bad ranges are errors', () => {
    for (const value of [{ UNKNOWN: 1 }, { SEC_UA: 'x\nEVIL=yes' }, { CONCURRENCY: 0 }, { MAX_RETRIES: 0 }, { MAX_RETRIES: -1 }, { MAX_RETRIES: 1.5 }, { MAX_FETCHES: 1.5 },
      { REQUEST_SLEEP: '-1' }, { VERBOSE: 'maybe' }, { USE_SYSTEM_CA: 'maybe' }, { SKIP_YAHOO: 'maybe' }, { HISTORY_RANGE: '5 years' }, { HISTORY_RANGE: 'forever' },
      { AUM: '1:2:3' }, { AUM: '42' }, { TER: '5:1' }, { TER: '1' }, { PERFORMANCE_1Y: 'x:y' }, { TOTAL_RETURN_10Y: '9:1' }, { TICKERS: ['CGUS'] }, null, []]) {
      expect(() => resolveControls(value)).toThrow();
    }
    expect(() => resolveControls({}, { SEC_UA: 'x\rfoo' })).toThrow();
    expect(() => resolveControls({}, {}, {}, { CAPITAL_GROUP_SEC_UA: 'x\0bad' })).toThrow();
    expect(() => resolveControls({}, {}, {}, { MAX_RETRIES: '0' })).toThrow('integer >= 1');
    expect(() => resolveControls(configFile(), 'x')).toThrow();
    expect(() => resolveControls(configFile(), {}, { TICKERS: { a: 1 } })).toThrow();
    expect(() => readConfig({ MAX_RETRIES: 'abc' })).toThrow();
    // ranges: colon is required, min must not exceed max, a non-numeric AUM bound is never a dropped bound
    expect(() => parseRange('15', 'X')).toThrow(/colon is required/);
    expect(() => parseRange('5:1', 'X')).toThrow(/must not exceed/);
    expect(() => parseAumRange('42')).toThrow(/colon is required/);
    for (const bad of ['abc:5B', '5X:10B', '1.2.3B:', ':1.2.3B', 'Infinity:']) expect(() => parseAumRange(bad)).toThrow('AUM');
    expect(() => readConfig({ AUM: 'abc:5B' })).toThrow('AUM');
    // valid forms
    expect(parseRange('', 'X')).toBeUndefined(); expect(parseRange(':', 'X')).toBeUndefined();
    expect(parseRange('2:', 'X')).toEqual({ min: 2, max: undefined }); expect(parseRange(':3', 'X')).toEqual({ min: undefined, max: 3 });
    expect(parseRange('0.1%:0.5%', 'X')).toEqual({ min: 0.1, max: 0.5 }); expect(parseRange('$1:$2', 'X')).toEqual({ min: 1, max: 2 });
    expect(parseAumRange('')).toBeUndefined();
    expect(parseAumRange('10M:2B')).toEqual({ min: 10_000_000, max: 2_000_000_000 });
    expect(parseAumRange('$1,000,000:')).toEqual({ min: 1e6, max: undefined });
    expect(parseAumRange('nano')).toEqual({ min: 0, max: 10_000_000 });
    expect(parseAumRange('large')).toEqual({ min: 10_000_000_000, max: undefined });
  });

  test('defaults resolve to the documented values; filters, presets, SEC contact and USE_SYSTEM_CA reach the config', () => {
    const file = configFile();
    expect(Object.keys(file).sort()).toEqual([...CONTROL_NAMES].sort());
    for (const value of Object.values(file)) expect(typeof value).toBe('string');
    const scheduled = resolveControls(file, {}, {}, {});
    expect(scheduled).toEqual(file);
    const config = readConfig(scheduled);
    expect(config).toMatchObject({ maxFetches: 0, requestSleep: 3, concurrency: 1, holdingsPageSize: 250, historyPageSize: 1000, maxRetries: 2, historyRange: 'max', edgarFallback: true, skipYahoo: false, skipIssuer: false, storeRawDownloads: false, useSystemCa: 'auto' });
    expect(config.tickers).toEqual([]);
    expect(config.catalogUrl).toBe('https://www.capitalgroup.com/advisor/investments/exchange-traded-funds.html');
    expect(readConfig({}).maxRetries).toBe(2);
    const filtered = readConfig(resolveControls({ AUM: 'small', TER: ':0.5', DIVIDEND_YIELD: '1:', SEC_YIELD: '2:3', PERFORMANCE_3Y: '5:', TOTAL_RETURN_YTD: ':10', TICKERS: 'cgus, CGCP;cgmu' }));
    expect(filtered.aumRange).toEqual({ min: 300_000_000, max: 2_000_000_000 }); expect(filtered.terRange).toEqual({ min: undefined, max: 0.5 });
    expect(filtered.dividendYieldRange?.min).toBe(1); expect(filtered.secYieldRange).toEqual({ min: 2, max: 3 });
    expect(filtered.performanceRanges['3Y']?.min).toBe(5); expect(filtered.totalReturnRanges.YTD?.max).toBe(10);
    expect(filtered.tickers).toEqual(['CGUS', 'CGCP', 'CGMU']);
    expect(readConfig(resolveControls({ HISTORY_RANGE: '5Y' })).historyRange).toBe('5y');
    expect(file.SEC_UA).toBe('');
    expect(readConfig({}).secUa).toBe(file.SEC_UA);
    expect(read('scripts/update-data.ts')).not.toMatch(/example\.com/);
    for (const mode of ['auto', 'true', 'false', 'AUTO', 'True', 'FALSE']) expect(readConfig(resolveControls(file, {}, {}, { USE_SYSTEM_CA: mode })).useSystemCa).toBe(mode.toLowerCase());
    expect(() => resolveControls(file, {}, {}, { USE_SYSTEM_CA: 'maybe' })).toThrow('USE_SYSTEM_CA');
  });
});

describe('controls 2', () => {
  test('--help lists every control and keeps the SEC contact out of the output', async () => {
    const child = Bun.spawn([process.execPath, 'scripts/update-data.ts', '--help'], { cwd: new URL('..', pathToFileURL(__filename).href).pathname, env: { NODE_ENV: 'test', PATH: process.env.PATH!, TZ: 'UTC' }, stdout: 'pipe', stderr: 'pipe' });
    const [help, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect(code).toBe(0);
    for (const name of CONTROL_NAMES) {
      const tenor = name.match(/^(PERFORMANCE|TOTAL_RETURN)_(YTD|1Y|3Y|5Y|10Y)$/);
      expect(help).toContain(tenor ? `${tenor[1]}_{YTD,1Y,3Y,5Y,10Y}` : name);
    }
    expect(help).not.toContain('test@invalid.test');
  });

  test('USE_SYSTEM_CA: certificate errors are detected and only auto/true re-exec the script', async () => {
    const certError = Object.assign(new Error('unable to get local issuer certificate'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' });
    expect(isCertError({ code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' })).toBe(true);
    expect(isCertError(new Error('fetch failed', { cause: certError }))).toBe(true);
    expect(isCertError({ code: 'ECONNRESET', message: 'socket hang up' })).toBe(false);
    expect(isCertError(new Error('HTTP 403 Forbidden'))).toBe(false);
    expect(isCertError(null)).toBe(false);
    let calls = 0; const reexec = (() => { calls++; return undefined as never; });
    const stub = (impl: () => Promise<Response>) => { globalThis.fetch = impl as unknown as typeof fetch; return globalThis.fetch; };
    const original = stub(async () => new Response('ok'));
    installSystemCa('false', reexec, false); expect(globalThis.fetch).toBe(original);
    installSystemCa('auto', reexec, true); expect(globalThis.fetch).toBe(original);
    installSystemCa('true', reexec, true); expect(globalThis.fetch).toBe(original);
    expect(calls).toBe(0);
    installSystemCa('true', reexec, false); expect(calls).toBe(1);
    // auto wraps fetch: a cert error re-execs once, other errors and successes pass through
    stub(async () => { throw new Error('fetch failed', { cause: certError }); });
    installSystemCa('auto', reexec, false);
    await globalThis.fetch('https://example.invalid/'); expect(calls).toBe(2);
    stub(async () => { throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); });
    installSystemCa('auto', reexec, false);
    await expect(globalThis.fetch('https://example.invalid/')).rejects.toThrow('socket hang up'); expect(calls).toBe(2);
    stub(async () => new Response('fine'));
    installSystemCa('auto', reexec, false);
    expect(await (await globalThis.fetch('https://example.invalid/')).text()).toBe('fine'); expect(calls).toBe(2);
  });
  test('cli flags set their env vars', () => { expect(cliFlags(['-l', '3', '-p', '2']).env).toEqual({ MAX_FETCHES: '3', CONCURRENCY: '2' }); expect(CLI_FLAGS_HELP).toContain('--limit'); expect(CLI_FLAGS_HELP).toContain('for tests'); });
});

// ---------------------------------------------------------------------------
// parsing: one tiny inline sample per provider payload; missing values become null, never 0
// ---------------------------------------------------------------------------

describe('parsing', () => {
  test('numbers and dates: zero and negatives are kept, placeholders and junk are null, never 0', () => {
    expect([null, undefined, '', '—', '--', 'abc'].map(sourceNumber)).toEqual([null, null, null, null, null, null]);
    expect(sourceNumber('0')).toBe(0); expect(sourceNumber('-1.5%')).toBe(-1.5); expect(sourceNumber('5.94918104E8')).toBe(594918104);
    expect(sourceDate('9/24/26')).toBe('2026-09-24'); expect(sourceDate('02/30/2026')).toBeNull();
    expect(sourceDate('2024-02-29')).toBe('2024-02-29'); expect(sourceDate('2026-13-01')).toBeNull();
    for (const text of ['--', '—', 'N/A', '$', '%', ',', '$,%', ' $ ']) expect(numberOrNull(text)).toBeNull();
    expect(numberOrNull('$0')).toBe(0); expect(numberOrNull('0.00%')).toBe(0);
    expect(numberOrNull('4.56')).toBe(4.56); expect(numberOrNull('$1,234.56')).toBe(1234.56); expect(numberOrNull('0.40%')).toBe(0.4);
    expect(normalizeNumberText('2.97057744E8')).toBe('297057744'); expect(normalizeNumberText('1.5e-3')).toBe('0.0015');
    expect(normalizeNumberText('1,234.56')).toBe('1234.56'); expect(normalizeNumberText('Apple Inc')).toBe('Apple Inc');
    expect(toIsoDate('08/21/2026')).toBe('2026-08-21'); expect(toIsoDate('2026-8-1')).toBe('2026-08-01'); expect(toIsoDate('n/a')).toBe('n/a');
    expect(formatIssuerDate('2026-08-21')).toBe('08/21/2026'); expect(formatEdgarDate('2026-06-30')).toBe('Jun 30 2026');
    expect(isoToEpoch('2026-01-15')).toBe(Date.UTC(2026, 0, 15) / 1000); expect(isoToEpoch('nope')).toBeNull();
    expect(isoStamp(new Date('2026-10-03T04:05:06.789Z'))).toBe('2026-10-03T04:05:06Z');
  });

  test('dates: month-name and U.S. dates are the same calendar day in every time zone', () => {
    for (const tz of ['Asia/Tokyo', 'America/Los_Angeles', 'UTC']) {
      process.env.TZ = tz;
      expect(['Oct 24, 2026', 'October 24 2026', 'Oct 24 2026', '10/24/2026', '2026-10-24T00:00:00Z'].map((raw) => toIsoDate(raw))).toEqual(Array(5).fill('2026-10-24'));
      expect([sourceDate('10/24/26'), sourceDate('Oct 24 2026'), sourceDate('02/30/2026')]).toEqual(['2026-10-24', '2026-10-24', null]);
      expect(toIsoDate('not a date')).toBe('not a date');
    }
  });

  test('issuer catalog, Flight payload, fund facts and returns', () => {
    expect(parseIssuerCatalog('<a href="/advisor/investments/exchange-traded-funds/details/cgus">CGUS</a><a href="/advisor/investments/exchange-traded-funds/details/cgcp">CGCP</a><a href="/advisor/investments/exchange-traded-funds/details/cgus">again</a>')).toEqual(['CGCP', 'CGUS']);
    expect(() => parseIssuerCatalog('<title>American Funds</title>')).toThrow('no fund links');
    const data = factsSample(); (data.details as any).summaryDescription = 'Escaped } ] " \\ text';
    for (const split of [5, 40, 77]) expect(parseIssuerFlight(flightHtml(data, split), 'CGUS')).toEqual(data as any);
    expect(() => parseIssuerFlight(flightHtml(data), 'CGCP')).toThrow('missing');
    expect(() => parseIssuerFlight('<script>alert(1)</script>', 'CGUS')).toThrow();
    const facts = parseIssuerFacts(factsSample(), 'CGUS');
    expect(facts.name).toContain('Capital Group'); expect(facts.netAssets).toBe(11925.5e6);
    expect(facts.trustCik).toBe('0001870102'); expect(facts.inception).toBe('2022-02-22');
    expect(facts.netExpense).toBe(0.33); expect(facts.secYield).toBe(0.77);
    expect(facts.quarterEnd.asOfDate).toBeNull();
    expect(facts.frequency).toEqual({ frequency: 'Quarterly', paymentsPerYear: 4 });
    expect(() => parseIssuerFacts(factsSample('CGCP'), 'CGUS')).toThrow('mismatch');
    const row = { navYear10: '-4', unknown: '999', asOfDate: '08/31/2026', navLifetime: '5', navYtdMonthly: '0', navYear1: '1', navMonth1: '-1', navYear5: '3', navYear3: '2' };
    expect(parseIssuerReturns(row)).toEqual({ asOfDate: '2026-08-31', mo1: -1, ytd: 0, yr1: 1, yr3: 2, yr5: 3, yr10: -4, sinceInception: 5 });
    expect(parseIssuerReturns({ navYear3: null, navYear1: '' }).yr1).toBeNull();
    expect(parseIssuerReturns({ marketPriceYear1: '2' }, 'marketPrice').yr1).toBe(2);
    expect(issuerFrequency('Unrecognized')).toEqual({ frequency: 'Unknown', paymentsPerYear: null });
    expect(issuerFrequency(null).paymentsPerYear).toBeNull();
  });

  test('XLSX holdings, OOXML cells, daily prices and distributions', () => {
    const book = holdingsWorkbook('CGUS', HOLDINGS_ROWS);
    const parsed = parseIssuerHoldings(book, 'CGUS');
    expect(parsed.asOfDate).toBe('2026-09-24'); expect(parsed.rows.length).toBe(3);
    expect(parsed.rows[0].Ticker).toBe('AMZN'); expect(parsed.rows[0].Weight).toBe('87.62'); expect(parsed.rows[0].Identifier).toBe('023135106');
    expect(parsed.rows.find((r) => r.Ticker === 'MSFT')?.Identifier).toBe('594918104');
    expect(parsed.rows.find((r) => r.Name === 'Cash')?.Ticker).toBe('-');
    expect(parseIssuerHoldings(book, 'CGUS')).toEqual(parsed);
    expect(() => parseIssuerHoldings(book, 'CGCP')).toThrow('mismatch');
    expect(() => unzipIssuerWorkbook(book.subarray(0, 100))).toThrow();
    expect(unzipIssuerWorkbook(zip({ 'xl/a.xml': '<a/>' })).get('xl/a.xml')).toBe('<a/>');
    const files = new Map([['xl/sharedStrings.xml', '<sst><si><t>A &amp; B</t></si></sst>'], ['xl/worksheets/sheet2.xml', '<worksheet><row r="1"><c r="C1" t="s"><v>0</v></c><c r="E1" t="inlineStr"><is><t>Equity</t></is></c><c r="F1"><v>0</v></c></row></worksheet>']]);
    expect(workbookRows(files)[0][0][2]).toBe('A & B'); expect(workbookRows(files)[0][0][4]).toBe('Equity'); expect(workbookRows(files)[0][0][5]).toBe('0');
    const points = parseIssuerPrices(pricesSample(), 'CGUS');
    expect(points.length).toBe(2); expect(points[0]).toEqual({ date: '2022-02-22', nav: 24.63, marketPrice: 24.63, premiumDiscount: null });
    expect(parseIssuerPrices({ quotron: 'CGUS', premiumDiscountDetails: [{ values: null }] }, 'CGUS')).toEqual([]);
    expect(() => parseIssuerPrices(pricesSample(), 'CGCP')).toThrow('mismatch');
    const d = parseIssuerDistributions(distributionsSample);
    expect(d[0].exDate).toBe('2022-03-30'); expect(d[0].amount).toBe(0.0287); expect(d.length).toBe(2);
    expect(parseIssuerDistributions({ distributions: [{ exDate: '1/1/26', totalDistributions: '0' }] })[0].amount).toBe(0);
    expect(() => parseIssuerDistributions({})).toThrow();
    expect(issuerPricesUrl('CGUS', '2022-02-22', '2026-09-27')).toContain('fromDate=2022-02-22');
    expect(() => issuerPricesUrl('CGUS', '', '')).toThrow();
    expect(HISTORY_HEADERS).toEqual(['Date', 'NAV', 'Market Price', 'Premium/Discount']);
    expect(YAHOO_HISTORY_HEADERS).toEqual(['Date', 'Close', 'Adj Close', 'Volume']);
  });
});

describe('parsing 2', () => {
  test('holdings guard: header-only, renamed weight column, broken weights, a bad weight sum and a halved sheet are rejected', () => {
    const headers = ['Name', 'Ticker', 'Weight'];
    const rows = [{ Name: 'A', Ticker: 'A', Weight: '60%' }, { Name: 'B', Ticker: 'B', Weight: '40%' }];
    expect(holdingsGuard(headers, rows, 2)).toBeNull();
    expect(holdingsGuard(headers, [['A', 'A', '60'], ['B', 'B', '40']], null)).toBeNull();
    expect(holdingsGuard([], [], 0)).toBeNull(); // nothing published before: an empty sheet is honest
    expect(holdingsGuard(headers, [], 505)).toContain('no holdings rows');
    expect(holdingsGuard(['Name', 'Ticker', 'Wt'], rows, 2)).toContain('no weight column');
    expect(holdingsGuard(headers, rows.map((row) => ({ ...row, Weight: '6\u200B0' })), 2)).toContain('numeric weight');
    const allocation = [{ Name: 'Cash&Collateral', Ticker: '-', Weight: '100' }, { Name: 'Equities', Ticker: '-', Weight: '476' }];
    expect(holdingsGuard(headers, allocation, 2)).toContain('outside 50..150');
    expect(holdingsGuard(headers, allocation, 2, ['sum'])).toBeNull();
    expect(holdingsGuard(headers, rows, 5)).toContain('less than half');
  });

  test('SEC EDGAR fallback (shared nport-reader): ticker table, N-PORT sheet with the brand headers, empty missing numbers, tickers only on U.S. common stock', () => {
    const map = parseSecFundTickers({ fields: ['cik', 'seriesId', 'classId', 'symbol'], data: [[1870102, 'S000068402', 'C000218810', 'CGUS'], [1870102, 'S000061995', 'C000200806', 'cgmu']] });
    expect(map.get('CGUS')).toEqual({ cik: '0001870102', seriesId: 'S000068402', classId: 'C000218810' });
    expect(map.get('CGMU')?.seriesId).toBe('S000061995');
    const xml = `<edgarSubmission><genInfo><regName>Capital Group Exchange-Traded Fund Trust</regName><regCik>0001870102</regCik><seriesName>Capital Group Core Equity ETF</seriesName><seriesId>S000068402</seriesId><repPdDate>2026-06-30</repPdDate></genInfo><fundInfo><netAssets>87850000000.00</netAssets></fundInfo>
<invstOrSec><name>Apple Inc</name><cusip>037833100</cusip><identifiers><isin value="US0378331005"/></identifiers><balance>124827810.00000000</balance><curCd>USD</curCd><valUSD>26312454069.90</valUSD><pctVal>8.24</pctVal><assetCat>EC</assetCat></invstOrSec>
<invstOrSec><name>Wells Fargo &amp; Co</name><cusip>949746804</cusip><identifiers><ticker value="WFC"/></identifiers><balance>1000</balance><curCd>USD</curCd><valUSD>1200000</valUSD><pctVal>0.4</pctVal><assetCat>EP</assetCat></invstOrSec>
<invstOrSec><title>US TREASURY 4.125% 05/15/2028</title><cusip>912810H80</cusip><identifiers><ticker value="T"/></identifiers><balance>5000000</balance><curCd>USD</curCd><valUSD>5100000</valUSD><assetCat>DBT</assetCat><debtSec><maturityDt>2028-05-15</maturityDt><annualizedRt>4.125</annualizedRt></debtSec></invstOrSec></invstOrSecs></edgarSubmission>`;
    const filing = parseNportFiling(xml);
    expect([filing.seriesId, filing.repPdDate, filing.netAssets, filing.positions.length]).toEqual(['S000068402', '2026-06-30', 87_850_000_000, 3]);
    const tickers = nportTickers(filing.positions, parseSecCompanyNames({ 0: { ticker: 'AAPL', title: 'Apple Inc.' }, 1: { ticker: 'T', title: 'AT&T INC.' } }));
    expect(tickers.slice(0, 2)).toEqual(['AAPL', '']); // the shared block keeps the filed common-stock ticker off the preferred (Q31)
    const sheet = nportHoldingsSheet(filing, tickers);
    expect(sheet.headers).toEqual(['Name', 'Ticker', 'Identifier', 'Weight', 'Market Value', 'Shares Held', 'Asset Category']);
    expect(sheet.rows[0]).toEqual({ Name: 'Apple Inc', Ticker: 'AAPL', Identifier: '037833100', Weight: '8.24', 'Market Value': '26312454069.9', 'Shares Held': '124827810', 'Asset Category': 'EC' });
    // the preferred keeps no ticker (WFC is the common stock), the Treasury no "T" and an empty weight, never 0
    expect(sheet.rows.slice(1).map((row) => [row.Ticker, row.Identifier, row.Weight])).toEqual([['-', '949746804', '0.4'], ['-', '912810H80', '']]);
    // freshness: a report replaces published holdings only when strictly newer; nothing published accepts any report
    expect(nportIsFresh('2026-06-30', '2026-09-24', 2504)).toBe(false);
    expect(nportIsFresh('2026-09-24', '2026-09-24', 2504)).toBe(false);
    expect(nportIsFresh('2026-06-30', '2026-03-31', 100)).toBe(true);
    expect(nportIsFresh('2026-06-30', null, 0)).toBe(true);
    expect(nportIsFresh('2026-06-30', null, 100)).toBe(false); // published rows without a date cannot be compared: keep them
    // funds missing from SEC's fund ticker table: the EDGAR full-text search names the registrant, an exact name wins
    const efts = { hits: [{ _source: { display_names: { cik: 12345, names: ['Some Other Trust'] } } }, { _source: { display_names: { cik: 1870102, names: ['Capital Group Core Equity ETF', 'CAPITAL GROUP EXCHANGE-TRADED FUND TRUST'] } } }] };
    expect(pickEftsCik(efts, 'Capital Group Core Equity ETF')).toBe('0001870102'); expect(pickEftsCik(efts, 'Unknown Fund')).toBeNull();
    const real = { hits: { total: { value: 2, relation: 'eq' }, hits: [
      { _source: { ciks: ['0001667919'], display_names: ['FIRST TRUST EXCHANGE-TRADED FUND VIII  (CIK 0001667919)'] } },
      { _source: { ciks: ['0001870102'], display_names: ['CAPITAL GROUP EXCHANGE-TRADED FUND TRUST  (CIK 0001870102)'] } }] } };
    expect(pickEftsCik(real, 'Capital Group Exchange-Traded Fund Trust')).toBe('0001870102');
    const warnings: string[] = [];
    const cgus = 'Capital Group Core Equity ETF';
    const partialHit = { _source: { display_names: ['Capital Group Core Equity ETF II  (CIK 0000000111)'] } };
    expect(pickEftsCik({ hits: [partialHit, { _source: { display_names: [`${cgus}  (CIK 0001870102)`] } }] }, cgus, (message) => warnings.push(message))).toBe('0001870102');
    expect(pickEftsCik({ hits: [partialHit] }, cgus, (message) => warnings.push(message))).toBe('0000000111');
    expect(warnings).toHaveLength(1);
  });

  test('ticker hygiene: a holdings ticker only for a U.S. listing; local codes, preferred, debt and cash rows get -', () => {
    // real capitalgroup.com rows (CGDG, CGIC, CGCP, CGCB): the XLSX names no exchange, only ISIN, CUSIP and SEDOL
    const row = (ticker: string, name: string, isin: string, cusip: string, sedol: string, asset = 'Equity') => issuerHoldingTicker({ ticker, asset, name, isin, cusip, sedol });
    expect(row('8002.0', 'MARUBENI CORP COMMON STOCK', 'JP3877600001', '656946001', '6569464')).toBe('-');
    expect(row('AZN', 'ASTRAZENECA PLC COMMON STOCK USD.25', 'GB0009895292', '098952906', '0989529')).toBe('-'); // London line, not the ADR
    expect(row('SPIE', 'SPIE SA COMMON STOCK EUR.47', 'FR0012757854', 'BRB38F901', 'BYZFYS3')).toBe('-'); // issue number 90: internal
    expect(row('ABI', 'ANHEUSER BUSCH INBEV SA/NV COM', 'BE0974293251', 'ACI0PX3F9', 'BYYHL23')).toBe('-');
    expect(row('LUN', 'LUNDIN MINING CORP COMMON STOCK', 'CA5503721063', '550372957', '2866857')).toBe('-'); // Toronto line
    expect(row('RCL', 'ROYAL CARIBBEAN CRUISES LTD COMMON STOCK', 'LR0008862868', 'V7780T103', '2754907')).toBe('RCL'); // CINS: U.S. trading
    expect(row('TEL', 'TE CONNECTIVITY PLC COMMON STOCK', 'IE000IVNQZ81', 'G87052109', 'BRC3N84')).toBe('TEL');
    expect(row('TSM', 'TAIWAN SEMICONDUCTOR SP ADR ADR', 'US8740391003', '874039100', '2113382')).toBe('TSM');
    expect(row('ORCL-PD', 'ORACLE CORP PREFERRED STOCK 01/29 6.5', 'US68389X2045', '68389X204', 'BTTQ6B4')).toBe('-');
    expect(row('CMQXX', 'CAPITAL GROUP CENTRAL CASH FUN', 'US14020B1026', '14020B102', '', 'Cash & Equivalent')).toBe('-');
    expect(row('USZ26', 'US LONG BOND(CBT) DEC26', '', 'ADI39KYC0', '', 'Future')).toBe('-');
    const header = [...HOLDINGS_HEADER, 'SEDOL 1'];
    const book = zip({ 'xl/worksheets/sheet1.xml': `<worksheet><sheetData><row r="1">${cell('A1', 'CGDG - Capital Group Dividend Growers ETF As Of 10/22/2026')}</row><row r="2">${header.map((h, i) => cell(`${String.fromCharCode(65 + i)}2`, h)).join('')}</row>${[
      ['MARUBENI CORP COMMON STOCK', '8002.0', 'JP3877600001', '6.56946001E8', 'Equity', '7.099220349E7', '2245200.0', '0.0121', '6569464.0'],
      ['PHILIP MORRIS INTERNATIONAL COMMON STOCK', 'PM', 'US7181721090', '7.18172109E8', 'Equity', '2.4514113316E8', '1215134.0', '0.0419', 'B2PKRQ3'],
    ].map((cells, r) => `<row r="${r + 3}">${cells.map((v, i) => cell(`${String.fromCharCode(65 + i)}${r + 3}`, v)).join('')}</row>`).join('')}</sheetData></worksheet>` }, true);
    expect(parseIssuerHoldings(book, 'CGDG').rows.map((r) => [r.Ticker, r.Identifier])).toEqual([['PM', '718172109'], ['-', '656946001']]);
  });

  test('Yahoo chart and holding name/ticker normalization', () => {
    const chart = parseChart(chartFixture({ closes: [100, null, 110], adj: [90, null, 99] }));
    expect(chart.days.map((day) => day.close)).toEqual([100, 110]); expect(chart.days.map((day) => day.adjClose)).toEqual([90, 99]);
    expect(chart.navPrice).toBe(706.3); expect(chart.exchangeName).toBe('NasdaqGS');
    const noAdj = chartFixture({ closes: [100, 101] }) as any; delete noAdj.chart.result[0].indicators.adjclose;
    expect(parseChart(noAdj).days.map((day) => day.adjClose)).toEqual([100, 101]);
    const dividends = parseChart(chartFixture({ dividends: { '2': { date: Date.UTC(2026, 5, 15) / 1000, amount: 0.7 }, '1': { date: Date.UTC(2026, 2, 15) / 1000, amount: 0.65 }, '0': { date: Date.UTC(2025, 11, 15) / 1000, amount: -1 } } }));
    expect(dividends.dividends.map((entry) => entry.amount)).toEqual([0.65, 0.7]);
    expect(() => parseChart({ chart: { result: [] } })).toThrow(/empty result/);
    expect(normalizeHoldingName('Apple Inc.')).toBe('APPLE'); expect(normalizeHoldingName('Microsoft Corp Common Stock')).toBe('MICROSOFT'); expect(normalizeHoldingName('THE BOEING CO')).toBe('BOEING');
    expect(normalizeHoldingName('Alphabet Inc. Class C Capital Stock')).toBe('ALPHABET CL C'); expect(normalizeHoldingName('Alphabet Inc Cl C')).toBe('ALPHABET CL C');
    expect(normalizeHoldingName('Alphabet Inc Cl A')).not.toBe(normalizeHoldingName('Alphabet Inc Cl C'));
    expect(normalizeHoldingName('Berkshire Hathaway Inc Del')).toBe('BERKSHIRE HATHAWAY'); expect(normalizeHoldingName('Berkshire Hathaway Inc Cap Stock Class A')).toBe('BERKSHIRE HATHAWAY CL A');
    expect(normalizeHoldingName('')).toBe(''); expect(normalizeHoldingName('---')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// metrics: derived returns, young-fund horizons, one key set, returnsBasis + performanceAsOf travel together
// ---------------------------------------------------------------------------

describe('metrics', () => {
  const noOfficial = { ytd: null, yr1: null, yr3: null, yr5: null, yr10: null, sinceInception: null };
  const noDerived = { asOfDate: '2026-09-25', ytd: null, yr1: null, cagr3y: null, cagr5y: null, cagr10y: null, siAnn: null, mo1: null, qtd: null };

  test('price returns are derived from the last close; young funds and thin coverage give null', () => {
    const days = [
      { date: '2015-01-02', close: 100, adjClose: 100, volume: 1 }, { date: '2022-01-03', close: 200, adjClose: 195, volume: 1 },
      { date: '2023-01-03', close: 220, adjClose: 214, volume: 1 }, { date: '2026-01-02', close: 300, adjClose: 290, volume: 1 },
      { date: '2026-06-30', close: 320, adjClose: 310, volume: 1 }, { date: '2026-07-01', close: 322, adjClose: 312, volume: 1 },
      { date: '2026-08-21', close: 340, adjClose: 330, volume: 1 },
    ];
    const now = new Date(Date.UTC(2026, 7, 21));
    const returns = priceReturns(days, now);
    expect(returns.asOfDate).toBe('2026-08-21');
    expect(returns.ytd).toBeCloseTo(54.21, 2); expect(returns.yr1).toBeCloseTo(54.21, 2); // thin fixture falls back to the newest day early enough
    expect(returns.cagr3y).toBeCloseTo(15.53, 2); expect(returns.mo1).toBeCloseTo(5.77, 2); expect(returns.siAnn).toBeGreaterThan(0);
    const young = priceReturns([{ date: '2026-08-20', close: 10, adjClose: 10, volume: 1 }], now);
    expect(young).toMatchObject({ asOfDate: '2026-08-20', ytd: null, cagr3y: null, siAnn: null });
    expect(priceReturns([], now).asOfDate).toBe('');
    // windows that start before the reinvestment coverage are not derived
    const covered = priceReturns(days, now, '2026-06-29');
    expect([covered.siAnn, covered.ytd, covered.yr1, covered.cagr3y]).toEqual([null, null, null, null]);
    expect(covered.qtd).toBeCloseTo(pctChangeOf(312, 330), 2); expect(covered.mo1).toBeCloseTo(pctChangeOf(312, 330), 2);
    expect(priceReturns(days, now, '2015-01-02')).toEqual(priceReturns(days, now));
    // derived since-inception needs at least one year
    const short = Array.from({ length: 300 }, (_, index) => ({ date: new Date(Date.parse('2025-12-01T00:00:00Z') + index * 86_400_000).toISOString().slice(0, 10), close: 10 + index * 0.01, adjClose: 10 + index * 0.01, volume: 1 }));
    expect(priceReturns(short, new Date('2026-09-26T00:00:00Z')).siAnn).toBeNull();
    for (const [date, quarter] of [[Date.UTC(2026, 7, 21), '2026-06-30'], [Date.UTC(2026, 0, 15), '2025-12-31'], [Date.UTC(2026, 4, 1), '2026-03-31'], [Date.UTC(2026, 10, 1), '2026-09-30']] as const) {
      expect(lastCompletedQuarterEnd(new Date(date)).toISOString().slice(0, 10)).toBe(quarter);
    }
  });

  test('NAV total return reinvests distributions; annualized, yield and frequency helpers guard bad input', () => {
    const points = [
      { date: '2026-08-29', nav: 56.3, marketPrice: 56.31, premiumDiscount: 0.0178 }, { date: '2026-09-01', nav: 55.9, marketPrice: 55.92, premiumDiscount: 0.0358 },
      { date: '2026-09-17', nav: 56.4101, marketPrice: 56.43, premiumDiscount: 0.0353 },
    ];
    const dividends = [{ epoch: isoToEpoch('2026-09-01')!, amount: 0.37421, exDate: '2026-09-01', payDate: '', recordDate: '', reinvestNav: 55.9, type: 'DVDYLD' }];
    const days = navTotalReturnDays(points, dividends);
    expect(days[0]).toEqual({ date: '2026-08-29', close: 56.3, adjClose: 56.3, volume: 0 });
    const factor = 1 + 0.37421 / 55.9;
    expect(days[1].adjClose).toBeCloseTo(55.9 * factor, 6); expect(days[2].adjClose).toBeCloseTo(56.4101 * factor, 6);
    const exOnly = navTotalReturnDays(points.slice(0, 2).map((p) => ({ ...p, nav: 50 })), [
      { ...dividends[0], exDate: '2026-08-01', epoch: isoToEpoch('2026-08-01')!, amount: 1, reinvestNav: null }, { ...dividends[0], amount: 0.5, reinvestNav: null }]);
    expect(exOnly[1].adjClose).toBeCloseTo(50 * 1.01, 6); // ex-date NAV used, pre-history payout skipped
    expect(navTotalReturnDays([], dividends)).toEqual([]);
    expect(annualizedToTotal(20.15, 3)).toBeCloseTo(73.45, 2); expect(annualizedToTotal(null, 3)).toBeNull(); expect(annualizedToTotal(10, 0)).toBeNull();
    expect(totalToAnnualized(annualizedToTotal(12.5, 5), 5)).toBeCloseTo(12.5, 1); expect(totalToAnnualized('n/a' as any, 5)).toBeNull();
    expect(indicatedYield(0.65, 12, 41.72)).toBe(18.7);
    expect([indicatedYield(null, 4, 10), indicatedYield(0.5, 0, 10), indicatedYield(0.5, 4, 0)]).toEqual([null, null, null]);
    const quarterly = [0, 1, 2, 3].map((i) => ({ epoch: Date.UTC(2026, i * 3, 15) / 1000, amount: 1 }));
    expect(inferDistributionFrequency(quarterly).frequency).toBe('Quarterly');
    expect(inferDistributionFrequency(Array.from({ length: 6 }, (_, i) => ({ epoch: Date.UTC(2026, i, 15) / 1000, amount: 1 })))).toEqual({ frequency: 'Monthly', paymentsPerYear: 12 });
    expect(inferDistributionFrequency([])).toEqual({ frequency: 'None', paymentsPerYear: null });
  });

  test('catalog metrics: official wins, derived fills gaps, returnsBasis and performanceAsOf always travel together', () => {
    const official = deriveCatalogMetrics({ ytd: 15.97, yr1: 18.34, yr3: 20.15, yr5: 17.42, yr10: 16.88, sinceInception: 19.44 },
      { asOfDate: '2026-08-21', ytd: 13.79, yr1: 54.21, cagr3y: 18.99, cagr5y: 12, cagr10y: 11, siAnn: 10, mo1: 1, qtd: 2 }, 0.44, null, null, null, 706.32);
    expect(official).toMatchObject({ ytd: 15.97, tr1y: 18.34, cagr3y: 20.15, tr3y: annualizedToTotal(20.15, 3), dividendYield: 0.44, secYield: null });
    expect(official.returnsBasis).toContain('official Capital Group NAV total returns');
    expect(Object.keys(official).slice(-2)).toEqual(['returnsBasis', 'performanceAsOf']);
    const derived = deriveCatalogMetrics(noOfficial, { ...noDerived, asOfDate: '2026-08-21', ytd: 13.79, yr1: 54.21, cagr3y: 18.99 }, null, null, 0.65, 12, 41.72);
    expect(derived).toMatchObject({ ytd: 13.79, tr1y: 54.21, cagr5y: null, dividendYield: 18.7, dividendYieldText: '18.70%', performanceAsOf: '2026-08-21' });
    expect(derived.returnsBasis).toContain('not official NAV returns');
    const cumulative = deriveCatalogMetrics({ ytd: 5.36, yr1: 9.05, yr3: 9.51, yr5: 10.02, yr10: null, sinceInception: 11.25 }, { ...noDerived, asOfDate: '2026-09-18', ytd: 3.7, yr1: 9 },
      8.42, 7.59, 0.37421, 12, 56.24, { yr1: 9.05, yr3: 31.33, yr5: 61.17, yr10: null, sinceInception: 95.24 });
    expect(cumulative).toMatchObject({ tr3y: 31.33, tr5y: 61.17, tr10y: null, cagr3y: 9.51, secYield: 7.59, secYieldText: '7.59%' });
    const mixed = deriveCatalogMetrics({ ...noOfficial, ytd: 5 }, { ...noDerived, ytd: 4, yr1: 9 }, null, null, null, null, null, null, '2026-08-31');
    expect(mixed).toMatchObject({ ytd: 5, tr1y: 9, performanceAsOf: '2026-08-31' }); expect(String(mixed.returnsBasis)).toContain('missing periods are derived');
    const officialOnly = deriveCatalogMetrics({ ...noOfficial, ytd: 5, yr1: 6 }, { ...noDerived, ytd: 4, yr1: 9 }, null, null, null, null, null, null, '2026-08-31');
    expect(officialOnly.returnsBasis).toBe('official Capital Group NAV total returns (fund-detail JSON)');
    expect([officialOnly.dividendYieldText, officialOnly.secYieldText]).toEqual([null, null]);
    expect(performanceAsOf(false, '2026-08-31', '2026-09-25')).toBe('2026-09-25'); expect(performanceAsOf(true, null, '2026-09-25')).toBe('2026-09-25');
    expect(performanceAsOf(false, null, '')).toBeNull(); expect(performanceAsOf(true, 'Aug 31 2026', null)).toBeNull();
    for (const official of [true, false]) for (const yahoo of [true, false]) {
      const label = returnsBasisLabel(official, yahoo);
      expect(label.length).toBeGreaterThan(10); expect(label).not.toBe('-'); expect(label.includes('Yahoo')).toBe(yahoo);
    }
  });
});

describe('metrics 2', () => {
  const noOfficial = { ytd: null, yr1: null, yr3: null, yr5: null, yr10: null, sinceInception: null };
  const noDerived = { asOfDate: '2026-09-25', ytd: null, yr1: null, cagr3y: null, cagr5y: null, cagr10y: null, siAnn: null, mo1: null, qtd: null };

  test('dividendYieldBasis: code per yield source, null with a null yield, one key set on fresh, rebuilt and placeholder rows', () => {
    const none = { ...noDerived };
    // estimate: latest distribution x payments per year / price
    const estimated = deriveCatalogMetrics(noOfficial, none, null, null, 0.65, 12, 41.72);
    expect(estimated).toMatchObject({ dividendYield: 18.7, dividendYieldBasis: 'indicated' });
    // issuer-published yield (kind text -> code); an unknown kind is official-other, never a guess at a definition
    const kinds: Array<[string, DividendYieldBasis]> = [['trailing 12-month distribution yield', 'official-trailing-12m'], ['12-month trailing yield', 'official-trailing-12m'],
      ['distribution rate', 'official-distribution-rate'], ['', 'official-other'], ['SEC-like yield', 'official-other']];
    for (const [kind, code] of kinds) {
      expect(dividendYieldBasisFromKind(kind)).toBe(code);
      expect(deriveCatalogMetrics(noOfficial, none, 1.5, null, 0.65, 12, 41.72, null, null, false, code).dividendYieldBasis).toBe(code);
    }
    expect(deriveCatalogMetrics(noOfficial, none, 1.5, null, null, null, null).dividendYieldBasis).toBe('official-other'); // retained yield without a stored code
    expect(deriveCatalogMetrics(noOfficial, none, 1.5, null, null, null, null, null, null, false, 'bogus').dividendYieldBasis).toBe('official-other');
    expect(deriveCatalogMetrics(noOfficial, none, 0, null, null, null, null, null, null, false, 'official-trailing-12m')).toMatchObject({ dividendYield: 0, dividendYieldBasis: 'official-trailing-12m' });
    // null yield -> null code, even when a code is passed
    expect(deriveCatalogMetrics(noOfficial, none, null, null, null, null, null, null, null, false, 'official-trailing-12m').dividendYieldBasis).toBeNull();
    expect(DIVIDEND_YIELD_BASES).toHaveLength(5);
    // rows rebuilt from the index: the key is added after dividendYieldText, a stale code never survives a null yield
    const keys = Object.keys(estimated);
    const legacy = Object.fromEntries(Object.entries(estimated).filter(([key]) => key !== 'dividendYieldBasis'));
    expect(Object.keys(normalizeYieldBasis(legacy))).toEqual(keys);
    expect(normalizeYieldBasis(legacy).dividendYieldBasis).toBe('indicated');
    expect(normalizeYieldBasis({ ...estimated, dividendYield: null, dividendYieldText: null, dividendYieldBasis: 'indicated' }).dividendYieldBasis).toBeNull();
    expect(normalizeYieldBasis({ ...estimated, dividendYieldBasis: 'official-trailing-12m' }).dividendYieldBasis).toBe('official-trailing-12m');
    expect(normalizeYieldBasis({ ...estimated, dividendYieldBasis: 'nonsense' }).dividendYieldBasis).toBe('indicated');
    // placeholder (all-null) row has the same key set
    expect(Object.keys(normalizeYieldBasis({ ytd: null, dividendYield: null, dividendYieldText: null, secYield: null }))).toEqual(['ytd', 'dividendYield', 'dividendYieldText', 'dividendYieldBasis', 'secYield']);
  });

  test('young funds: 3Y and longer horizons are null at the returns date, in helper and in the published feed', async () => {
    const returns = { asOfDate: '8/31/26', navMonth1: '0.8', navYtdMonthly: '12.5', navYear1: '17.8', navYear3: '16.48', navYear5: null, navYear10: null, navLifetime: '17.69' };
    await withFeed({ catalog: ['CGBL'], facts: { CGBL: { inception: '9/26/23', returns } } }, async ({ run, row, meta }) => {
      await run({ TICKERS: 'CGBL' });
      const published = await row('CGBL');
      expect(published.metrics.cagr3y).toBeNull(); expect(published.metrics.tr3y).toBeNull(); expect(published.returns.monthEnd.yr3).toBeNull();
      expect(published.metrics.tr1y).toBe(17.8);
      expect((await meta('CGBL')).returns.monthEnd.yr3).toBeNull();
    });
  });

  test('a fund younger than one year publishes no 1y, 3y or since-inception return, official or derived from its NAV history', async () => {
    const returns = { asOfDate: '8/31/26', navMonth1: '0.8', navYtdMonthly: '12.5', navYear1: '17.8', navYear3: '16.48', navYear5: null, navYear10: null, navLifetime: '17.69' };
    // 400 days of NAV history: without the rule the derived 1-year and since-inception figures would fill the nulled official ones
    await withFeed({ catalog: ['CGBL'], facts: { CGBL: { inception: '1/15/26', returns } }, historyDays: 400 }, async ({ run, row }) => {
      await run({ TICKERS: 'CGBL' });
      const published = await row('CGBL');
      expect([published.metrics.ytd, published.metrics.tr1y, published.metrics.cagr3y, published.metrics.siAnn]).toEqual([12.5, null, null, null]);
      expect([published.returns.monthEnd.yr1, published.returns.monthEnd.sinceInception]).toEqual([null, null]);
    });
  });

  test('published rows: TER net/gross, no float artifacts, fresher daily NAV wins, fresh nulls stay null', async () => {
    await withFeed({ facts: { CGUS: { net: '0.33', gross: '0.45', assets: '8399.7' } } }, async ({ run, row, meta }) => {
      await run({ TICKERS: 'CGUS' });
      const published = await row('CGUS');
      expect(published).toMatchObject({ terValue: 0.33, terGrossValue: 0.45, aumValue: 8399700000 });
      expect((await meta('CGUS')).expenseRatio).toMatchObject({ value: 0.33, net: 0.33, gross: 0.45 });
      expect(published.metrics).toMatchObject({ secYield: 0.77, cagr3y: 21.02 }); expect(published.metrics.dividendYield).not.toBeNull();
      // second run: the issuer now reports nulls - they publish as nulls and never keep the old number or pair with a new date
      const nulled = { asOfDate: '9/30/26', navMonth1: '1', navYtdMonthly: '13', navYear1: null, navYear3: null, navYear5: null, navYear10: null, navLifetime: '11' };
      await run({ TICKERS: 'CGUS' }, { noDistributions: true, facts: { CGUS: { secYield: null, returns: nulled } } });
      const second = await row('CGUS');
      for (const key of ['secYield', 'secYieldText', 'dividendYield', 'cagr3y', 'tr3y']) expect(second.metrics[key]).toBeNull();
      expect(second.metrics.ytd).toBe(13); expect(second.metrics.performanceAsOf <= '2026-09-30').toBe(true);
      const stored = await meta('CGUS');
      expect(stored.yields.secYield).toBeNull(); expect(stored.yields.dividendYield).toBeNull();
    });
    await withFeed({ catalog: ['CGMS'], facts: { CGMS: { nav: '27.01', priceDate: '9/3/26' } } }, async ({ run, row, meta }) => {
      await run({ TICKERS: 'CGMS' }); // a newer daily price API point beats the stale fund-facts NAV
      expect((await row('CGMS')).asOfDate).toBe('Sep 25 2026'); expect((await row('CGMS')).navValue).not.toBe(27.01);
      expect((await meta('CGMS')).nav.asOfDate).toBe('Sep 25 2026');
    });
  });
});

// ---------------------------------------------------------------------------
// pipeline: mocked issuer / Yahoo / SEC in-process runs, plus one offline CLI run
// ---------------------------------------------------------------------------

/** All files under a directory as [path, content, mtime], sorted, so reruns can be compared byte for byte. */
async function snapshot(dir: string): Promise<Array<[string, string, number]>> {
  const out: Array<[string, string, number]> = [];
  const walk = async (current: string): Promise<void> => {
    for (const entry of (await readdir(current, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full); else out.push([full, await readFile(full, 'utf8'), (await stat(full)).mtimeMs]);
    }
  };
  await walk(dir);
  return out;
}

describe('pipeline', () => {
  test('a one-ticker run keeps every catalog row: seeds get dataFile null and the same metrics key set, new funds are reported', async () => {
    await withFeed({ catalog: ['CGUS', 'CGCP', 'CGMU'] }, async ({ run, dir }) => {
      const summary = join(dir, 'summary.md');
      process.env.GITHUB_STEP_SUMMARY = summary;
      const feed = async () => JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).funds;
      await run({ TICKERS: 'CGUS' }); // empty feed: the other catalog funds become seed rows without meta
      const seeded = await feed();
      expect(seeded.map((fund: any) => fund.ticker)).toEqual(['CGCP', 'CGMU', 'CGUS']);
      expect((await readdir(join(dir, 'funds'))).sort()).toEqual(['CGUS']);
      for (const fund of seeded) expect(Object.keys(fund.metrics)).toEqual(Object.keys(seeded[2].metrics));
      expect(seeded[0].metrics.dividendYieldBasis).toBeNull();
      expect(seeded[2].metrics.dividendYieldBasis).toBe(seeded[2].metrics.dividendYield === null ? null : 'indicated');
      expect(seeded.map((fund: any) => fund.dataFile === null)).toEqual([true, true, false]);
      expect(seeded[0].metrics.ytd).toBeNull(); expect(seeded[0].metrics.returnsBasis.length).toBeGreaterThan(10);
      await run({}); // all funds published
      expect((await feed()).every((fund: any) => fund.dataFile !== null)).toBe(true);
      const requestsBefore = mockUrls.length;
      await run({ TICKERS: 'CGUS' }); // a one-ticker run never shrinks the feed
      // one Yahoo daily chart per updated fund serves the swing and the dividend metrics (dividends tap, no extra request)
      expect(mockUrls.slice(requestsBefore).filter((url) => /chart\/CGUS\?period1=0&.*includePrePost=false/.test(url))).toHaveLength(1);
      // the benchmark block adds exactly two chart requests (SPY, QQQ), read before the fund chart, no request per fund
      expect(mockUrls.slice(requestsBefore).filter((url) => /chart\/[^?]+\?period1=0&.*includePrePost=false/.test(url)).map((url) => /chart\/([^?]+)/.exec(url)?.[1])).toEqual(['SPY', 'QQQ', 'CGUS']);
      const rows = await feed();
      expect(rows.map((fund: any) => fund.ticker)).toEqual(['CGCP', 'CGMU', 'CGUS']);
      expect(rows.every((fund: any) => fund.dataFile !== null)).toBe(true);
      // the 52-week keys are in every row, computed from its history pages (range-52w block)
      const RANGE_KEYS = ['week52Low', 'week52High', 'range52w', 'range52wClose', 'range52wAsOf', 'range52wSince', 'range52wBasis'];
      for (const fund of rows) expect(Object.keys(fund.metrics)).toEqual(expect.arrayContaining(RANGE_KEYS));
      // the swing keys from the Yahoo daily closes (period1=0) of the funds the run updated (swing block)
      const SWING_KEYS = ['pctFrom52wHigh', 'athPrice', 'athDate', 'athBasis', 'pctFromAth', 'volatility1y', 'sigmaFromMean60d', 'high60d', 'low60d'];
      for (const fund of rows) expect(Object.keys(fund.metrics).slice(-51, -42)).toEqual(SWING_KEYS);
      // the dividend keys from the Yahoo dividend events of the same chart (dividends block): one payment in the last 12 months,
      // no complete year after the listing year, so growth, streak and cut are null (never 0)
      const DIVIDEND_KEYS = ['dividendRate', 'dividendGrowth', 'dividendGrowth3y', 'dividendGrowth5y', 'dividendStreak', 'dividendCut10y', 'paymentsPerYear', 'payFrequency'];
      for (const fund of rows) expect(Object.keys(fund.metrics).slice(-42, -34)).toEqual(DIVIDEND_KEYS);
      // 300 mocked daily bars (under a year) and one event: payFrequency is null (rule 4), paymentsPerYear 1
      expect(DIVIDEND_KEYS.map((key) => rows[2].metrics[key])).toEqual([0.25, null, null, null, null, null, 1, null]);
      // the 32 keys of the benchmark block (SPY and QQQ), read from the same chart request, in front of returnsBasis and performanceAsOf
      const BENCHMARK_KEYS = ['perf1y', 'perf3y', 'perf5y', 'perf10y', 'perfSi', 'maxDrawdown1y', 'maxDrawdown3y', 'maxDrawdown5y', 'maxDrawdown10y',
        'vsSpy1y', 'vsSpy3y', 'vsSpy5y', 'vsSpy10y', 'beta1ySpy', 'corr1ySpy', 'upCapture3ySpy', 'downCapture3ySpy', 'relStrength3mSpy', 'stressReturnSpy', 'stressBasisSpy',
        'vsQqq1y', 'vsQqq3y', 'vsQqq5y', 'vsQqq10y', 'beta1yQqq', 'corr1yQqq', 'upCapture3yQqq', 'downCapture3yQqq', 'relStrength3mQqq', 'stressReturnQqq', 'stressBasisQqq', 'benchmarkAsOf'];
      for (const fund of rows) expect(Object.keys(fund.metrics).slice(-34, -2)).toEqual(BENCHMARK_KEYS);
      // the benchmarks answer the same 300 bars as the fund: beta and correlation 1, relStrength3m 0, the horizons (a year and more) null
      expect([rows[2].metrics.beta1ySpy, rows[2].metrics.corr1yQqq, rows[2].metrics.relStrength3mSpy, rows[2].metrics.vsSpy1y, rows[2].metrics.perf1y, rows[2].metrics.benchmarkAsOf]).toEqual([1, 1, 0, null, null, '2026-09-25']);
      expect(mockUrls.some((url) => /chart\/CGUS\?period1=0&period2=\d+&interval=1d/.test(url))).toBe(true);
      expect([rows[2].metrics.athBasis, rows[2].metrics.athPrice, rows[2].metrics.high60d, rows[2].metrics.volatility1y]).toEqual(['daily closes since 2025-11-30', 49.98, 49.98, expect.any(Number)]);
      expect((await readdir(join(dir, 'funds'))).sort()).toEqual(['CGCP', 'CGMU', 'CGUS']);
      // ranges.json (price-ranges block, tap mode) from the same chart, no extra request (the counts above): the 300 rising
      // closes from 2025-11-30 to 2026-09-25 cover 1W to 6M, 1Y and longer are null; the highest close of every covered window is the last one
      const ranges = JSON.parse(await readFile(join(dir, 'ranges.json'), 'utf8'));
      expect([ranges.windows, ranges.counts, Object.keys(ranges.ranges)]).toEqual([['1W', '1M', '1Q', '6M', '1Y', '2Y', '3Y', '5Y', '10Y'], { symbols: 3 }, ['CGCP', 'CGMU', 'CGUS']]);
      expect(ranges.ranges.CGUS).toEqual({ asOf: '2026-09-25', close: 49.98, since: '2025-11-30', low: [49.91, 49.67, 49.06, 48.14, null, null, null, null, null], high: [49.98, 49.98, 49.98, 49.98, null, null, null, null, null] });
      const candles = JSON.parse(await readFile(join(dir, 'candles.json'), 'utf8'));
      expect([candles.timeframes, candles.counts, Object.keys(candles.candles)]).toEqual([['D', 'W', 'M', 'Q', 'Y'], { symbols: 3 }, ['CGCP', 'CGMU', 'CGUS']]);
      // one close a calendar day rising 0.01 from 46.99 on 2025-11-30: every candle's low is its first bar and its high and close its last, W starts on Mondays, Y 2024 has no bars, ath is the close of 07-31 and 08-31
      expect(candles.candles.CGUS).toEqual({ asOf: '2026-09-25', close: 49.98, since: '2025-11-30', D: [['2026-09-23', 49.96, 49.96, 49.96], ['2026-09-24', 49.97, 49.97, 49.97], ['2026-09-25', 49.98, 49.98, 49.98]], W: [['2026-09-07', 49.8, 49.86, 49.86], ['2026-09-14', 49.87, 49.93, 49.93], ['2026-09-21', 49.94, 49.98, 49.98]], M: [['2026-07-01', 49.12, 49.42, 49.42], ['2026-08-01', 49.43, 49.73, 49.73], ['2026-09-01', 49.74, 49.98, 49.98]], Q: [['2026-01-01', 47.31, 48.2, 48.2], ['2026-04-01', 48.21, 49.11, 49.11], ['2026-07-01', 49.12, 49.98, 49.98]], Y: [null, ['2025-01-01', 46.99, 47.3, 47.3], ['2026-01-01', 47.31, 49.98, 49.98]], ath: [[49.42, '2026-07-31'], [49.73, '2026-08-31']] });
      const report = await run({ TICKERS: 'CGUS' }, { catalog: ['CGUS', 'CGCP', 'CGMU', 'CGXU'] });
      expect([report.newFunds, report.pendingFunds]).toEqual([[], ['CGXU']]);
      expect(await readFile(summary, 'utf8')).toContain('NEW FUNDS (not published yet): CGXU');
      await expect(run({ TICKERS: 'NOPE' })).rejects.toThrow('TICKERS: NOPE not in');
      expect(await feed()).toHaveLength(4);
    });
  });

  test('a second identical run writes nothing, stamps included', async () => {
    await withFeed({ catalog: ['CGUS', 'CGCP'] }, async ({ run, dir }) => {
      await run({});
      const first = await snapshot(dir);
      expect(first.some(([file]) => file.endsWith('/ranges.json'))).toBe(true); // ranges.json bytes and mtime are in the snapshot
      expect(first.some(([file]) => file.endsWith('/candles.json'))).toBe(true); // and so are those of candles.json
      await Bun.sleep(20);
      await run({});
      expect(await snapshot(dir)).toEqual(first);
    });
  });

  test('two runs on the same source data write zero changes even when Yahoo adjusted closes jitter across a cent boundary', async () => {
    // the issuer history is down on the first publication, so the history pages carry the Yahoo fallback with
    // Adj Close; reruns with SKIP_ISSUER keep refreshing that fallback from Yahoo. SKIP_ISSUER itself swaps the
    // issuer sections of meta.json for the published ones, so only the history pages are compared here.
    await withFeed({ dead: { CGUS: ['history'] } }, async ({ run, dir }) => {
      // Yahoo float32 noise seen live: AAM SPDV 2024-11-12 came back as 31.544998 and 31.545001 a minute apart
      const issuer = globalThis.fetch;
      const jittered = (tail: number[]) => {
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await issuer(input, init);
          if (!String(input).includes('finance/chart')) return response;
          const payload = await response.json();
          const adjclose: number[] = payload.chart.result[0].indicators.adjclose[0].adjclose;
          payload.chart.result[0].indicators.adjclose = [{ adjclose: adjclose.map((value, i) => (i >= adjclose.length - tail.length ? tail[i - adjclose.length + tail.length] : value)) }];
          return Response.json(payload);
        }) as typeof fetch;
      };
      const history = async () => JSON.parse(await readFile(join(dir, 'funds', 'CGUS', 'history', '001.json'), 'utf8'));
      jittered([23.915001, 24.984999, 25.995001]);
      await run({ TICKERS: 'CGUS' });
      expect((await history()).headers).toEqual(['Date', 'Close', 'Adj Close', 'Volume']);
      const pages = async () => snapshot(join(dir, 'funds', 'CGUS', 'history'));
      const first = await pages();
      await Bun.sleep(20); // any rewrite would move the mtime
      jittered([23.914998, 24.985002, 25.994999]);
      await run({ TICKERS: 'CGUS', SKIP_ISSUER: '1' });
      expect(await pages()).toEqual(first);
      // a real change beyond the noise is still written
      jittered([23.9, 24.97, 25.98]);
      await run({ TICKERS: 'CGUS', SKIP_ISSUER: '1' });
      expect((await history()).rows.slice(-3).map((row: any) => row['Adj Close'])).toEqual(['23.9', '24.97', '25.98']);
    });
  });

  test('a failed source keeps the fund exactly as published; N-PORT only replaces strictly older holdings', async () => {
    await withFeed({}, async ({ run, dir, meta }) => {
      await run({ TICKERS: 'CGUS' });
      const files = ['funds/CGUS/meta.json', 'funds/CGUS/holdings/001.json', 'funds/CGUS/history/001.json', 'index.json', 'ranges.json', 'candles.json'];
      const read = () => Promise.all(files.map((file) => readFile(join(dir, file), 'utf8')));
      const before = await read();
      const outage = await run({ TICKERS: 'CGUS' }, { dead: { CGUS: ['facts'] } });
      expect(outage.failed).toEqual(['CGUS']); expect(outage.exitCode).toBe(1);
      expect(await read()).toEqual(before);
      // an N-PORT report not newer than the published holdings never replaces them
      const stale = await run({ TICKERS: 'CGUS', EDGAR_FALLBACK: '1' }, { dead: { CGUS: ['holdings'] }, nport: { repPdDate: '2026-06-30' } });
      expect(stale.failed).toEqual(['CGUS']);
      expect((await meta('CGUS')).holdings).toMatchObject({ source: 'Capital Group daily holdings XLSX', asOfDate: '2026-09-24' });
      expect(await read()).toEqual(before);
    });
    await withFeed({ holdingsDate: '6/1/2026' }, async ({ run, meta, dir }) => {
      await run({ TICKERS: 'CGUS' });
      const report = await run({ TICKERS: 'CGUS', EDGAR_FALLBACK: '1' }, { dead: { CGUS: ['holdings'] }, nport: { repPdDate: '2026-08-31' } });
      expect(report.failed).toEqual([]);
      const stored = await meta('CGUS');
      expect(stored.holdings.source).toContain('SEC EDGAR Form N-PORT-P'); expect(stored.holdings.asOfDate).toBe('2026-08-31');
      const sheet = JSON.parse(await readFile(join(dir, 'funds', 'CGUS', 'holdings', '001.json'), 'utf8'));
      expect(sheet.headers).toEqual(['Name', 'Ticker', 'Identifier', 'Weight', 'Market Value', 'Shares Held', 'Asset Category']);
      expect(sheet.rows.map((row: any) => [row.Ticker, row.Weight, row['Market Value']])).toEqual([['AAPL', '45', '1000'], ['MSFT', '30', '700'], ['-', '20', '']]);
    });
  });
});

describe('pipeline 2', () => {
  test('issuer facts never go backward: an older fund page keeps the published AUM, SEC yield and returns, a newer one wins', async () => {
    await withFeed({}, async ({ run, dir, meta }) => {
      await run({ TICKERS: 'CGUS' });
      const read = () => Promise.all(['funds/CGUS/meta.json', 'index.json'].map((file) => readFile(join(dir, file), 'utf8')));
      const before = await read();
      // a weeks-old prerender: every dated fact is older than the published one and carries other numbers
      const oldReturns = { asOfDate: '7/31/26', navMonth1: '1.5', navYtdMonthly: '10.1', navYear1: '15.2', navYear3: '20.3', navYear5: null, navYear10: null, navLifetime: '9.4' };
      const stale = await run({ TICKERS: 'CGUS' }, {
        facts: { CGUS: { assets: '9000', secYield: '0.5', returns: oldReturns } },
        factDates: { CGUS: { assets: '9/10/26', yield: '7/31/26', quarter: '6/30/26' } },
      });
      expect(stale.failed).toEqual([]);
      expect(await read()).toEqual(before);
      await run({ TICKERS: 'CGUS' }, { facts: { CGUS: { assets: '12000' } }, factDates: { CGUS: { assets: '9/25/26' } } });
      expect((await meta('CGUS')).aum).toMatchObject({ value: 12_000_000_000, asOfDate: 'Sep 25 2026' });
    });
  });

  test('holdings that fail the guard keep the fund exactly as published and report it failed', async () => {
    await withFeed({}, async ({ run, dir }) => {
      await run({ TICKERS: 'CGUS' });
      const before = await snapshot(dir);
      // the issuer leaves "--" in two of three weight cells: the parser drops those rows, the sheet shrinks to one row
      const broken = HOLDINGS_ROWS.map((row, index) => (index === 1 ? row : [...row.slice(0, 7), '--']));
      const good = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes('/download/daily-holdings') ? new Response(new Uint8Array(holdingsWorkbook('CGUS', broken))) : good(input, init))) as unknown as typeof fetch;
      const report = await run({ TICKERS: 'CGUS' });
      expect(report.failed).toEqual(['CGUS']); expect(report.exitCode).toBe(1);
      expect(await snapshot(dir)).toEqual(before);
    });
  });

  test('a closed fund is never fetched or reported failed: its files stay as published, its index row says closed, a rerun writes nothing', async () => {
    const entry = { ticker: 'CGCP', closed: '2026-10-01', source: 'https://www.sec.gov/Archives/edgar/data/1/notice.htm' };
    expect(() => closedFund([{ ...entry, closed: 'soon' }], 'CGCP')).toThrow('CLOSED_FUNDS');
    expect(closedFund([entry], 'cgcp')).toEqual(entry);
    await withFeed({ catalog: ['CGUS', 'CGCP', 'CGMU'] }, async ({ run, dir, row }) => {
      await run({});
      const fundFiles = async () => (await snapshot(dir)).filter(([path]) => path.includes('/funds/CGCP/'));
      const first = await fundFiles();
      const firstRow = await row('CGCP');
      const calls: string[] = [];
      const broken = HOLDINGS_ROWS.map((cells, index) => (index === 1 ? [...cells.slice(0, 7), '0.1'] : cells)); // weights add up to 16: the guard would reject them
      const install = (catalog: string[]) => {
        const good = globalThis.fetch;
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input); calls.push(url);
          if (url.endsWith('exchange-traded-funds.html')) return new Response(catalog.map((ticker) => `<a href="/advisor/investments/exchange-traded-funds/details/${ticker.toLowerCase()}">${ticker}</a>`).join(''));
          return url.includes('/download/daily-holdings') && /cgcp/i.test(url) ? new Response(new Uint8Array(holdingsWorkbook('CGCP', broken))) : good(input, init);
        }) as unknown as typeof fetch;
      };
      install(['CGUS', 'CGCP', 'CGMU']);
      CLOSED_FUNDS.push(entry);
      try {
        const report = await run({ TICKERS: 'CGCP' });
        expect(calls.filter((url) => /cgcp/i.test(url))).toEqual([]);
        expect([report.failed, report.skipped, report.selected, report.exitCode]).toEqual([[], [], [], 0]);
        expect(await fundFiles()).toEqual(first);
        const rows = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).funds;
        expect(rows.map((fund: any) => fund.ticker)).toEqual(['CGCP', 'CGMU', 'CGUS']);
        expect(rows.filter((fund: any) => fund.status === 'closed')).toHaveLength(1);
        expect(await row('CGCP')).toEqual({ ...firstRow, status: 'closed', closedDate: '2026-10-01', closedSource: entry.source, dataFile: './funds/CGCP/meta.json' });
        const closed = await snapshot(dir);
        await Bun.sleep(20); // any rewrite would move the mtime
        install(['CGUS', 'CGMU']); // the live catalog drops the closed fund: its row and files stay, TICKERS still accepts it
        expect((await run({ TICKERS: 'CGCP' })).exitCode).toBe(0);
        expect(await snapshot(dir)).toEqual(closed);
        const full = await run({}); // a full rerun refreshes the open funds with the same data: zero diff
        expect([full.selected, full.failed, full.exitCode]).toEqual([['CGMU', 'CGUS'], [], 0]);
        expect(await snapshot(dir)).toEqual(closed);
        expect(calls.filter((url) => /cgcp/i.test(url))).toEqual([]);
      } finally {
        CLOSED_FUNDS.splice(CLOSED_FUNDS.indexOf(entry), 1);
      }
    });
  });

  test('history is never replaced by a different source or truncated', async () => {
    await withFeed({ historyDays: 900 }, async ({ run, meta, dir }) => {
      await run({ TICKERS: 'CGUS' });
      const before = await readFile(join(dir, 'funds', 'CGUS', 'history', '001.json'), 'utf8');
      const report = await run({ TICKERS: 'CGUS', HISTORY_RANGE: '5y' }, { dead: { CGUS: ['history'] }, yahooDays: 300 });
      expect(report.failed).toEqual(['CGUS']);
      expect(await readFile(join(dir, 'funds', 'CGUS', 'history', '001.json'), 'utf8')).toBe(before);
      const stored = await meta('CGUS');
      expect(stored.history.totalRows).toBe(900); expect(stored.history.source).toContain('capitalgroup.com daily price API');
    });
    await withFeed({ dead: { CGUS: ['history'] }, yahooDays: 900 }, async ({ run, meta }) => {
      await run({ TICKERS: 'CGUS' }); // no previous state: the Yahoo fallback is used
      expect((await meta('CGUS')).history.totalRows).toBe(900);
      await run({ TICKERS: 'CGUS', SKIP_ISSUER: '1', HISTORY_RANGE: '2y' }, { yahooDays: 300 }); // shorter window merges older rows back
      expect((await meta('CGUS')).history.totalRows).toBe(900);
    });
    await withFeed({ historyDays: 50 }, async ({ run, meta, dir }) => {
      await run({ TICKERS: 'CGUS' });
      await run({ TICKERS: 'CGUS', SKIP_ISSUER: '1' }, { yahooDays: 300 }); // official NAV rows are not replaced by Yahoo closes
      expect((await meta('CGUS')).history.totalRows).toBe(50);
      expect(JSON.parse(await readFile(join(dir, 'funds', 'CGUS', 'history', '001.json'), 'utf8')).headers).toEqual(['Date', 'NAV', 'Market Price', 'Premium/Discount']);
    });
  });
});

describe('pipeline 3', () => {
  test('retention helpers and writes: real zero is kept, writes are atomic, stale pages go last', async () => {
    expect(retainUnavailable({ yields: { secYield: null, dividendYield: 0 }, name: '—' }, { yields: { secYield: 3, dividendYield: 4 }, name: 'Fund' })).toEqual({ yields: { secYield: 3, dividendYield: 0 }, name: 'Fund' });
    expect(samePublishedContent(JSON.stringify({ generatedAt: 'old', source: { catalogReadAt: 'old', value: 0 } }), { generatedAt: 'new', source: { catalogReadAt: 'new', value: 0 } })).toBe(true);
    const dir = await mkdtemp(join(tmpdir(), 'cg-pages-'));
    try {
      const url = new URL(`file://${dir}/`); const rows = [{ Name: 'a' }, { Name: 'b' }, { Name: 'c' }];
      const manifest = await writePages(url, 'CGUS', 'holdings', ['Name'], rows, 2);
      expect(manifest.pages).toEqual(['holdings/001.json', 'holdings/002.json']); expect(manifest.totalRows).toBe(3);
      const before = await readFile(join(dir, 'holdings/001.json'), 'utf8');
      await writePages(url, 'CGUS', 'holdings', ['Name'], rows, 2);
      expect(await readFile(join(dir, 'holdings/001.json'), 'utf8')).toBe(before);
      const shrunk = await writePages(url, 'CGUS', 'holdings', ['Name'], [{ Name: 'a' }], 2);
      expect((await readdir(join(dir, 'holdings'))).sort()).toEqual(['001.json', '002.json']);
      await removeStalePages(url, 'holdings', new Set(shrunk.pages));
      expect((await readdir(join(dir, 'holdings'))).sort()).toEqual(['001.json']);
      const file = new URL(`file://${dir}/x/a.json`);
      await writeFileAtomic(file, '{"a":1}\n');
      expect(await writeIfChanged(file, { a: 1 })).toBe(false); expect(await writeIfChanged(file, { a: 2 })).toBe(true);
      await expect(writeFileAtomic(new URL(`file://${dir}/x/a.json/nested.json`), 'z')).rejects.toBeDefined();
      expect(JSON.parse(await readFile(join(dir, 'x', 'a.json'), 'utf8'))).toEqual({ a: 2 });
      expect((await readdir(join(dir, 'x'))).sort()).toEqual(['a.json']);
    } finally { await rm(dir, { recursive: true, force: true }); }
    await withFeed({ historyDays: 5 }, async ({ run, dir: feed }) => {
      await run({ TICKERS: 'CGUS', HISTORY_PAGE_SIZE: '2' });
      const historyDir = join(feed, 'funds', 'CGUS', 'history');
      expect((await readdir(historyDir)).sort()).toEqual(['001.json', '002.json', '003.json']);
      await rm(join(feed, 'funds', 'CGUS', 'meta.json'));
      await mkdir(join(feed, 'funds', 'CGUS', 'meta.json', 'blocker'), { recursive: true }); // meta.json cannot be written
      expect((await run({ TICKERS: 'CGUS', HISTORY_PAGE_SIZE: '5' })).failed).toEqual(['CGUS']);
      expect((await readdir(historyDir)).sort()).toEqual(['001.json', '002.json', '003.json']); // stale pages survive
      await rm(join(feed, 'funds', 'CGUS', 'meta.json'), { recursive: true, force: true });
      await run({ TICKERS: 'CGUS', HISTORY_PAGE_SIZE: '5' });
      expect((await readdir(historyDir)).sort()).toEqual(['001.json']);
    });
  });

  test('batch cursor: moves after an all-failing batch, follows queue order, wraps, ignores TICKERS runs and filtered-out funds', async () => {
    await withFeed({ catalog: ['CGCP', 'CGMU', 'CGUS', 'CGXU'], dead: { ALL: ['facts', 'holdings', 'history', 'yahoo'] } }, async ({ run, dir }) => {
      const report = await run({ MAX_FETCHES: '2' });
      expect(report.failed.sort()).toEqual(['CGCP', 'CGMU']);
      expect((await readCursorScopes()).all).toBe('CGMU');
      const concurrent = await run({ MAX_FETCHES: '2', CONCURRENCY: '2' });
      expect(concurrent.selected).toEqual(['CGUS', 'CGXU']);
      expect((await readCursorScopes()).all).toBe('CGXU'); // furthest started fund in queue order, not the last to finish
      // a TICKERS run never reads, writes or deletes the cursor: update-state.json stays byte-identical
      const stateBefore = await readFile(join(dir, 'update-state.json'), 'utf8');
      expect((await run({ TICKERS: 'CGMU', MAX_FETCHES: '1' })).selected).toEqual(['CGMU']);
      expect(await readFile(join(dir, 'update-state.json'), 'utf8')).toBe(stateBefore);
      await run({ TICKERS: 'CGMU' });
      expect(await readFile(join(dir, 'update-state.json'), 'utf8')).toBe(stateBefore);
      await run({}); // an unfiltered full pass resets it
      expect((await readCursorScopes()).all).toBeUndefined();
      await writeCursorScope('all', 'CGCP');
      expect((await readCursorScopes()).all).toBe('CGCP');
    });
    await withFeed({ catalog: ['CGCP', 'CGMU', 'CGUS'] }, async ({ run, row }) => {
      await run({});
      expect((await row('CGUS')).aumValue).toBeGreaterThan(1e9);
      expect((await run({ MAX_FETCHES: '2' })).selected).toEqual(['CGCP', 'CGMU']);
      expect((await run({ MAX_FETCHES: '2' })).selected).toEqual(['CGUS', 'CGCP']); // wraps instead of a short last batch
      expect((await run({ MAX_FETCHES: '2', AUM: '999T:' })).selected).toEqual([]); // nothing can pass the filter, nothing is requested
    });
  });

  test('a soft deadline stops taking new funds, still writes the index and moves the cursor by started funds only', async () => {
    expect(RUN_SOFT_DEADLINE_MS).toBe(25 * 60_000);
    await withFeed({ catalog: ['CGCP', 'CGMU', 'CGUS'] }, async ({ run, dir }) => {
      let clock = 0;
      const lines: string[] = [];
      const silent = console.log;
      console.log = (line: unknown) => { lines.push(String(line)); };
      const report = await run({ MAX_FETCHES: '3' }, undefined, { deadlineMs: 5_000, now: () => { clock += 4_000; return clock; } }).finally(() => { console.log = silent; });
      expect(report.deadlineReached).toBe(true); expect(report.updated.length).toBeLessThan(3);
      // The deadline note comes after every fund line, right before the two [ done ] lines.
      const deadline = lines.findIndex((line) => line.startsWith('[ deadline  ]'));
      expect(deadline).toBeGreaterThan(-1);
      expect(lines.slice(deadline + 1, deadline + 3).every((line) => line.startsWith('[ done      ]'))).toBe(true);
      expect(JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).funds).toHaveLength(3);
      expect((await readCursorScopes()).all).toBe(report.selected[report.updated.length + report.failed.length + report.skipped.length - 1]);
    });
  });

  test('offline CLI: ticker bound keeps unrequested rows, repeat run is unchanged, failures keep files, bad controls fail before any write', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cg-cli-'));
    try {
      await mkdir(join(dir, 'scripts'), { recursive: true });
      await cp(new URL('update-data.ts', pathToFileURL(__filename).href), join(dir, 'scripts/update-data.ts'));
      await cp(new URL('update-data.config.json', pathToFileURL(__filename).href), join(dir, 'scripts/update-data.config.json'));
      await mkdir(join(dir, 'api/capital-group/funds/KEEP'), { recursive: true });
      const unrelated = { ticker: 'KEEP', name: 'Existing published sentinel', holdings: 0, history: 0, dataFile: './funds/KEEP/meta.json' };
      await writeFile(join(dir, 'api/capital-group/funds/KEEP/meta.json'), JSON.stringify(unrelated));
      await writeFile(join(dir, 'api/capital-group/index.json'), JSON.stringify({ funds: [unrelated] }));
      await writeFile(join(dir, 'holdings.xlsx'), holdingsWorkbook('CGUS', HOLDINGS_ROWS));
      await writeFile(join(dir, 'prices.json'), JSON.stringify(pricesSample()));
      await writeFile(join(dir, 'distributions.json'), JSON.stringify(distributionsSample));
      await writeFile(join(dir, 'facts.html'), flightHtml(factsSample()));
      await writeFile(join(dir, 'preload.ts'), `
globalThis.fetch = async (input) => {
 const url = String(input);
 if (process.env.MOCK_FAIL) throw new Error('offline simulated provider failure');
 const file = (name) => Bun.file(new URL('./' + name, import.meta.url));
 if (url.endsWith('exchange-traded-funds.html')) return new Response('<a href="/advisor/investments/exchange-traded-funds/details/cgus">CGUS</a><a href="/advisor/investments/exchange-traded-funds/details/cgcp">CGCP</a>');
 if (url.includes('/details/cgus')) return new Response(await file('facts.html').text());
 if (url.includes('/CGUS/download/')) return new Response(await file('holdings.xlsx').arrayBuffer());
 if (url.includes('/CGUS/historical-distributions')) return new Response(await file('distributions.json').text());
 if (url.includes('/CGUS/premium-discount-details')) return new Response(await file('prices.json').text());
 throw new Error('Unexpected request outside CGUS: ' + url);
};`);
      const run = async (extra: Record<string, string> = {}) => {
        const env = { PATH: process.env.PATH!, TZ: 'UTC', TICKERS: 'CGUS', REQUEST_SLEEP: '0', MAX_RETRIES: '1', VERBOSE: '1', ...extra };
        const child = Bun.spawn([process.execPath, '--preload', './preload.ts', 'scripts/update-data.ts'], { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' });
        const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        return { out, err, code };
      };
      const first = await run(); if (first.code) throw new Error(first.out + first.err);
      expect(first.out).not.toContain('test@invalid.test'); // SEC_UA is redacted in logs
      const indexPath = join(dir, 'api/capital-group/index.json'), metaPath = join(dir, 'api/capital-group/funds/CGUS/meta.json');
      const index = JSON.parse(await readFile(indexPath, 'utf8'));
      expect(index.funds.map((f: { ticker: string }) => f.ticker)).toEqual(['CGCP', 'CGUS', 'KEEP']);
      expect(index.funds[0]).toMatchObject({ ticker: 'CGCP', dataFile: null, holdings: 0 }); // listed by the catalog, not requested
      expect(index.funds[2]).toEqual(unrelated);
      const before = await readFile(metaPath, 'utf8'), indexBefore = await readFile(indexPath, 'utf8');
      expect(JSON.parse(before).holdings.totalRows).toBe(3);
      const unchanged = async () => { expect(await readFile(metaPath, 'utf8')).toBe(before); expect(await readFile(indexPath, 'utf8')).toBe(indexBefore); };
      expect((await run()).code).toBe(0); await unchanged();
      expect((await run({ AUM: '999T:' })).code).toBe(0); await unchanged();
      expect((await run({ SKIP_ISSUER: '1', SKIP_YAHOO: '1', EDGAR_FALLBACK: '0' })).code).toBe(1); await unchanged(); // every source down: fund kept
      for (const bad of <Array<Record<string, string>>>[{ MAX_RETRIES: '0' }, { CONCURRENCY: 'many' }, { HISTORY_RANGE: 'forever' }, { MOCK_FAIL: '1', SKIP_YAHOO: 'maybe' }]) {
        const rejected = await run(bad); expect(rejected.code).toBe(1); expect(rejected.err).toMatch(/MAX_RETRIES|CONCURRENCY|HISTORY_RANGE|SKIP_YAHOO/);
      }
      await unchanged();
    } finally { await rm(dir, { recursive: true, force: true }); }
  }, 60000);
});

describe('pipeline 4', () => {
  test('a HISTORY_RANGE run after a full run keeps the older history and writes nothing (Q25)', async () => {
    // the issuer history is down on the first publication, so the Yahoo chart is the history source (later runs skip the
    // issuer pages); a 1-year window is the tail of the full series
    await withFeed({ dead: { CGUS: ['history'] }, yahooDays: 900 }, async ({ run, dir, meta }) => {
      await run({ TICKERS: 'CGUS' });
      await run({ TICKERS: 'CGUS', SKIP_ISSUER: '1' });
      expect((await meta('CGUS')).history.totalRows).toBe(900);
      const first = await snapshot(dir);
      await Bun.sleep(20); // any rewrite would move the mtime
      await run({ TICKERS: 'CGUS', SKIP_ISSUER: '1', HISTORY_RANGE: '1y' }, { yahooDays: 300 });
      expect(await snapshot(dir)).toEqual(first);
      // a truncated default-range (`max`) answer never shrinks the history either (Yahoo served 2 bars for Franklin DVAL and USFI on 2026-10-29):
      // one that joins the published days keeps them all, one that does not join keeps the fund as published
      await run({ TICKERS: 'CGUS', SKIP_ISSUER: '1' }, { yahooDays: 2 });
      expect(await snapshot(dir)).toEqual(first);
      await run({ TICKERS: 'CGUS', SKIP_ISSUER: '1' }, { yahooDays: 1, yahooLaterDays: 60 });
      expect((await meta('CGUS')).history.totalRows).toBe(900);
    });
  });

  test('a relaxed guard still keeps numeric published weights from an N-PORT sheet without weights (Q24)', async () => {
    await withFeed({ holdingsDate: '6/1/2026' }, async ({ run, dir }) => {
      await run({ TICKERS: 'CGUS' });
      const before = await snapshot(dir);
      HOLDINGS_GUARD_RELAX.CGUS = ['numeric', 'sum'];
      try {
        const report = await run({ TICKERS: 'CGUS', EDGAR_FALLBACK: '1' }, { dead: { CGUS: ['holdings'] }, nport: { repPdDate: '2026-08-31', noWeights: true } });
        expect([report.failed, report.exitCode]).toEqual([['CGUS'], 1]);
      } finally {
        delete HOLDINGS_GUARD_RELAX.CGUS;
      }
      expect(await snapshot(dir)).toEqual(before);
      expect(holdingsWeightCount(['Name', 'Weight'], [['A', '-'], ['B', '2']])).toBe(1);
    });
  });

  test('TICKERS outside the live catalog stops the run before any fund request; a stale catalog-only row is dropped (Q27)', async () => {
    await withFeed({ catalog: ['CGUS'] }, async ({ run, dir }) => {
      await run({});
      const index = JSON.parse(await readFile(join(dir, 'index.json'), 'utf8'));
      const stale = { ...index.funds[0], ticker: 'NOPE', name: 'NOPE', dataFile: null, holdings: 0, history: 0 };
      await writeFile(join(dir, 'index.json'), JSON.stringify({ ...index, funds: [...index.funds, stale] }));
      const before = await snapshot(dir);
      mockUrls.length = 0;
      await expect(run({ TICKERS: 'NOPE' })).rejects.toThrow('TICKERS: NOPE not in the Capital Group catalog or published feed; nothing was fetched or written');
      expect(mockUrls.filter((url) => !url.endsWith('exchange-traded-funds.html'))).toEqual([]);
      expect(await snapshot(dir)).toEqual(before);
      await run({});
      expect(JSON.parse(await readFile(join(dir, 'index.json'), 'utf8')).funds.map((fund: any) => fund.ticker)).toEqual(['CGUS']);
    });
  });

  test('a just-launched fund without issuer history is published, an older one with published history still fails', async () => {
    // CGBI and CGMI (launched 2026-11-17) failed every run on 2026-11-20: the issuer had no NAV history for them yet
    const ago = (days: number) => { const d = new Date(Date.now() - days * 86_400_000); return `${d.getUTCMonth() + 1}/${d.getUTCDate()}/${d.getUTCFullYear()}`; };
    const young = { catalog: ['CGUS'], facts: { CGUS: { inception: ago(3) } }, dead: { CGUS: ['history', 'yahoo'] } };
    await withFeed(young, async ({ run, meta }) => {
      await run({});
      expect((await run({})).failed).toEqual([]);
      expect((await meta('CGUS')).holdings.totalRows).toBeGreaterThan(0);
      expect(tooNewForHistory(ago(3), new Date().toISOString().slice(0, 10), 0)).toBe(true);
      expect(tooNewForHistory(ago(90), new Date().toISOString().slice(0, 10), 0)).toBe(false);
      expect(tooNewForHistory(ago(3), new Date().toISOString().slice(0, 10), 5)).toBe(false);
      const report = await run({}, { ...young, facts: { CGUS: { inception: ago(90) } } });
      expect([report.failed, report.exitCode]).toEqual([['CGUS'], 1]);
    });
    // the Yahoo bars of the first runs are not official history: the next run still does not fail
    const yahoo = { ...young, dead: { CGUS: ['history'] } };
    await withFeed(yahoo, async ({ run, meta }) => {
      await run({});
      expect((await meta('CGUS')).history.totalRows).toBeGreaterThan(0);
      expect((await run({})).failed).toEqual([]);
    });
  });

  test('NEW FUNDS announces a fund on its first successful publish, a failed new fund as not published yet (Q28)', async () => {
    await withFeed({ catalog: ['CGUS'] }, async ({ run, dir }) => {
      await run({});
      process.env.GITHUB_STEP_SUMMARY = join(dir, '..', `${dir.split('/').pop()}-summary.md`);
      const lines: string[] = [];
      console.log = (line: unknown) => { if (/^NEW FUNDS/.test(String(line))) lines.push(String(line)); };
      const grown = { catalog: ['CGUS', 'CGCP', 'CGMU'], dead: { CGMU: ['facts', 'holdings', 'history', 'yahoo'] } };
      try {
        await run({}, grown);
        expect(lines).toEqual(['NEW FUNDS: CGCP', 'NEW FUNDS (not published yet): CGMU']);
        expect(await readFile(process.env.GITHUB_STEP_SUMMARY, 'utf8')).toContain('### NEW FUNDS\n\nNEW FUNDS: CGCP\nNEW FUNDS (not published yet): CGMU\n');
        lines.length = 0;
        await run({}, grown);
        expect(lines).toEqual([]);
        await run({}, { catalog: grown.catalog });
        expect(lines).toEqual(['NEW FUNDS: CGMU']);
      } finally {
        await rm(process.env.GITHUB_STEP_SUMMARY, { force: true });
      }
    });
  });
});

describe('pipeline 5', () => {
  test('a chart that does not join is asked once more from the last published day minus 10 days: not joined twice keeps the history and does not fail the fund', async () => {
    // the issuer history is down, so the Yahoo chart is the history source (as in the Q25 test)
    await withFeed({ dead: { CGUS: ['history'] }, yahooDays: 900 }, async ({ run, dir }) => {
      await run({ TICKERS: 'CGUS' });
      await run({ TICKERS: 'CGUS', SKIP_ISSUER: '1' });
      const historyPath = join(dir, 'funds/CGUS/history/001.json');
      const published = await readFile(historyPath, 'utf8');
      const warned: string[] = [];
      console.warn = (...args: unknown[]) => { warned.push(args.join(' ')); };
      mockUrls.length = 0;
      // Yahoo answers ONE bar 13 days after the last published day, the retry too: no overlap twice
      const report = await run({ TICKERS: 'CGUS', SKIP_ISSUER: '1' }, { dead: { CGUS: ['history'] }, yahooDays: 1, yahooLaterDays: 13 });
      expect([report.failed, report.exitCode]).toEqual([[], 0]);
      expect(await readFile(historyPath, 'utf8')).toBe(published);
      const from = Date.parse('2026-09-15T00:00:00Z') / 1000; // last published day Sep 25 minus 10 days
      expect(mockUrls.some((url) => url.includes('/chart/CGUS?') && url.includes(`period1=${from}&`))).toBe(true);
      const lines = warned.filter((line) => line.startsWith('[ chart     ] CGUS:'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('kept the published history');
    });
  });
});

// ---------------------------------------------------------------------------
// network: pacing, timeout, bounded retries, real parallelism, request URLs (all mocked, no sockets)
// ---------------------------------------------------------------------------

describe('network', () => {
  test('request queue keeps order and rejections; lane gates space callers on virtual time and never poison their queue', async () => {
    const enqueueRequest = createRequestQueue(); const order: number[] = [];
    const one = enqueueRequest(async () => { order.push(1); return 42; });
    const bad = enqueueRequest(async () => { order.push(2); throw new Error('expected'); });
    const three = enqueueRequest(async () => { order.push(3); return 'ok'; });
    expect(await one).toBe(42); await expect(bad).rejects.toThrow('expected'); expect(await three).toBe('ok'); expect(order).toEqual([1, 2, 3]);
    // simultaneous callers are spaced by the gate and never catch up after a late timer
    let now = 0; const waits: number[] = [], starts: number[] = [];
    const gate = createRequestGate(100, { now: () => now, sleep: async (ms) => { waits.push(ms); now += ms + (waits.length === 1 ? 250 : 0); } });
    await Promise.all(Array.from({ length: 4 }, async () => { await gate(); starts.push(now); }));
    expect(starts).toEqual([0, 350, 450, 550]); expect(waits).toEqual([100, 100, 100]);
    // early timers are rechecked, zero sleep is immediate, independent gates share no tail
    now = 0; let sleeps = 0;
    const early = createRequestGate(100, { now: () => now, sleep: async (ms) => { now += ++sleeps === 1 ? ms - 10 : ms; } });
    await early(); await early(); expect(now).toBe(100); expect(sleeps).toBe(2);
    const zero = createRequestGate(0, { now: () => now, sleep: async () => { throw new Error('unexpected sleep'); } });
    await zero(); await zero();
    let release!: () => void;
    const blocked = createRequestGate(100, { now: () => now, sleep: async (ms) => { await new Promise<void>((r) => { release = r; }); now += ms; } });
    await blocked(); const pending = blocked();
    await Promise.resolve(); await zero(); // another lane does not join the blocked lane's queue
    release(); await pending;
    // a failed timer does not poison its own lane
    now = 0; let fail = true;
    const flaky = createRequestGate(100, { now: () => now, sleep: async (ms) => { if (fail) { fail = false; throw new Error('timer failure'); } now += ms; } });
    await flaky(); await expect(flaky()).rejects.toThrow('timer failure'); await flaky(); expect(now).toBe(100);
  });

  test('the timeout covers headers and the body; retries are bounded and non-retryable errors are not retried', async () => {
    const realTimeout = AbortSignal.timeout; const asked: number[] = [];
    AbortSignal.timeout = ((ms: number) => { asked.push(ms); return realTimeout.call(AbortSignal, 30); }) as typeof AbortSignal.timeout;
    try {
      globalThis.fetch = (async (_url: string, init: RequestInit) => new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))) as unknown as typeof fetch;
      await expect(fetchWithRetry('https://example.invalid/headers', 'stuck headers', {}, 0)).rejects.toThrow('network error');
      expect(asked).toEqual([45_000]);
      globalThis.fetch = (async (_url: string, init: RequestInit) => new Response(new ReadableStream({ start(controller) { init.signal!.addEventListener('abort', () => controller.error(init.signal!.reason)); } }))) as unknown as typeof fetch;
      const response = await fetchWithRetry('https://example.invalid/body', 'stuck body', {}, 0);
      expect(asked).toEqual([45_000, 45_000]);
      await expect(response.text()).rejects.toBeDefined();
    } finally { AbortSignal.timeout = realTimeout; }
    let attempts = 0;
    globalThis.fetch = (async () => { attempts++; return new Response('x', { status: 503 }); }) as unknown as typeof fetch;
    await expect(fetchWithRetry('https://example.invalid/a', 'retry sample', {}, 1)).rejects.toThrow('HTTP 503');
    expect(attempts).toBe(2);
    attempts = 0;
    globalThis.fetch = (async () => { attempts++; return new Response('x', { status: 404 }); }) as unknown as typeof fetch;
    await expect(fetchWithRetry('https://example.invalid/b', 'terminal sample', {}, 2)).rejects.toThrow('HTTP 404');
    expect(attempts).toBe(1);
  });

  test('in-flight requests peak at 1 with one worker lane and at N with N lanes; a failing lane never stalls the others', async () => {
    for (const lanes of [1, 3, 15]) {
      let active = 0, peak = 0, served = 0;
      globalThis.fetch = (async () => { peak = Math.max(peak, ++active); await Bun.sleep(40); active--; served++; return new Response('ok'); }) as unknown as typeof fetch;
      const funds = Array.from({ length: 15 }, (_, i) => i);
      await Promise.all(Array.from({ length: lanes }, () => withRequestLane(10, async () => {
        while (funds.length) {
          funds.shift();
          for (let request = 0; request < 2; request++) expect(await (await fetchWithRetry('https://example.invalid/x', 'pacing sample', {}, 0)).text()).toBe('ok');
        }
      })));
      expect(served).toBe(30); expect(peak).toBe(lanes);
    }
    const events: string[] = [];
    globalThis.fetch = (async (input: string) => {
      const lane = new URL(String(input)).pathname.slice(1);
      events.push(lane);
      return new Response('sample', { status: lane === 'retry' && events.filter((e) => e === 'retry').length === 1 ? 429 : lane === 'terminal' ? 404 : 200 });
    }) as unknown as typeof fetch;
    await Promise.all([
      withRequestLane(10, async () => { expect((await fetchWithRetry('https://example.invalid/retry', 'retry sample', {}, 1)).status).toBe(200); }),
      withRequestLane(10, async () => {
        await expect(fetchWithRetry('https://example.invalid/terminal', 'terminal sample', {}, 2)).rejects.toThrow('HTTP 404');
        await fetchWithRetry('https://example.invalid/healthy', 'healthy sample', {}, 0);
      }),
    ]);
    expect(events.filter((e) => e === 'terminal')).toHaveLength(1); expect(events.filter((e) => e === 'retry')).toHaveLength(2);
    expect(events.indexOf('healthy')).toBeLessThan(events.lastIndexOf('retry')); // the retry backoff stays in its own lane
  });

  test('HISTORY_RANGE reaches the Yahoo request as explicit period1/period2, never as range=', async () => {
    const yahoo = async (range: string): Promise<URL> => {
      let url: URL | undefined;
      await withFeed({ dead: { CGUS: ['history'] } }, async ({ run }) => { // Yahoo is the history source when the issuer API is down
        await run({ TICKERS: 'CGUS', HISTORY_RANGE: range });
        url = mockUrls.map((u) => new URL(u)).find((u) => u.href.includes('finance/chart'));
      });
      return url!;
    };
    const five = await yahoo('5y'); const max = await yahoo('max');
    for (const url of [five, max]) { expect(url.searchParams.has('range')).toBe(false); expect(url.searchParams.has('period1')).toBe(true); expect(url.searchParams.get('interval')).toBe('1d'); }
    const period2 = Number(five.searchParams.get('period2')), period1 = Number(five.searchParams.get('period1'));
    expect(period2).toBeGreaterThan(Date.UTC(2026, 0, 1) / 1000);
    expect(period2 - period1).toBeGreaterThan(5 * 365 * 86_400 - 60); expect(period2 - period1).toBeLessThan(5 * 366 * 86_400);
    expect(max.searchParams.get('period1')).toBe('0'); expect(Number(max.searchParams.get('period2'))).toBeGreaterThan(period1);
  });

  test('concurrent workers share one SEC fund-ticker request', async () => {
    const restore = installIssuerMock({ secDelayMs: 30 });
    try {
      resetSecState();
      const config = readConfig({ REQUEST_SLEEP: '0' });
      const maps = await Promise.all([loadFundTickerTable(config), loadFundTickerTable(config), loadFundTickerTable(config)]);
      expect(mockCounts.get('company_tickers_mf')).toBe(1); expect(maps[0]).toBe(maps[2]);
    } finally { restore(); resetSecState(); }
  });
});
