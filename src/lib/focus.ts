import type { AiAnalysis, Focus, FocusHit, Settings, WatchResult } from '../types';
import { splitTerms } from './aggregate';
import { scoreFocusBatch } from './ai';
import {
  focusCacheKey,
  focusKey,
  loadFocusResults,
  loadJson,
  removeKey,
  saveJson,
} from './storage';

const MAX_AI_CANDIDATES = 20;
const MAX_CACHE = 300;
const MAX_RESULTS = 200;

/** 已有标签优先；兼容未保存标签的旧关注点。 */
export function buildFocusTerms(focus: Focus): string[] {
  const terms = focus.tags
    .map((term) => term.trim())
    .filter(Boolean);
  return terms.length > 0 ? [...new Set(terms)] : splitTerms(focus.name);
}

type FocusCache = Record<string, AiAnalysis>;

function loadFocusCache(focusId: string): FocusCache {
  const raw = loadJson<Record<string, unknown>>(focusCacheKey(focusId), {});
  const cache: FocusCache = {};
  for (const [url, value] of Object.entries(raw)) {
    if (!value || typeof value !== 'object') continue;
    const ai = value as Partial<AiAnalysis>;
    if (typeof ai.relevance !== 'number') continue;
    cache[url] = ai as AiAnalysis;
  }
  return cache;
}

function saveFocusCache(focusId: string, cache: FocusCache): void {
  const trimmed = Object.fromEntries(
    Object.entries(cache)
      .sort(([, a], [, b]) => (b.analyzedAt ?? 0) - (a.analyzedAt ?? 0))
      .slice(0, MAX_CACHE),
  );
  saveJson(focusCacheKey(focusId), trimmed);
}

/** 关注点描述或标签变化后清空评分缓存 */
export function clearFocusCache(focusId: string): void {
  removeKey(focusCacheKey(focusId));
}

function toFocusHit(
  item: WatchResult,
  focusId: string,
  matchedBy: FocusHit['matchedBy'],
  ai?: AiAnalysis,
): FocusHit {
  return { ...item, focusId, matchedBy, ai };
}

/** 合并关注点历史:保留首次发现时间、正文和已有 AI 结论 */
export function mergeFocusHistory(
  history: FocusHit[],
  fresh: FocusHit[],
): { merged: FocusHit[]; added: FocusHit[] } {
  const byId = new Map(history.map((item) => [item.id, item]));
  const added: FocusHit[] = [];
  for (const item of fresh) {
    const old = byId.get(item.id);
    if (old) {
      const ai = item.ai ?? old.ai;
      byId.set(item.id, {
        ...item,
        focusId: item.focusId,
        foundAt: old.foundAt,
        content: item.content ?? old.content,
        publishedAt: item.publishedAt ?? old.publishedAt,
        ai,
        matchedBy: ai ? 'ai' : item.matchedBy,
      });
    } else {
      byId.set(item.id, item);
      added.push(item);
    }
  }
  const merged = [...byId.values()].sort(
    (a, b) =>
      (b.ai?.relevance ?? -1) - (a.ai?.relevance ?? -1) ||
      (b.heat ?? 0) - (a.heat ?? 0),
  );
  const retained = merged.slice(0, MAX_RESULTS);
  const retainedIds = new Set(retained.map((item) => item.id));
  return { merged: retained, added: added.filter((item) => retainedIds.has(item.id)) };
}

export interface FocusApplyResult {
  merged: FocusHit[];
  added: FocusHit[];
  usedAi: boolean;
  /** AI 精排失败/未返回时的说明 */
  error?: string;
  /** 超过单轮 AI 上限、留到下一轮的新候选数 */
  pending: number;
}

/** 对已经过标签粗筛的候选做阈值过滤、AI 精排和入库 */
export async function applyFocusCandidates(
  focus: Focus,
  candidates: WatchResult[],
  settings: Settings,
  isCurrent: () => boolean,
): Promise<FocusApplyResult> {
  const history = loadFocusResults(focus.id);
  const aiReady = Boolean(settings.openrouterKey) && focus.autoAi;

  const historyById = new Map(history.map((item) => [item.id, item]));
  const cache = loadFocusCache(focus.id);
  const hits: FocusHit[] = [];
  const uncached: WatchResult[] = [];
  const belowThreshold = new Set<string>();
  let usedAi = false;
  let error: string | undefined;
  let pending = 0;

  for (const item of candidates) {
    const previous = historyById.get(item.id);
    if (previous?.ai || (!aiReady && previous)) continue;
    const cached = aiReady ? cache[item.id] : undefined;
    if (!cached) {
      uncached.push(item);
    } else if (cached.relevance >= focus.minScore) {
      hits.push(toFocusHit(item, focus.id, 'ai', cached));
    } else {
      belowThreshold.add(item.id);
    }
  }

  if (!aiReady) {
    hits.push(...uncached.map((item) => toFocusHit(item, focus.id, 'tag')));
  } else if (uncached.length > 0) {
    const batch = uncached.slice(0, MAX_AI_CANDIDATES);
    pending = Math.max(0, uncached.length - batch.length);
    try {
      usedAi = true;
      const scores = await scoreFocusBatch(
        { apiKey: settings.openrouterKey, model: settings.model },
        focus,
        batch,
      );
      let scored = 0;
      for (const item of batch) {
        const analysis = scores.get(item.id);
        if (!analysis) {
          hits.push(toFocusHit(item, focus.id, 'tag'));
          continue;
        }
        cache[item.id] = analysis;
        scored++;
        if (analysis.relevance >= focus.minScore) {
          hits.push(toFocusHit(item, focus.id, 'ai', analysis));
        } else {
          belowThreshold.add(item.id);
        }
      }
      if (scored === 0) error = 'AI 精排没有返回有效条目,已回退标签匹配';
      else if (scored < batch.length) error = '部分候选缺少 AI 评分，已暂用标签匹配，下次扫描重试。';
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'AI 请求失败';
      error = `精排失败，已暂用标签匹配，下次扫描重试。原因：${reason}`;
      hits.push(...batch.map((item) => toFocusHit(item, focus.id, 'tag')));
    }
  }

  if (!isCurrent()) return { merged: history, added: [], usedAi, pending: 0 };

  const latest = loadFocusResults(focus.id);
  const { merged, added } = mergeFocusHistory(
    latest.filter((item) => item.ai || !belowThreshold.has(item.id)), hits,
  );
  if (hits.length > 0 || latest.length !== merged.length) saveJson(focusKey(focus.id), merged);
  if (usedAi) saveFocusCache(focus.id, { ...loadFocusCache(focus.id), ...cache });
  return { merged, added, usedAi, error, pending };
}
