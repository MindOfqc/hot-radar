import type { BoardId, BoardItem } from '../types';
import { hnFrontPage } from './hackernews';
import { safeUrl } from './url';

export interface BoardMeta {
  id: BoardId;
  name: string;
  en: string;
  /** 60s API 路径,null 表示走自有逻辑(如 HackerNews) */
  api?: string;
  /** 该榜是否常有封面图 */
  hasCover?: boolean;
}

export const BOARDS: BoardMeta[] = [
  { id: 'weibo', name: '微博', en: 'Weibo', api: 'weibo' },
  { id: 'zhihu', name: '知乎', en: 'Zhihu', api: 'zhihu' },
  { id: 'douyin', name: '抖音', en: 'Douyin', api: 'douyin', hasCover: true },
  { id: 'toutiao', name: '今日头条', en: 'Toutiao', api: 'toutiao', hasCover: true },
  { id: 'baidu', name: '百度', en: 'Baidu', api: 'baidu/hot', hasCover: true },
  { id: 'bili', name: 'B 站', en: 'Bilibili', api: 'bili' },
  { id: 'tieba', name: '贴吧', en: 'Tieba', api: 'baidu/tieba' },
  { id: 'rednote', name: '小红书', en: 'Rednote', api: 'rednote' },
  { id: 'hackernews', name: 'Hacker News', en: 'HackerNews' },
];

export function boardMeta(id: BoardId): BoardMeta {
  return (
    BOARDS.find((b) => b.id === id) ?? { id, name: String(id), en: 'Unknown' }
  );
}

export interface BoardFetchResult {
  items: BoardItem[];
  /** live = 实时接口;snapshot = 仓库内每日快照兜底 */
  from: 'live' | 'snapshot';
  /** 数据本身的时间(快照模式为单榜快照时间) */
  fetchedAt: number;
  /** 本次拉取时间,用于缓存新鲜度,避免快照结果被误判为过期 */
  loadedAt: number;
  error?: string;
}

export interface SnapshotFile {
  generatedAt: number;
  /** 单榜最近一次成功抓取时间;某源失败保留旧数据时用于展示真实新鲜度 */
  boardAt?: Partial<Record<BoardId, number>>;
  boards: Partial<Record<BoardId, BoardItem[]>>;
}

const API_60S = 'https://60s.viki.moe/v2/';
const REQUEST_TIMEOUT = 12_000;
const RETRY_DELAY = 350;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryable(error: unknown): boolean {
  if (error instanceof DOMException && error.name === 'AbortError') return true;
  if (error instanceof TypeError) return true;
  return error instanceof Error && /HTTP 5\d\d/.test(error.message);
}

async function getJsonOnce<T>(url: string, timeoutMs = REQUEST_TIMEOUT): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

/** 网络错误/5xx 重试一次;429 直接失败,交给快照兜底 */
async function getJson<T>(url: string, timeoutMs = REQUEST_TIMEOUT): Promise<T> {
  try {
    return await getJsonOnce<T>(url, timeoutMs);
  } catch (error) {
    if (!isRetryable(error)) throw error;
    await sleep(RETRY_DELAY);
    return getJsonOnce<T>(url, timeoutMs);
  }
}

/** 把热度数值格式化为 "1533万" 这类文案 */
export function formatHeat(value?: number): string | undefined {
  if (value == null || Number.isNaN(value)) return undefined;
  if (value >= 10_000) return `${(value / 10_000).toFixed(value >= 100_000 ? 0 : 1)}万`;
  return String(value);
}

interface Api60sItem {
  title?: string;
  link?: string;
  hot_value?: number;
  hot_value_desc?: string;
  detail?: string;
  cover?: string;
  answer_cnt?: number;
  excerpt?: string;
  // 百度热搜/贴吧(baidu/hot、baidu/tieba)的字段
  url?: string;
  score?: number | string;
  score_desc?: string;
  desc?: string;
  avatar?: string;
  type_desc?: string;
  // 小红书(rednote)的字段
  word_type?: string | number;
}

interface Api60sResponse {
  code: number;
  data: Api60sItem[] | null;
}

/** 把 "293万" / "43.2w" / "2412 万热度" 这类热度文案解析回数值,失败返回 undefined */
function parseHeatText(text?: string): number | undefined {
  if (!text) return undefined;
  const m = String(text).trim().match(/([\d.]+)\s*(万|w)?/i);
  if (!m) return undefined;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return undefined;
  return m[2] ? Math.round(num * 10_000) : Math.round(num);
}

function toBoardItem(it: Api60sItem, source: BoardId): BoardItem | null {
  const url = safeUrl(it.link ?? it.url);
  const title = it.title?.trim();
  if (!url || !title) return null;
  const content = [it.excerpt, it.detail, it.desc]
    .find((value) => typeof value === 'string' && value.trim())
    ?.trim().slice(0, 500);
  return { title, url, source, content };
}

