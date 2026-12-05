import { useEffect, useMemo, useState } from 'react';
import type {
  AiAnalysis,
  AiDigest,
  BoardId,
  Focus,
  Importance,
  Keyword,
  WatchResult,
} from '../types';
import { IMPORTANCE_ORDER } from '../types';
import { BOARDS } from '../lib/boards';
import { analyzeBatch, analyzeDigest, analyzeItem, type BatchProgress } from '../lib/ai';
import { clearFocusCache } from '../lib/focus';
import { useMonitorScans } from '../lib/monitor-scans';
import {
  downloadFile,
  focusKey,
  loadFocusResults,
  loadJson,
  loadWatch,
  saveJson,
  uid,
  useLocalState,
  useSettings,
  watchKey,
  removeKey,
} from '../lib/storage';
import { formatDateTime, relativeTime } from '../lib/format';
import { useNotices, notifyBrowser } from '../lib/notices';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Spinner,
  Toggle,
} from '../components/ui';
import { DigestCard } from '../components/digest-card';
import { ScanFeedback, scanEmptyTitle } from '../components/monitor-scan-status';
import { ResultCard } from '../components/result-card';
import { FocusEditor } from '../components/focus-editor';
import { FocusPanel } from '../components/focus-panel';
import {
  DownloadIcon,
  FileTextIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  SearchIcon,
  SparkIcon,
  TargetIcon,
  TrashIcon,
} from '../components/icons';

const SELECT_CLS =
  'h-8 cursor-pointer rounded-btn border-[3px] border-ink bg-surface px-2.5 text-[13px] font-bold text-ink-soft outline-none transition-all duration-100 hover:-translate-y-px hover:bg-paper hover:text-ink hover:shadow-toon-sm focus:shadow-toon-sm';

function ModeSwitch({
  focusMode,
  navigate,
}: {
  focusMode: boolean;
  navigate: (to: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        onClick={() => navigate('monitor')}
        aria-pressed={!focusMode}
        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border-toon px-4 py-1.5 text-[13px] font-black transition-all duration-100 ${
          !focusMode
            ? '-rotate-1 bg-yellow text-ink shadow-toon-sm'
            : 'bg-surface text-ink-soft shadow-toon-sm hover:-translate-x-px hover:-translate-y-px hover:bg-paper hover:text-ink'
        }`}
      >
        <SearchIcon className="size-4" /> 关键词监控
      </button>
      <button
        type="button"
        onClick={() => navigate('monitor?mode=focus')}
        aria-pressed={focusMode}
        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border-toon px-4 py-1.5 text-[13px] font-black transition-all duration-100 ${
          focusMode
            ? '-rotate-1 bg-accent text-white shadow-toon-sm'
            : 'bg-surface text-ink-soft shadow-toon-sm hover:-translate-x-px hover:-translate-y-px hover:bg-paper hover:text-ink'
        }`}
      >
        <SparkIcon className="size-4" /> 关注点推送
      </button>
      <span className="ml-auto hidden text-[11px] font-bold text-muted sm:inline">
        {focusMode ? '自然语言描述 + AI 精排' : '精确关键词匹配 + AI 研判'}
      </span>
    </div>
  );
}

function boardName(source: string): string {
  return BOARDS.find((board) => board.id === source)?.name ?? source;
}

function markdownLink(title: string, url: string): string {
  return `[${title.replace(/[\[\]]/g, '\\$&')}](<${url}>)`;
}

function resultMarkdown(item: WatchResult): string {
  const meta = [
    boardName(item.source),
    item.heatLabel ? `热度 ${item.heatLabel}` : '',
    `捕获于 ${formatDateTime(item.foundAt)}`,
  ]
    .filter(Boolean)
    .join(' · ');
  const ai = item.ai ? ` — ${item.ai.summary}(相关度 ${item.ai.relevance})` : '';
  return `- ${markdownLink(item.title, item.url)} · ${meta}${ai}`;
}

/* ============ 单个关键词的监控面板 ============ */

