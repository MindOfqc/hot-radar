import type { BoardId, BoardItem, WatchResult } from '../types';
import { BOARDS, fetchBoardsShared } from './boards';
import { hnSearch } from './hackernews';

const TERM_SEPARATOR = /[\s,，、/|·.。:;；!！?？_/\\]+/;

/** 把关键词拆成可用于匹配的词元(小写、去停用) */
export function splitTerms(keyword: string): string[] {
  const raw = keyword
    .toLowerCase()
    // 保留连字符,避免 deepseek-v3 被拆成过于宽泛的 deepseek
    .split(TERM_SEPARATOR)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  return [...new Set(raw.length > 0 ? raw : [keyword.toLowerCase()])];
}

function matches(text: string, terms: string[]): boolean {
  const lower = text.toLowerCase();
  return terms.some((term) => lower.includes(term.toLowerCase()));
}

/** 文本是否命中排除词(供榜单页等展示过滤使用) */
export function matchesExclude(text: string, exclude: string | undefined): boolean {
  if (!exclude?.trim()) return false;
  return matches(text, exclude.split(TERM_SEPARATOR).filter(Boolean));
}

function boardText(item: BoardItem) {
  return [item.title, item.content, item.extra].filter(Boolean).join(' ');
}

export interface ScanOptions {
  /** 参与扫描的热榜平台 */
  boards?: BoardId[];
  /** HN 搜索拉取条数 */
  hnLimit?: number;
  /** 命中后需要排除的词 */
  exclude?: string;
  /** 忽略共享缓存,强制重拉各榜 */
  force?: boolean;
  /** 每个数据源就绪即回调已聚合的部分结果,用于渐进渲染 */
  onPartial?: (partial: ScanOutcome) => void;
}

export interface ScanOutcome {
  results: WatchResult[];
  /** 各数据源命中情况 */
  sourceStats: {
    source: BoardId;
    total: number;
    matched: number;
    ok: boolean;
    snapshot?: boolean;
    partial?: boolean;
  }[];
}

type SourceStat = ScanOutcome['sourceStats'][number];

/** 榜单命中条目转成监控结果结构 */
function toResults(id: BoardId, items: BoardItem[]): WatchResult[] {
  return items.map((it) => ({
    id: it.url,
    title: it.title,
    url: it.url,
    source: id,
    content: it.content,
    heat: it.heat,
    heatLabel: it.heatLabel,
    foundAt: Date.now(),
  }));
}

/** 一次扫描内共享的聚合器:边到边累积、按 url 去重、按热度排序 */
function createAggregator(boardIds: BoardId[], onPartial?: (partial: ScanOutcome) => void) {
  const stats = new Map<BoardId, SourceStat>();
  const collected: WatchResult[] = [];
  const seen = new Set<string>();

  const snapshot = (): ScanOutcome => ({
    results: [...collected].sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0)),
    sourceStats: boardIds.flatMap((id) => {
      const stat = stats.get(id);
      return stat ? [stat] : [];
    }),
  });

  return {
    snapshot,
    add(source: BoardId, matched: WatchResult[], stat: SourceStat) {
      for (const item of matched) {
        if (!item.url || seen.has(item.url)) continue;
        seen.add(item.url);
        collected.push(item);
      }
      stats.set(source, stat);
      onPartial?.(snapshot());
    },
  };
}

/**
 * 对一个关键词做全网扫描:
 * 1. 拉取各热榜,标题/摘要命中关键词的条目记为命中(复用共享缓存,只重拉过期源)
 * 2. HackerNews 直接按关键词搜索(结果本身就是相关的)
 * 3. 每个源就绪即回调,调用方可以渐进出结果
 */
