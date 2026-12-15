import { describe, it, expect } from 'vitest';
import {
  readReportConfig, writeReportConfig, isReportConfigured, isReportDue, localDay,
  readReportLog, appendReportLog, computeReportMetrics, formatReportTime,
  isRetryableFailure, pendingRetry, retryDelayMs,
  REPORT_LOG_LIMIT, DAILY_REPORT_KEY, DAILY_REPORT_LOG_KEY, type ReportDelivery,
} from './dailyReport';
import { mergeSettings } from './settingsMerge';
import { emptyQuery, newCondition, newGroup, type SavedSearch } from './search';
import { writeTileOrder } from './dashboardTiles';
import { saveRatioTile } from './ratioTiles';

const at = (h: number, m = 0) => new Date(2026, 9, 28, h, m).getTime();

const cfg = (over: Record<string, unknown> = {}) =>
  readReportConfig(writeReportConfig({}, {
    enabled: true, time: '08:00', webhookUrl: 'https://example.com/hook', webhookSecret: '', ...over,
  }, 1));

describe('config', () => {
  it('round-trips and drops a bad time', () => {
    const c = readReportConfig(writeReportConfig({}, {
      enabled: true, time: '25:00', webhookUrl: ' https://x.com/h ', webhookSecret: '',
    }, 5));
    expect(c).toEqual({ enabled: true, time: '08:00', webhookUrl: 'https://x.com/h', webhookSecret: '', at: 5 });
  });

  it('is configured only when on and with a valid channel', () => {
    expect(isReportConfigured(cfg())).toBe(true);
    expect(isReportConfigured(cfg({ enabled: false }))).toBe(false);
    expect(isReportConfigured(cfg({ webhookUrl: 'http://example.com' }))).toBe(false);
    expect(isReportConfigured(cfg({ webhookUrl: '' }))).toBe(false);
  });

  it('formats the time for people', () => {
    expect(formatReportTime('08:05')).toBe('8:05 AM');
    expect(formatReportTime('00:00')).toBe('12:00 AM');
    expect(formatReportTime('13:30')).toBe('1:30 PM');
  });

  it('the newest config and log win a cross-machine merge, whichever side is local', () => {
    const older = { [DAILY_REPORT_KEY]: { ...cfg({ time: '07:00' }), at: 10 }, [DAILY_REPORT_LOG_KEY]: { entries: [], lastSentDay: '2026-10-27', at: 10 } };
    const newer = { [DAILY_REPORT_KEY]: { ...cfg({ time: '09:00' }), at: 20 }, [DAILY_REPORT_LOG_KEY]: { entries: [], lastSentDay: '2026-10-28', at: 20 } };
    for (const merged of [mergeSettings(older, newer), mergeSettings(newer, older)]) {
      expect(readReportConfig(merged).time).toBe('09:00');
      expect(readReportLog(merged).lastSentDay).toBe('2026-10-28');
    }
  });
});

describe('schedule', () => {
  it('is due once the time has passed, once per day', () => {
    const c = cfg();
    expect(isReportDue(c, { entries: [], at: 0 }, at(7, 59))).toBe(false);
    expect(isReportDue(c, { entries: [], at: 0 }, at(8, 0))).toBe(true);
    expect(isReportDue(c, { entries: [], at: 0 }, at(15))).toBe(true);
    expect(isReportDue(c, { entries: [], lastSentDay: localDay(at(8)), at: 0 }, at(15))).toBe(false);
    expect(isReportDue(c, { entries: [], lastSentDay: '2026-10-27', at: 0 }, at(9))).toBe(true);
  });

  it('a scheduled send marks the day; a test does not', () => {
    const d: ReportDelivery = { at: 1, channel: 'webhook', ok: true, status: 200, trigger: 'test', target: 'x' };
    const afterTest = appendReportLog({}, [d], null, 2);
    expect(readReportLog(afterTest).lastSentDay).toBeUndefined();
    const afterRun = appendReportLog(afterTest, [{ ...d, trigger: 'scheduled' }], '2026-10-28', 3);
    expect(readReportLog(afterRun)).toMatchObject({ lastSentDay: '2026-10-28', at: 3 });
    expect(readReportLog(afterRun).entries.map((e) => e.trigger)).toEqual(['scheduled', 'test']);
  });

  it('keeps only the newest entries', () => {
    let s = {};
    for (let i = 0; i < REPORT_LOG_LIMIT + 4; i++) s = appendReportLog(s, [{ at: i, channel: 'webhook', ok: true, trigger: 'test', target: 'x' }], null, i);
    const log = readReportLog(s);
    expect(log.entries).toHaveLength(REPORT_LOG_LIMIT);
    expect(log.entries[0].at).toBe(REPORT_LOG_LIMIT + 3);
  });
});