function KeywordPanel({
  kw,
  onUpdate,
}: {
  kw: Keyword;
  onUpdate: (patch: Partial<Keyword>) => void;
}) {
  const [results] = useLocalState<WatchResult[]>(watchKey(kw.id), []);
  const [settings] = useSettings();
  const [digest, setDigest] = useLocalState<AiDigest | null>('digest:' + kw.id, null);
  const { push } = useNotices();
  const { run, states } = useMonitorScans();
  const status = states[watchKey(kw.id)];
  const scanning = Boolean(status?.scanning);

  const [aiBusy, setAiBusy] = useState(false);
  const [aiProgress, setAiProgress] = useState<BatchProgress | null>(null);
  const [analyzingId, setAnalyzingId] = useState<string | null>(null);
  const [digestBusy, setDigestBusy] = useState(false);
  const [aiError, setAiError] = useState('');
  const [excludeDraft, setExcludeDraft] = useState(kw.exclude ?? '');

  useEffect(() => {
    setExcludeDraft(kw.exclude ?? '');
  }, [kw.exclude]);

  const [fSource, setFSource] = useState<'all' | BoardId>('all');
  const [fImp, setFImp] = useState<'all' | Importance>('all');
  const [fSort, setFSort] = useState<'heat' | 'relevance' | 'time'>('heat');
  const [fText, setFText] = useState('');

  const aiReady = Boolean(settings.openrouterKey);
  const aiConfig = { apiKey: settings.openrouterKey, model: settings.model };

  function storeAnalysis(item: WatchResult, analysis: AiAnalysis) {
    const history = loadWatch(kw.id);
    const previous = history.find((result) => result.id === item.id);
    if (!previous) return;
    saveJson(watchKey(kw.id), history.map((result) =>
      result.id === item.id ? { ...result, ai: analysis } : result,
    ));
    if (!['high', 'urgent'].includes(analysis.importance) || previous.ai?.importance === analysis.importance) return;
    push({
      title: (analysis.importance === 'urgent' ? '【紧急】' : '【重要】') + kw.text,
      body: item.title.slice(0, 60) + ' — ' + analysis.summary,
      keywordId: kw.id,
    });
    if (loadJson<{ browserNotify?: boolean }>('settings', {}).browserNotify) {
      notifyBrowser('热点雷达 · ' + kw.text, item.title.slice(0, 70));
    }
  }

  async function runAi(items: WatchResult[]): Promise<number> {
    if (!aiReady || items.length === 0) return 0;
    setAiBusy(true);
    setAiProgress({ done: 0, total: items.length });
    setAiError('');
    try {
      const { failed } = await analyzeBatch(
        aiConfig,
        kw.text,
        items,
        (item, analysis) => {
          if (analysis) storeAnalysis(item, analysis);
        },
        (p) => setAiProgress(p),
      );
      if (failed > 0) setAiError(`${failed} 条研判失败,可稍后重试。`);
      return failed;
    } catch (error) {
      setAiError(error instanceof Error ? error.message : 'AI 研判失败,请稍后重试');
      return items.length;
    } finally {
      setAiBusy(false);
      setAiProgress(null);
    }
  }

  async function scan() {
    setAiError('');
    const added = await run(kw);
    if (kw.autoAi) await runAi(added.slice(0, 10));
  }

  async function analyzeOne(item: WatchResult) {
    if (!aiReady || analyzingId || scanning || aiBusy || digestBusy) return;
    setAnalyzingId(item.id);
    setAiError('');
    try {
      const analysis = await analyzeItem(aiConfig, kw.text, item);
      storeAnalysis(item, analysis);
    } catch (error) {
      setAiError(error instanceof Error ? error.message : '研判失败,请稍后重试');
    } finally {
      setAnalyzingId(null);
    }
  }

  function commitExclude() {
    const next = excludeDraft.trim();
    if (next !== (kw.exclude ?? '')) onUpdate({ exclude: next || undefined });
  }

  async function generateDigest() {
    if (!aiReady || results.length === 0) return;
    setDigestBusy(true);
    setAiError('');
    try {
      const next = await analyzeDigest(aiConfig, kw.text, results);
      if (loadJson<Keyword[]>('keywords', []).some((keyword) => keyword.id === kw.id)) setDigest(next);
    } catch (error) {
      setAiError(error instanceof Error ? error.message : '简报生成失败,请稍后重试');
    } finally {
      setDigestBusy(false);
    }
  }

  function exportMarkdown() {
    const now = new Date();
    const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
      now.getDate(),
    ).padStart(2, '0')}`;
    const safeName = kw.text.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || 'keyword';
    const lines = [
      `# 热点雷达 · ${kw.text}`,
      '',
      `导出时间:${formatDateTime(now.getTime())}`,
      `累计 ${results.length} 条,已研判 ${analyzedCount} 条`,
    ];

    if (digest) {
      lines.push(
        '',
        '## AI 热点简报',
        '',
        `**${digest.headline}**`,
        '',
        digest.overview,
        '',
        `生成时间:${formatDateTime(digest.generatedAt)} · 基于 ${digest.covered} 条`,
      );
      if (digest.points.length > 0) {
        lines.push('', '### 关键进展', '');
        digest.points.forEach((point) => lines.push(`- ${point.text}`));
      }
      if (digest.watch.length > 0) {
        lines.push('', '### 接下来关注', '');
        digest.watch.forEach((item) => lines.push(`- ${item}`));
      }
    }

    lines.push('', '## 命中内容', '');
    const groups = [
      { label: '紧急', list: filtered.filter((item) => item.ai?.importance === 'urgent') },
      { label: '重要', list: filtered.filter((item) => item.ai?.importance === 'high') },
      { label: '一般', list: filtered.filter((item) => item.ai?.importance === 'medium') },
      { label: '边缘', list: filtered.filter((item) => item.ai?.importance === 'low') },
      { label: '未研判', list: filtered.filter((item) => !item.ai) },
    ];
    const hasContent = groups.some((group) => group.list.length > 0);
    if (!hasContent) {
      lines.push('_(当前过滤条件下没有内容)_');
    } else {
      groups.forEach((group) => {
        if (group.list.length === 0) return;
        lines.push(`### ${group.label}`, '');
        group.list.forEach((item) => lines.push(resultMarkdown(item)));
        lines.push('');
      });
    }

    downloadFile(`hot-radar-${safeName}-${stamp}.md`, lines.join('\n'), 'text/markdown');
  }

  const filtered = useMemo(() => {
    let list = results;
    if (fSource !== 'all') list = list.filter((r) => r.source === fSource);
    if (fImp !== 'all') list = list.filter((r) => r.ai?.importance === fImp);
    const query = fText.trim().toLowerCase();
    if (query) {
      list = list.filter((r) =>
        `${r.title} ${r.ai?.summary ?? ''}`.toLowerCase().includes(query),
      );
    }
    const sorted = [...list];
    if (fSort === 'relevance') sorted.sort((a, b) => (b.ai?.relevance ?? -1) - (a.ai?.relevance ?? -1));
    else if (fSort === 'time') sorted.sort((a, b) => b.foundAt - a.foundAt);
    else sorted.sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0));
    return sorted;
  }, [results, fSource, fImp, fSort, fText]);

  const analyzedCount = results.filter((r) => r.ai).length;
  const pendingAi = results.filter((r) => !r.ai).slice(0, 12);

  return (
    <div className="space-y-4">
      {/* 面板头 */}
      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <TargetIcon className="size-6 shrink-0" />
              <h2 className="break-all text-lg font-black tracking-tight">{kw.text}</h2>
              {kw.paused && <Badge tone="neutral">已暂停</Badge>}
            </div>
            <p className="mt-1 text-xs font-semibold text-ink-soft">
              累计 {results.length} 条{(aiReady || analyzedCount > 0) && ` · 已研判 ${analyzedCount} 条`}
              {kw.lastScanAt && ` · 上次扫描 ${relativeTime(kw.lastScanAt)}`}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              onClick={scan}
              disabled={scanning || kw.paused || aiBusy || digestBusy || !!analyzingId}
            >
              {scanning ? <Spinner className="size-4" /> : <SearchIcon className="size-4" />}
              {scanning ? '扫描中…' : '立即扫描'}
            </Button>
            <Button
              onClick={() => runAi(pendingAi)}
              disabled={aiBusy || digestBusy || scanning || !aiReady || !!analyzingId || pendingAi.length === 0}
              title={aiReady ? '批量研判尚未分析的命中内容' : '请先在设置中配置 AI 密钥'}
            >
              {aiBusy ? <Spinner className="size-4" /> : <SparkIcon className="size-4" />}
              AI 研判{pendingAi.length > 0 ? ` ${pendingAi.length} 条` : ''}
            </Button>
            <Button
              onClick={generateDigest}
              disabled={digestBusy || aiBusy || scanning || !aiReady || !!analyzingId || results.length === 0}
              title={aiReady ? '基于当前结果生成一份热点简报' : '请先在设置中配置 AI 密钥'}
            >
              {digestBusy ? <Spinner className="size-4" /> : <FileTextIcon className="size-4" />}
              AI 简报
            </Button>
            <Button
              onClick={exportMarkdown}
              disabled={results.length === 0}
              title="导出当前过滤结果为 Markdown"
            >
              <DownloadIcon className="size-4" /> 导出
            </Button>
          </div>
        </div>

        <ScanFeedback status={status} />

        {/* AI 进度条 */}
        {aiBusy && aiProgress && (
          <div className="mt-3">
            <div className="h-3 overflow-hidden rounded-full border-toon-sm bg-surface">
              <div
                className="h-full rounded-full bg-teal transition-all duration-300"
                style={{ width: `${(aiProgress.done / Math.max(1, aiProgress.total)) * 100}%` }}
              />
            </div>
            <p className="mt-1 text-xs font-bold text-muted">
              AI 研判中 {aiProgress.done}/{aiProgress.total}
              {aiProgress.current && ` · ${aiProgress.current.slice(0, 30)}…`}
            </p>
          </div>
        )}

        {aiError && (
          <p className="mt-2 text-xs font-bold text-danger" role="status">
            {aiError}
          </p>
        )}

        <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 border-t-[3px] border-dashed border-ink/15 pt-3">
          {aiReady && (
            <Toggle
              checked={kw.autoAi}
              onChange={(v) => onUpdate({ autoAi: v })}
              label="手动扫描后自动研判"
            />
          )}
          <label className="flex items-center gap-1.5 text-xs font-bold text-ink-soft">
            排除词
            <input
              value={excludeDraft}
              onChange={(e) => setExcludeDraft(e.target.value)}
              onBlur={commitExclude}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur();
              }}
              placeholder="广告,抽奖"
              aria-label="排除词,逗号分隔"
              title="影响后续扫描，逗号或空格分隔"
              maxLength={200}
              className="h-7 w-32 rounded-[9px] border-[2.5px] border-ink bg-surface px-2 text-xs font-bold text-ink outline-none placeholder:font-medium placeholder:text-muted focus:shadow-toon-sm"
            />
          </label>
          {!aiReady && (
            <a href="#/settings" className="text-xs font-bold text-ink underline underline-offset-2">配置 AI（可选）</a>
          )}
        </div>
      </Card>

      {digest && (
        <DigestCard
          digest={digest}
          busy={digestBusy}
          aiReady={aiReady}
          hasResults={results.length > 0}
          onGenerate={generateDigest}
        />
      )}

      {/* 过滤条 */}
      {results.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={fText}
            onChange={(e) => setFText(e.target.value)}
            placeholder="搜索标题或摘要"
            aria-label="过滤监控结果"
            className="h-8 w-32 rounded-btn border-[3px] border-ink bg-surface px-2.5 text-[13px] font-bold text-ink outline-none placeholder:font-medium placeholder:text-muted focus:shadow-toon-sm"
          />
          <select
            aria-label="按来源筛选"
            value={fSource}
            onChange={(e) => setFSource(e.target.value as typeof fSource)}
            className={SELECT_CLS}
          >
            <option value="all">全部来源</option>
            {BOARDS.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          <select
            aria-label="按重要度筛选"
            value={fImp}
            onChange={(e) => setFImp(e.target.value as typeof fImp)}
            className={SELECT_CLS}
          >
            <option value="all">全部重要度</option>
            {IMPORTANCE_ORDER.map((i) => (
              <option key={i} value={i}>
                {{ urgent: '紧急', high: '重要', medium: '一般', low: '边缘' }[i]}
              </option>
            ))}
          </select>
          <select
            aria-label="监控结果排序"
            value={fSort}
            onChange={(e) => setFSort(e.target.value as typeof fSort)}
            className={SELECT_CLS}
          >
            <option value="heat">按热度</option>
            <option value="relevance">按相关度</option>
            <option value="time">按捕获时间</option>
          </select>
          <span className="ml-auto font-mono text-xs font-bold text-muted">{filtered.length} 条</span>
        </div>
      )}

      {/* 结果列表 */}
      <Card>
        {filtered.length === 0 ? (
          <EmptyState
            icon={<TargetIcon className="size-7" />}
            title={results.length === 0 ? scanEmptyTitle(status, kw.lastScanAt) : '当前筛选条件下没有内容'}
            desc={results.length > 0
              ? '可以更改来源、重要度或搜索词。'
              : kw.paused ? '恢复监控后可继续扫描。'
              : !scanning && !kw.lastScanAt && !status?.error ? '点击上方「立即扫描」查找各平台的相关内容。'
              : undefined}
          />
        ) : (
          filtered.map((item) => (
            <ResultCard
              key={item.id}
              item={item}
              onAnalyze={aiReady ? analyzeOne : undefined}
              analyzing={analyzingId === item.id}
              analysisDisabled={!!analyzingId || scanning || aiBusy || digestBusy}
              isNew={status?.added.some((result) => result.id === item.id)}
            />
          ))
        )}
      </Card>
    </div>
  );
}