/** 快照封面会缓存到 public/covers，本地路径需要拼上部署 base。 */
function resolveCover(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (value.startsWith('covers/') || value.startsWith('/covers/')) {
    return `${import.meta.env.BASE_URL}${value.replace(/^\/?/, '')}`;
  }
  return safeUrl(value);
}

async function fetchFrom60s(
  path: string,
  source: BoardId,
  timeoutMs = REQUEST_TIMEOUT,
): Promise<BoardItem[]> {
  const json = await getJson<Api60sResponse>(API_60S + path, timeoutMs);
  if (json.code !== 200 || !Array.isArray(json.data)) {
    throw new Error(`60s API 返回 code=${json.code}`);
  }
  return json.data.flatMap((it) => {
    const base = toBoardItem(it, source);
    if (!base) return [];

    if (source === 'baidu') {
      // 百度热搜:score 为数值热度,score_desc 形如 "4893221",type_desc 是 热/新 标签
      const heat = typeof it.score === 'number' ? it.score : Number(it.score);
      return [
        {
          ...base,
          heat: Number.isFinite(heat) ? heat : undefined,
          heatLabel: it.score_desc ?? formatHeat(heat),
          extra: it.type_desc ?? undefined,
          cover: safeUrl(it.cover),
        },
      ];
    }
    if (source === 'tieba') {
      // 贴吧热议:score_desc 形如 "293万",无封面用 avatar
      const heat = parseHeatText(it.score_desc) ?? parseHeatText(String(it.score ?? ''));
      return [
        {
          ...base,
          heat,
          heatLabel: it.score_desc ?? formatHeat(heat),
          cover: safeUrl(it.avatar),
        },
      ];
    }
    if (source === 'rednote') {
      // 小红书热点:score 为数值热度,link 是关键词搜索页
      const heat = typeof it.score === 'number' ? it.score : Number(it.score);
      return [
        {
          ...base,
          heat: Number.isFinite(heat) ? heat : undefined,
          heatLabel: formatHeat(heat),
        cover: safeUrl(it.cover),
        },
      ];
    }
    // 微博/知乎/抖音/头条/B站:统一结构;接口只给文案热度(如 "2412 万热度")时解析出数值,保证热度条可用
    const heat =
      typeof it.hot_value === 'number'
        ? it.hot_value
        : parseHeatText(it.hot_value_desc ?? '');
    return [
      {
        ...base,
        heat,
        heatLabel: it.hot_value_desc ?? formatHeat(heat),
        extra: it.answer_cnt != null ? `${it.answer_cnt} 回答` : undefined,
        cover: safeUrl(it.cover),
      },
    ];
  });
}

function normalizeSnapshot(raw: unknown): SnapshotFile | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { generatedAt?: unknown; boardAt?: unknown; boards?: unknown };
  if (typeof obj.generatedAt !== 'number' || !obj.boards || typeof obj.boards !== 'object') {
    return null;
  }
  const byBoard = obj.boards as Record<string, unknown>;
  const byBoardAt =
    obj.boardAt && typeof obj.boardAt === 'object'
      ? (obj.boardAt as Record<string, unknown>)
      : {};
  const boardAt: Partial<Record<BoardId, number>> = {};
  const boards: Partial<Record<BoardId, BoardItem[]>> = {};
  for (const meta of BOARDS) {
    const list = byBoard[meta.id];
    if (!Array.isArray(list)) continue;
    const items: BoardItem[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const it = entry as Record<string, unknown>;
      const url = safeUrl(typeof it.url === 'string' ? it.url : undefined);
      const title = typeof it.title === 'string' ? it.title.trim() : '';
      if (!url || !title) continue;
      items.push({
        title,
        url,
        source: meta.id,
        heat: typeof it.heat === 'number' ? it.heat : undefined,
        heatLabel: typeof it.heatLabel === 'string' ? it.heatLabel : undefined,
        extra: typeof it.extra === 'string' ? it.extra : undefined,
        content: typeof it.content === 'string' ? it.content.slice(0, 500) : undefined,
        cover: resolveCover(it.cover),
      });
    }
    if (items.length > 0) {
      boards[meta.id] = items;
      const at = byBoardAt[meta.id];
      boardAt[meta.id] = typeof at === 'number' ? at : obj.generatedAt;
    }
  }
  return { generatedAt: obj.generatedAt, boardAt, boards };
}

let snapshotCache: Promise<SnapshotFile | null> | null = null;

/* ---------- 榜单 localStorage 缓存 ----------
 * 前缀刻意避开应用数据的 hotradar:,不进 exportAll 备份;
 * 只缓存实时成功结果,快照/失败结果不写缓存。 */