describe('retries', () => {
  const day = localDay(at(8));
  const fail = (when: number, over: Partial<ReportDelivery> = {}): ReportDelivery =>
    ({ at: when, channel: 'webhook', ok: false, trigger: 'scheduled', target: 'x', error: 'Failed to fetch', ...over });
  const ok = (when: number): ReportDelivery => ({ at: when, channel: 'webhook', ok: true, status: 200, trigger: 'scheduled', target: 'x' });

  it('tells a passing problem from a refusal', () => {
    expect(isRetryableFailure(fail(1))).toBe(true); // offline / timeout: no status
    expect(isRetryableFailure(fail(1, { status: 502 }))).toBe(true);
    expect(isRetryableFailure(fail(1, { status: 429 }))).toBe(true);
    expect(isRetryableFailure(fail(1, { status: 408 }))).toBe(true);
    expect(isRetryableFailure(fail(1, { status: 404 }))).toBe(false);
    expect(isRetryableFailure(fail(1, { status: 401 }))).toBe(false);
    expect(isRetryableFailure(ok(1))).toBe(false);
  });

  it('backs off 10, 20, 30, then 60 minutes', () => {
    expect([1, 2, 3, 4, 5, 9].map((n) => retryDelayMs(n) / 60_000)).toEqual([10, 20, 30, 60, 60, 60]);
  });

  it('an offline failure is tried again later the same day, not every five minutes', () => {
    const c = cfg();
    const s = appendReportLog({}, [fail(at(8))], day, at(8));
    const log = readReportLog(s);
    expect(log.lastSentDay).toBeUndefined();
    expect(log.retry).toEqual({ day, attempts: 1, nextAt: at(8, 10) });
    expect(isReportDue(c, log, at(8, 5))).toBe(false);
    expect(isReportDue(c, log, at(8, 10))).toBe(true);
  });

  it('a refusal (4xx) marks the day done: no retry', () => {
    const log = readReportLog(appendReportLog({}, [fail(at(8), { status: 404, error: undefined })], day, at(8)));
    expect(log.lastSentDay).toBe(day);
    expect(log.retry).toBeUndefined();
    expect(isReportDue(cfg(), log, at(12))).toBe(false);
  });

  it('a later success ends the retries and replaces the failed tries in the log', () => {
    let s = appendReportLog({}, [{ at: 1, channel: 'webhook', ok: true, trigger: 'test', target: 'x' }], null, 1);
    s = appendReportLog(s, [fail(at(8))], day, at(8));
    s = appendReportLog(s, [fail(at(8, 10))], day, at(8, 10));
    expect(readReportLog(s).retry).toEqual({ day, attempts: 2, nextAt: at(8, 30) });
    expect(readReportLog(s).entries.map((e) => [e.ok, e.attempt])).toEqual([[false, 2], [true, undefined]]);
    s = appendReportLog(s, [ok(at(8, 30))], day, at(8, 30));
    const log = readReportLog(s);
    expect(log.lastSentDay).toBe(day);
    expect(log.retry).toBeUndefined();
    expect(log.entries.map((e) => [e.ok, e.attempt, e.trigger])).toEqual([[true, 3, 'scheduled'], [true, undefined, 'test']]);
    expect(isReportDue(cfg(), log, at(20))).toBe(false);
  });

  it('a test send in between leaves the pending retry alone', () => {
    let s = appendReportLog({}, [fail(at(8))], day, at(8));
    s = appendReportLog(s, [{ at: at(8, 2), channel: 'webhook', ok: true, trigger: 'test', target: 'x' }], null, at(8, 2));
    expect(readReportLog(s).retry).toEqual({ day, attempts: 1, nextAt: at(8, 10) });
  });

  it('gives up at the end of the day, and a retry never carries into the next day', () => {
    const late = at(23, 55);
    const log = readReportLog(appendReportLog({}, [fail(late)], day, late));
    expect(log.lastSentDay).toBe(day); // next try would be after midnight
    expect(log.retry).toBeUndefined();

    const stale = { entries: [], retry: { day: '2026-10-27', attempts: 3, nextAt: at(9) }, at: 0 };
    expect(pendingRetry(stale, day)).toBeUndefined();
    expect(isReportDue(cfg(), stale, at(8))).toBe(true);
  });

  it('the retry state syncs with the log: the newest write wins on every machine', () => {
    const a = appendReportLog({}, [fail(at(8))], day, at(8));
    const b = appendReportLog(a, [ok(at(8, 10))], day, at(8, 10));
    for (const merged of [mergeSettings(a, b), mergeSettings(b, a)]) {
      expect(readReportLog(merged)).toMatchObject({ lastSentDay: day });
      expect(readReportLog(merged).retry).toBeUndefined();
    }
  });
});

describe('metrics', () => {
  const conv = (id: string, name: string, archived = false) => ({
    id, participantName: name, tags: [], archived, createdAt: 1, updatedAt: 1, lastMessage: '', lastMessageTime: 0,
  });
  const nameIs = (v: string) => newGroup('and', [{ ...newCondition('name', 'text'), op: 'startsWith', value: v }]);
  const preset = (id: string, name: string, query = emptyQuery(), order = 0): SavedSearch => ({
    id, name, query, order, createdAt: 1, updatedAt: 1, onDashboard: true,
  });

  it('counts the Dashboard tiles in the Dashboard order, including ratios', () => {
    const savedSearches = { all: preset('all', 'Everyone', emptyQuery(), 0), a: preset('a', 'A names', nameIs('A'), 1) };
    let settings = saveRatioTile({}, {
      id: 'r1', name: 'A share', formula: 'B & A / B', terms: { A: 'a', B: 'all' }, format: 'percent', order: 0, createdAt: 1,
    });
    settings = writeTileOrder(settings, ['ratio:r1', 'search:a']);
    const m = computeReportMetrics({
      conversations: { 1: conv('1', 'Ann'), 2: conv('2', 'Bob'), 3: conv('3', 'Al', true) } as any,
      savedSearches, settings, tags: {}, tagGroups: {}, fieldDefs: {},
    }, at(8));
    expect(m.totals).toEqual({ contacts: 3, active: 2, archived: 1 });
    expect(m.tiles.map((t) => t.name)).toEqual(['A share', 'A names', 'Everyone']);
    expect(m.tiles[0]).toMatchObject({ kind: 'ratio', value: 0.5, numerator: 1, denominator: 2 });
    expect(m.tiles[1]).toMatchObject({ kind: 'count', count: 1 });
    expect(m.tiles[2]).toMatchObject({ kind: 'count', count: 2 });
  });
});