function MonitorRuleRow({
  name, selected, paused, count, lastScanAt, onSelect, onToggle, onDelete,
}: {
  name: string;
  selected: boolean;
  paused: boolean;
  count: number;
  lastScanAt?: number;
  onSelect: () => void;
  onToggle: () => void;
  onDelete: () => void;
}) {
  const action = paused ? '恢复监控' : '暂停监控';
  return (
    <div className={'flex items-center gap-1 rounded-nav border-[3px] px-1 ' +
      (selected ? 'border-ink bg-yellow shadow-toon-sm' : 'border-transparent hover:bg-paper')}>
      <button
        type="button"
        onClick={onSelect}
        aria-current={selected ? 'true' : undefined}
        title={name}
        className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-btn px-2 py-1 text-left focus-visible:outline-2 focus-visible:outline-ink"
      >
        <span aria-hidden="true" className={'size-2.5 shrink-0 rounded-full ' + (paused ? 'bg-muted' : 'bg-teal')} />
        <span className="min-w-0">
          <span className="block truncate text-sm font-extrabold text-ink">{name}</span>
          <span className="block text-xs font-semibold text-ink-soft">
            {paused ? '已暂停 · ' : ''}{count} 条{lastScanAt ? ' · ' + relativeTime(lastScanAt) : ''}
          </span>
        </span>
      </button>
      <button type="button" onClick={onToggle} title={action} aria-label={action + ' ' + name}
        className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-btn text-ink hover:bg-surface lg:size-9">
        {paused ? <PlayIcon className="size-4" /> : <PauseIcon className="size-4" />}
      </button>
      <button type="button" onClick={onDelete} title="删除" aria-label={'删除 ' + name}
        className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-btn text-ink hover:bg-surface hover:text-danger lg:size-9">
        <TrashIcon className="size-4" />
      </button>
    </div>
  );
}

