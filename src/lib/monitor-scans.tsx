import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Focus, Keyword, Settings, WatchResult } from '../types';
import { combinedExclude, DEFAULT_SETTINGS } from '../types';
import { mergeHistory, scanKeywords, splitTerms, type MonitorQuery, type ScanOutcome } from './aggregate';
import { BOARDS } from './boards';
import { applyFocusCandidates, buildFocusTerms } from './focus';
import { notifyBrowser, useNotices } from './notices';
import { focusKey, loadJson, loadWatch, saveJson, useSettings, watchKey } from './storage';

type Rule = Keyword | Focus;

export interface MonitorScanStatus {
  scanning: boolean;
  sources: ScanOutcome['sourceStats'];
  matched: number;
  added: WatchResult[];
  pending?: number;
  error?: string;
}

const MonitorScans = createContext<{
  states: Record<string, MonitorScanStatus>;
  run: (rule: Rule) => Promise<WatchResult[]>;
} | null>(null);

function ruleKey(rule: Rule) {
  return 'text' in rule ? watchKey(rule.id) : focusKey(rule.id);
}

function rulesFor<R extends Rule>(rule: R): R[] {
  return loadJson<R[]>('text' in rule ? 'keywords' : 'focuses', []);
}

function sameRule(rule: Rule, current: Rule) {
  const { lastScanAt: _previous, ...before } = rule;
  const { lastScanAt: _latest, ...after } = current;
  return JSON.stringify(before) === JSON.stringify(after);
}

function makeQuery(rule: Rule, settings: Settings): MonitorQuery {
  const common = { id: ruleKey(rule), exclude: combinedExclude(rule.exclude, settings) };
  if ('text' in rule) {
    const terms = splitTerms(rule.text);
    return { ...common, terms, boards: BOARDS.map((board) => board.id), hnQueries: [rule.text] };
  }
  const terms = buildFocusTerms(rule);
  return { ...common, terms, boards: rule.sources, hnQueries: terms };
}

function readSettings() {
  return { ...DEFAULT_SETTINGS, ...loadJson<Partial<Settings>>('settings', {}) };
}

export function MonitorScansProvider({ children }: { children: ReactNode }) {
  const [{ autoScanMinutes }] = useSettings();
  const { push } = useNotices();
  const [states, setStates] = useState<Record<string, MonitorScanStatus>>({});
  const running = useRef(new Set<string>());

  const scan = useCallback(async (rules: Rule[], manual: boolean) => {
    const ready = rules.filter((rule) => !rule.paused && !running.current.has(ruleKey(rule)));
    if (ready.length === 0) return [];
    const keys = ready.map(ruleKey);
    const settings = readSettings();
    const pending = { scanning: true, sources: [], matched: 0, added: [] };
    keys.forEach((key) => running.current.add(key));
    setStates((previous) => ({ ...previous, ...Object.fromEntries(keys.map((key) => [key, pending])) }));

    const results: WatchResult[] = [];
    const setStatus = (key: string, status: Omit<MonitorScanStatus, 'scanning'>) =>
      setStates((previous) => ({ ...previous, [key]: { ...status, scanning: false } }));

    try {
      const outcomes = await scanKeywords(ready.map((rule) => makeQuery(rule, settings)), manual);
      for (const rule of ready) {
        const key = ruleKey(rule);
        const isKeyword = 'text' in rule;
        const isCurrent = () => {
          const current = rulesFor(rule).find((entry) => entry.id === rule.id);
          const latestSettings = readSettings();
          return Boolean(current && !current.paused && sameRule(rule, current) &&
            latestSettings.globalExclude === settings.globalExclude &&
            (manual || latestSettings.autoScanMinutes > 0));
        };
        const outcome = outcomes.get(key);
        if (!outcome || !isCurrent()) {
          setStatus(key, { sources: [], matched: 0, added: [] });
          continue;
        }

        const sources = outcome.sourceStats;
        if (!sources.some((source) => source.ok)) {
          setStatus(key, { sources, matched: 0, added: [], error: '所有数据源暂时不可用，请稍后重试。' });
          continue;
        }

        let added: WatchResult[];
        let error: string | undefined;
        let pending: number | undefined;
        if (isKeyword) {
          const update = mergeHistory(loadWatch(rule.id), outcome.results);
          if (outcome.results.length) saveJson(key, update.merged);
          added = update.added;
        } else {
          const applied = await applyFocusCandidates(rule, outcome.results, settings, isCurrent);
          if (!isCurrent()) {
            setStatus(key, { sources: [], matched: 0, added: [] });
            continue;
          }
          ({ added, error, pending } = applied);
        }

        const listKey = isKeyword ? 'keywords' : 'focuses';
        saveJson(listKey, rulesFor(rule).map((entry) =>
          entry.id === rule.id ? { ...entry, lastScanAt: Date.now() } : entry,
        ));
        setStatus(key, { sources, matched: outcome.results.length, added, error, pending });
        if (added.length === 0) continue;

        const name = isKeyword ? rule.text : rule.name;
        const title = `「${name}」发现 ${added.length} 条新内容`;
        push({
          title,
          body: added.slice(0, 3).map((item) => item.title.slice(0, 30)).join(' / '),
          ...(isKeyword ? { keywordId: rule.id } : { focusId: rule.id }),
        });
        if (readSettings().browserNotify && added.some((item) => item.ai && ['urgent', 'high'].includes(item.ai.importance))) {
          notifyBrowser(`热点雷达 · ${name}`, `发现 ${added.length} 条新内容，含重要热点`);
        }
        results.push(...added);
      }
    } catch (error) {
      for (const key of keys) {
        setStates((previous) => previous[key]?.scanning
          ? { ...previous, [key]: { ...pending, scanning: false, error: error instanceof Error
            ? error.message : '扫描失败，请稍后重试。' } }
          : previous,
        );
      }
    } finally {
      keys.forEach((key) => running.current.delete(key));
    }
    return results;
  }, [push]);

  const run = useCallback((rule: Rule) => {
    const current = rulesFor(rule).find((entry) => entry.id === rule.id);
    return current ? scan([current], true) : Promise.resolve([]);
  }, [scan]);

  useEffect(() => {
    if (autoScanMinutes <= 0) return;
    const interval = autoScanMinutes * 60_000;
    let nextRun = Date.now() + interval;
    let timer = window.setTimeout(tick, interval);
    function tick() {
      window.clearTimeout(timer);
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now >= nextRun) {
        nextRun = now + interval;
        void scan([...loadJson<Keyword[]>('keywords', []), ...loadJson<Focus[]>('focuses', [])], false);
      }
      timer = window.setTimeout(tick, nextRun - now);
    }
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [autoScanMinutes, scan]);

  return <MonitorScans.Provider value={{ states, run }}>{children}</MonitorScans.Provider>;
}

export function useMonitorScans() {
  const scans = useContext(MonitorScans);
  if (!scans) throw new Error('MonitorScansProvider 缺失');
  return scans;
}