const BOARD_CACHE_PREFIX = 'hotradar-cache:board:';

export function loadBoardCache(id: BoardId): BoardFetchResult | null {
  try {
    const raw = localStorage.getItem(BOARD_CACHE_PREFIX + id);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as BoardFetchResult;
    if (
      !parsed ||
      parsed.from !== 'live' ||
      !Array.isArray(parsed.items) ||
      parsed.items.length === 0
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/** 把仓库快照转换成可以直接渲染的单榜结果;只作为占位,不写入 live 缓存 */
export function snapshotBoardResult(
  snap: SnapshotFile | null,
  id: BoardId,
): BoardFetchResult | null {
  const items = snap?.boards[id];
  if (!snap || !items?.length) return null;
  return {
    items: items.map((item) => ({ ...item, source: id })),
    from: 'snapshot',
    fetchedAt: snap.boardAt?.[id] ?? snap.generatedAt,
    loadedAt: 0,
  };
}

function saveBoardCache(id: BoardId, result: BoardFetchResult): void {
  if (result.from !== 'live' || result.items.length === 0) return;
  try {
    localStorage.setItem(BOARD_CACHE_PREFIX + id, JSON.stringify(result));
  } catch {
    /* 存储满/隐私模式下放弃缓存 */
  }
}

/** 读取随仓库构建的每日快照(由 GitHub Actions 生成) */
export function loadSnapshot(): Promise<SnapshotFile | null> {
  if (!snapshotCache) {
    snapshotCache = getJson<unknown>(`${import.meta.env.BASE_URL}data/snapshot.json`)
      .then(normalizeSnapshot)
      .catch(() => null)
      .then((snap) => {
        // 快取失败就置空,下次(如重新部署后)再试
        if (snap === null) snapshotCache = null;
        return snap;
      });
  }
  return snapshotCache;
}

export interface FetchBoardOptions {
  timeoutMs?: number;
}

/** 拉取单个榜单:实时优先,失败时回退快照 */
export async function fetchBoard(
  id: BoardId,
  options: FetchBoardOptions = {},
): Promise<BoardFetchResult> {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT;
  const meta = BOARDS.find((b) => b.id === id)!;
  if (id === 'hackernews') {
    try {
      const now = Date.now();
      const result = {
        items: await mergeSnapshotCovers(id, await hnFrontPage()),
        from: 'live' as const,
        fetchedAt: now,
        loadedAt: now,
      };
      saveBoardCache(id, result);
      return result;
    } catch (e) {
      const snap = await fallbackSnapshot(id);
      const now = Date.now();
      return snap ?? { items: [], from: 'live', fetchedAt: now, loadedAt: now, error: String(e) };
    }
  }
  try {
    const liveItems = await fetchFrom60s(meta.api!, id, timeoutMs);
    if (liveItems.length === 0) throw new Error('空数据');
    const items = await mergeSnapshotCovers(id, liveItems);
    const now = Date.now();
    const result = { items, from: 'live' as const, fetchedAt: now, loadedAt: now };
    saveBoardCache(id, result);
    return result;
  } catch (e) {
    const snap = await fallbackSnapshot(id);
    const now = Date.now();
    return (
      snap ?? {
        items: [],
        from: 'live',
        fetchedAt: now,
        loadedAt: now,
        error: e instanceof Error ? e.message : String(e),
      }
    );
  }
}

/** 按 URL/标题套用快照封面:同一张图已本地化且不会过期,优先于实时接口的签名链接。 */
export function applySnapshotCovers(
  items: BoardItem[],
  previous?: BoardItem[],
): BoardItem[] {
  if (!previous?.length) return items;
  const byUrl = new Map<string, string>();
  const byTitle = new Map<string, string>();
  for (const item of previous) {
    if (!item.cover) continue;
    byUrl.set(item.url, item.cover);
    byTitle.set(item.title, item.cover);
  }
  return items.map((item) => {
    const cover = byUrl.get(item.url) ?? byTitle.get(item.title);
    const localCover = item.cover?.startsWith('covers/') ||
      item.cover?.startsWith(`${import.meta.env.BASE_URL}covers/`);
    if (cover === item.cover || (!cover && !localCover)) return item;
    return { ...item, cover };
  });
}

/** 实时接口不返回封面时,按 URL/标题复用快照里已缓存的本地封面。
 * B 站、微博、小红书等热榜接口只给文字,快照里可能有补图。 */
async function mergeSnapshotCovers(id: BoardId, items: BoardItem[]): Promise<BoardItem[]> {
  const snap = await loadSnapshot();
  return applySnapshotCovers(items, snap?.boards[id]);
}

async function fallbackSnapshot(id: BoardId): Promise<BoardFetchResult | null> {
  const snap = await loadSnapshot();
  const items = snap?.boards[id];
  if (snap && items && items.length > 0) {
    return {
      items: items.map((it) => ({ ...it, source: id })),
      from: 'snapshot',
      fetchedAt: snap.boardAt?.[id] ?? snap.generatedAt,
      loadedAt: Date.now(),
    };
  }
  return null;
}

export interface FetchBoardsOptions {
  concurrency?: number;
  gapMs?: number;
  timeoutMs?: number;
}

/** 顺序/小并发拉取多个榜单,默认单并发 + 间隔,尽量避开 60s 的突发限流 */
export async function fetchBoards(
  ids: BoardId[],
  options: FetchBoardsOptions = {},
): Promise<Record<BoardId, BoardFetchResult>> {
  const concurrency = Math.max(1, options.concurrency ?? 1);
  const gapMs = Math.max(0, options.gapMs ?? 400);
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT;
  const result = {} as Record<BoardId, BoardFetchResult>;
  let cursor = 0;

  async function worker() {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      result[id] = await fetchBoard(id, { timeoutMs });
      if (cursor < ids.length) await sleep(gapMs);
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  return result;
}

/* ---------- 全站共享的榜单缓存 ----------
 * 榜单页/搜索页/监控共用一份内存缓存(未命中时从 localStorage 补水),
 * 同一时刻的并发请求合并成一个,避免搜索一次就把 8 个源重拉一遍。 */
const LIVE_STALE_MS = 5 * 60_000;
const SNAPSHOT_RETRY_MS = 2 * 60_000;

const boardCache = new Map<BoardId, BoardFetchResult>();
const inflight = new Map<BoardId, Promise<BoardFetchResult>>();

/** 缓存新鲜度时间戳(loadedAt 优先,兼容旧结构) */
export function cacheAt(c?: BoardFetchResult | null): number {
  return c ? (c.loadedAt ?? c.fetchedAt) : 0;
}

/** 实时结果缓存 5 分钟;快照兜底结果 2 分钟后再尝试实时 */
export function cacheTtl(c?: BoardFetchResult | null): number {
  return c?.from === 'live' ? LIVE_STALE_MS : SNAPSHOT_RETRY_MS;
}

export function getCachedBoard(id: BoardId): BoardFetchResult | null {
  const hit = boardCache.get(id) ?? loadBoardCache(id);
  if (hit && !boardCache.has(id)) boardCache.set(id, hit);
  return hit ?? null;
}

export function setCachedBoard(id: BoardId, result: BoardFetchResult): void {
  boardCache.set(id, result);
}

export function isBoardFresh(id: BoardId): boolean {
  const c = getCachedBoard(id);
  return Boolean(c && c.items.length > 0 && Date.now() - cacheAt(c) < cacheTtl(c));
}

/** 缓存优先地取单个榜单;force 或缓存过期才走网络,并发调用共享同一请求 */
export function loadBoard(
  id: BoardId,
  options: { force?: boolean; timeoutMs?: number } = {},
): Promise<BoardFetchResult> {
  const pending = inflight.get(id);
  if (pending) return pending;
  if (!options.force && isBoardFresh(id)) return Promise.resolve(getCachedBoard(id)!);
  const task = fetchBoard(id, { timeoutMs: options.timeoutMs })
    .then((result) => {
      setCachedBoard(id, result);
      return result;
    })
    .finally(() => {
      inflight.delete(id);
    });
  inflight.set(id, task);
  return task;
}

export interface SharedFetchOptions extends FetchBoardsOptions {
  force?: boolean;
  /** 每个源就绪即回调(含直接命中缓存的),供调用方渐进出结果 */
  onBoard?: (id: BoardId, result: BoardFetchResult) => void;
}

/** 并发拉取多个榜单,只请求过期/缺数据的源,结果进共享缓存 */
export async function fetchBoardsShared(
  ids: BoardId[],
  options: SharedFetchOptions = {},
): Promise<Record<BoardId, BoardFetchResult>> {
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT;
  const result = {} as Record<BoardId, BoardFetchResult>;
  const pending: BoardId[] = [];
  for (const id of ids) {
    if (!options.force && isBoardFresh(id)) {
      const cached = getCachedBoard(id)!;
      result[id] = cached;
      options.onBoard?.(id, cached);
    } else {
      pending.push(id);
    }
  }

  const concurrency = Math.max(1, options.concurrency ?? 2);
  const gapMs = Math.max(0, options.gapMs ?? 150);
  let cursor = 0;
  async function worker() {
    while (cursor < pending.length) {
      const id = pending[cursor++];
      const fetched = await loadBoard(id, { timeoutMs, force: options.force });
      result[id] = fetched;
      options.onBoard?.(id, fetched);
      if (cursor < pending.length && gapMs) await sleep(gapMs);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length) }, worker));
  return result;
}