function AutoScanInfo({ minutes }: { minutes: number }) {
  return (
    <p className="px-1 text-xs font-semibold text-ink-soft">
      {minutes > 0 ? '自动扫描：每 ' + minutes + ' 分钟' : '自动扫描已关闭'}
      {' · '}<a href="#/settings" className="underline underline-offset-2">扫描设置</a>
    </p>
  );
}

/* ============ 监控页 ============ */

export default function MonitorPage({
  params,
  navigate,
}: {
  params: Record<string, string>;
  navigate: (to: string) => void;
}) {
  const [keywords, setKeywords] = useLocalState<Keyword[]>('keywords', []);
  const [focuses, setFocuses] = useLocalState<Focus[]>('focuses', []);
  const [settings] = useSettings();
  const [draft, setDraft] = useState('');
  const [keywordError, setKeywordError] = useState('');
  const [editingFocus, setEditingFocus] = useState<Focus | 'new' | null>(null);

  useEffect(() => {
    setEditingFocus(null);
  }, [params.focus, params.kw, params.mode]);

  const valid = params.kw && keywords.some((k) => k.id === params.kw);
  const selectedId = valid ? params.kw : keywords[0]?.id;
  const selected = keywords.find((k) => k.id === selectedId);

  const focusMode = Boolean(params.focus) || params.mode === 'focus';
  const validFocus = params.focus && focuses.some((f) => f.id === params.focus);
  const selectedFocusId = validFocus ? params.focus : focuses[0]?.id;
  const selectedFocus = focuses.find((f) => f.id === selectedFocusId);

  function addKeyword() {
    const text = draft.trim();
    if (!text) {
      setKeywordError('请输入要监控的关键词。');
      return;
    }
    const existing = keywords.find((keyword) => keyword.text.toLowerCase() === text.toLowerCase());
    if (existing) {
      setKeywordError('该关键词已存在，已切换到原监控。');
      navigate('monitor?kw=' + encodeURIComponent(existing.id));
      return;
    }
    const kw: Keyword = {
      id: uid(),
      text,
      paused: false,
      autoAi: true,
      createdAt: Date.now(),
    };
    setKeywords((list) => [kw, ...list]);
    setDraft('');
    setKeywordError('');
    navigate(`monitor?kw=${kw.id}`);
  }

  function updateKeyword(id: string, patch: Partial<Keyword>) {
    setKeywords((list) => list.map((k) => (k.id === id ? { ...k, ...patch } : k)));
  }

  function deleteKeyword(id: string) {
    if (!confirm('删除该关键词及其全部监控历史?')) return;
    removeKey(watchKey(id));
    removeKey(`digest:${id}`);
    setKeywords((list) => list.filter((k) => k.id !== id));
    if (selectedId === id) navigate('monitor');
  }

  function saveFocus(next: Focus) {
    setFocuses((list) => {
      const exists = list.some((focus) => focus.id === next.id);
      return exists ? list.map((focus) => (focus.id === next.id ? { ...next, paused: focus.paused, lastScanAt: focus.lastScanAt } : focus)) : [next, ...list];
    });
    setEditingFocus(null);
    navigate(`monitor?focus=${next.id}`);
  }

  function updateFocus(id: string, patch: Partial<Focus>) {
    setFocuses((list) =>
      list.map((focus) => (focus.id === id ? { ...focus, ...patch } : focus)),
    );
  }

  function deleteFocus(id: string) {
    if (!confirm('删除该关注点及其全部历史?')) return;
    removeKey(focusKey(id));
    removeKey(`digest:focus:${id}`);
    clearFocusCache(id);
    setFocuses((list) => list.filter((focus) => focus.id !== id));
    if (editingFocus !== 'new' && editingFocus?.id === id) setEditingFocus(null);
    if (selectedFocusId === id) navigate('monitor?mode=focus');
  }

  if (focusMode) {
    return (
      <div className="grid animate-rise gap-4 lg:grid-cols-[270px_1fr]">
        <div className="lg:col-span-2">
          <ModeSwitch focusMode navigate={navigate} />
        </div>

        <div className={editingFocus ? 'hidden space-y-3 lg:block' : 'space-y-3'}>
          <Card className="p-3">
            <Button
              variant="primary"
              className="w-full"
              onClick={() => setEditingFocus('new')}
              disabled={editingFocus === 'new'}
            >
              <PlusIcon className="size-4" /> 新建关注点
            </Button>
          </Card>

          {focuses.length > 0 && (
            <Card className="space-y-1 p-1.5">
              {focuses.map((focus) => (
                <MonitorRuleRow
                  key={focus.id}
                  name={focus.name}
                  selected={focus.id === selectedFocusId && !editingFocus}
                  paused={focus.paused}
                  count={loadFocusResults(focus.id).length}
                  lastScanAt={focus.lastScanAt}
                  onSelect={() => {
                    setEditingFocus(null);
                    navigate('monitor?focus=' + encodeURIComponent(focus.id));
                  }}
                  onToggle={() => updateFocus(focus.id, { paused: !focus.paused })}
                  onDelete={() => deleteFocus(focus.id)}
                />
              ))}
            </Card>
          )}
          <AutoScanInfo minutes={settings.autoScanMinutes} />
        </div>

        <div className="min-w-0">
          {editingFocus ? (
            <FocusEditor
              key={editingFocus === 'new' ? 'new' : editingFocus.id}
              focus={editingFocus === 'new' ? null : editingFocus}
              settings={settings}
              onSave={saveFocus}
              onCancel={() => setEditingFocus(null)}
            />
          ) : selectedFocus ? (
            <FocusPanel
              key={selectedFocus.id}
              focus={selectedFocus}
              settings={settings}
              onEdit={() => setEditingFocus(selectedFocus)}
            />
          ) : (
            <Card>
              <EmptyState
                icon={<SparkIcon className="size-7" />}
                title="还没有关注点"
                desc="描述你关心的主题。保存后即可用标签扫描，接入 AI 后还可以按相关度筛选。"
              />
            </Card>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="grid animate-rise gap-4 lg:grid-cols-[270px_1fr]">
      <div className="lg:col-span-2">
        <ModeSwitch focusMode={false} navigate={navigate} />
      </div>

      {/* 关键词列表 */}
      <div className="space-y-3">
        <Card className="p-3">
          <form className="flex gap-2" onSubmit={(event) => {
            event.preventDefault();
            addKeyword();
          }}>
            <input
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                setKeywordError('');
              }}
              placeholder="例如 Claude"
              aria-label="新建监控关键词"
              maxLength={120}
              required
              className="min-w-0 flex-1 rounded-btn border-[3px] border-ink bg-surface px-3 text-sm font-bold outline-none placeholder:font-medium placeholder:text-ink-soft focus:shadow-toon-sm"
            />
            <Button variant="primary" type="submit" aria-label="添加关键词">
              添加
            </Button>
          </form>
          {keywordError && <p role="status" className="mt-2 text-xs font-semibold text-ink-soft">{keywordError}</p>}
        </Card>

        {keywords.length > 0 && (
          <Card className="space-y-1 p-1.5">
            {keywords.map((keyword) => (
              <MonitorRuleRow
                key={keyword.id}
                name={keyword.text}
                selected={keyword.id === selectedId}
                paused={keyword.paused}
                count={loadWatch(keyword.id).length}
                lastScanAt={keyword.lastScanAt}
                onSelect={() => navigate('monitor?kw=' + encodeURIComponent(keyword.id))}
                onToggle={() => updateKeyword(keyword.id, { paused: !keyword.paused })}
                onDelete={() => deleteKeyword(keyword.id)}
              />
            ))}
          </Card>
        )}
        <AutoScanInfo minutes={settings.autoScanMinutes} />
      </div>

      {/* 右侧面板 */}
      {selected ? (
        <KeywordPanel
          key={selected.id}
          kw={selected}
          onUpdate={(patch) => updateKeyword(selected.id, patch)}
        />
      ) : (
        <Card>
          <EmptyState
            icon={<TargetIcon className="size-7" />}
            title="添加关键词开始监控"
            desc="从各平台热榜与 Hacker News 查找包含关键词的内容，记录新命中。"
          />
        </Card>
      )}
    </div>
  );
}