export async function scanKeyword(keyword: string, opts: ScanOptions = {}): Promise<ScanOutcome> {
  const terms = splitTerms(keyword);
  const hit = (text: string) => matches(text, terms) && !matchesExclude(text, opts.exclude);
  const boardIds = opts.boards ?? BOARDS.map((b) => b.id);
  const agg = createAggregator(boardIds, opts.onPartial);

  const hnTask = boardIds.includes('hackernews')
    ? hnSearch(keyword, { byDate: true, withinDays: 7, limit: opts.hnLimit ?? 15 })
        .then((rows) => {
          const matched = rows.filter(
            (r) => !matchesExclude(`${r.title} ${r.content ?? ''}`, opts.exclude),
          );
          agg.add('hackernews', matched, {
            source: 'hackernews',
            total: rows.length,
            matched: matched.length,
            ok: true,
          });
        }, () => agg.add('hackernews', [], {
          source: 'hackernews', total: 0, matched: 0, ok: false,
        }))
    : Promise.resolve();

  await Promise.all([
    fetchBoardsShared(boardIds.filter((id) => id !== 'hackernews'), {
      force: opts.force,
      concurrency: 3,
      gapMs: 120,
      timeoutMs: 8_000,
      onBoard: (id, fetched) => {
        const matched = toResults(
          id,
          fetched.items.filter((it) => hit(boardText(it))),
        );
        agg.add(id, matched, {
          source: id,
          total: fetched.items.length,
          matched: matched.length,
          ok: fetched.items.length > 0,
          snapshot: fetched.from === 'snapshot',
        });
      },
    }),
    hnTask,
  ]);

  return agg.snapshot();
}

/** 扫描结果并入历史:保留 AI 分析结论,识别新增条目 */
export function mergeHistory(
  history: WatchResult[],
  fresh: WatchResult[],
): { merged: WatchResult[]; added: WatchResult[] } {
  const byId = new Map(history.map((r) => [r.id, r]));
  const added: WatchResult[] = [];
  for (const item of fresh) {
    const old = byId.get(item.id);
    if (old) {
      // 保留旧的 AI 结论、首次发现时间与正文,刷新热度
      byId.set(item.id, {
        ...item,
        foundAt: old.foundAt,
        content: item.content ?? old.content,
        publishedAt: item.publishedAt ?? old.publishedAt,
        ai: old.ai,
      });
    } else {
      byId.set(item.id, item);
      added.push(item);
    }
  }
  const merged = [...byId.values()].sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0));
  // 历史最多保留 200 条,控制多关键词场景下的 localStorage 体积
  const retained = merged.slice(0, 200);
  const retainedIds = new Set(retained.map((item) => item.id));
  return { merged: retained, added: added.filter((item) => retainedIds.has(item.id)) };
}

export interface MonitorQuery {
  id: string;
  terms: string[];
  exclude?: string;
  boards: BoardId[];
  hnQueries: string[];
}

/** 扫描规则共享榜单请求，同一个 HN 查询只发送一次。 */
export async function scanKeywords(
  queries: MonitorQuery[],
  force = false,
): Promise<Map<string, ScanOutcome>> {
  const boardIds = [...new Set(queries.flatMap((query) => query.boards))];
  const hnQueries = [...new Set(queries
    .filter((query) => query.boards.includes('hackernews'))
    .flatMap((query) => query.hnQueries.map((text) => text.toLowerCase())))];
  const hnResults = new Map<string, WatchResult[]>();
  let cursor = 0;

  async function searchHn() {
    while (cursor < hnQueries.length) {
      const query = hnQueries[cursor++];
      try {
        hnResults.set(query, await hnSearch(query, { byDate: true, withinDays: 7, limit: 15 }));
      } catch {
        // 缺少该查询的结果表示请求失败，空数组表示请求成功但无命中。
      }
    }
  }

  const [boards] = await Promise.all([
    fetchBoardsShared(boardIds.filter((id) => id !== 'hackernews'), {
      force, concurrency: 3, gapMs: 120, timeoutMs: 8_000,
    }),
    Promise.all(Array.from({ length: Math.min(3, hnQueries.length) }, searchHn)),
  ]);

  return new Map(queries.map((query) => {
    const agg = createAggregator(query.boards);
    const hit = (text: string) => matches(text, query.terms) && !matchesExclude(text, query.exclude);

    for (const source of query.boards) {
      if (source === 'hackernews') {
        const batches = query.hnQueries.map((text) => hnResults.get(text.toLowerCase()));
        const successful = batches.filter((batch) => batch !== undefined);
        const rows = [...new Map(successful.flat().map((item) => [item.url, item])).values()];
        const matched = rows.filter((item) => hit(item.title + ' ' + (item.content ?? '')));
        agg.add(source, matched, {
          source, total: rows.length, matched: matched.length, ok: successful.length > 0,
          partial: successful.length > 0 && successful.length < batches.length,
        });
        continue;
      }

      const board = boards[source];
      const matched = toResults(source, board.items.filter((item) => hit(boardText(item))));
      agg.add(source, matched, {
        source, total: board.items.length, matched: matched.length, ok: board.items.length > 0,
        snapshot: board.from === 'snapshot',
      });
    }
    return [query.id, agg.snapshot()];
  }));
}
