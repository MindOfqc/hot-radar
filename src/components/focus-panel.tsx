import { useMemo, useState } from 'react';
import type {
  AiDigest,
  BoardId,
  Focus,
  FocusHit,
  Importance,
  Settings,
} from '../types';
import { IMPORTANCE_ORDER } from '../types';
import { BOARDS } from '../lib/boards';
import { analyzeDigest } from '../lib/ai';
import { useMonitorScans } from '../lib/monitor-scans';
import { focusKey, loadJson, useLocalState } from '../lib/storage';
import { relativeTime } from '../lib/format';
import { Badge, Button, Card, EmptyState, Spinner } from './ui';
import { DigestCard } from './digest-card';
import { ScanFeedback, scanEmptyTitle } from './monitor-scan-status';
import { ResultCard } from './result-card';
import { FileTextIcon, SearchIcon, SparkIcon } from './icons';

const SELECT_CLS =
  'h-8 cursor-pointer rounded-btn border-[3px] border-ink bg-surface px-2.5 text-[13px] font-bold text-ink-soft outline-none transition-all duration-100 hover:-translate-y-px hover:bg-paper hover:text-ink hover:shadow-toon-sm focus:shadow-toon-sm';

export function FocusPanel({
  focus,
  settings,
  onEdit,
}: {
  focus: Focus;
  settings: Settings;
  onEdit: () => void;
}) {
  const [results] = useLocalState<FocusHit[]>(focusKey(focus.id), []);
  const [digest, setDigest] = useLocalState<AiDigest | null>(`digest:focus:${focus.id}`, null);
  const { run, states } = useMonitorScans();
  const status = states[focusKey(focus.id)];
  const scanning = Boolean(status?.scanning);
  const [digestBusy, setDigestBusy] = useState(false);
  const [error, setError] = useState('');

  const [fSource, setFSource] = useState<'all' | BoardId>('all');
  const [fImp, setFImp] = useState<'all' | Importance>('all');
  const [fSort, setFSort] = useState<'score' | 'heat' | 'time'>('score');
  const [fText, setFText] = useState('');

  const aiReady = Boolean(settings.openrouterKey);

  function scan() {
    setError('');
    void run(focus);
  }

  async function generateDigest() {
    if (!aiReady || results.length === 0) return;
    setDigestBusy(true);
    setError('');
    try {
      const next = await analyzeDigest(
        { apiKey: settings.openrouterKey, model: settings.model },
        focus.name + '（' + focus.description + '）',
        results,
      );
      if (loadJson<Focus[]>('focuses', []).some((rule) => rule.id === focus.id)) setDigest(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : '简报生成失败，请稍后重试');
    } finally {
      setDigestBusy(false);
    }
  }

  const filtered = useMemo(() => {
    let list = results;
    if (fSource !== 'all') list = list.filter((item) => item.source === fSource);
    if (fImp !== 'all') list = list.filter((item) => item.ai?.importance === fImp);
    const query = fText.trim().toLowerCase();
    if (query) {
      list = list.filter((item) =>
        `${item.title} ${item.ai?.summary ?? ''}`.toLowerCase().includes(query),
      );
    }
    const sorted = [...list];
    if (fSort === 'score') {
      sorted.sort((a, b) => (b.ai?.relevance ?? -1) - (a.ai?.relevance ?? -1));
    } else if (fSort === 'time') {
      sorted.sort((a, b) => b.foundAt - a.foundAt);
    } else {
      sorted.sort((a, b) => (b.heat ?? 0) - (a.heat ?? 0));
    }
    return sorted;
  }, [results, fSource, fImp, fSort, fText]);

  const analyzedCount = results.filter((item) => item.ai).length;
  const tagOnlyCount = results.length - analyzedCount;
  const aiOff = !focus.autoAi;
  const aiUnavailable = !aiReady;

  return (
    <div className="space-y-4">
      <Card className="p-4 sm:p-5">
        <div className="space-y-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <span className="grid size-9 shrink-0 -rotate-3 place-items-center rounded-blob-2 border-toon bg-yellow-soft shadow-toon-sm">
                <SparkIcon className="size-5" />
              </span>
              <h2 className="break-all text-lg font-black tracking-tight">{focus.name}</h2>
              <Button size="sm" onClick={onEdit} disabled={scanning || digestBusy} className="ml-auto shrink-0">
                编辑
              </Button>
            </div>
            <p className="mt-1.5 max-w-2xl break-words text-[13px] font-semibold leading-relaxed text-ink-soft">
              {focus.description}
            </p>
            <p className="mt-1 text-xs font-semibold text-ink-soft">
              累计 {results.length} 条
              {analyzedCount > 0 && ` · AI 精排 ${analyzedCount} 条`}
              {tagOnlyCount > 0 && ` · 标签命中 ${tagOnlyCount} 条`}
              {focus.paused && ' · 已暂停'}
              {focus.lastScanAt ? ` · 上次扫描 ${relativeTime(focus.lastScanAt)}` : ''}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              onClick={scan}
              disabled={scanning || digestBusy || focus.paused}
            >
              {scanning ? <Spinner className="size-4" /> : <SearchIcon className="size-4" />}
              {scanning ? '扫描中…' : '立即扫描'}
            </Button>
            <Button
              onClick={generateDigest}
              disabled={digestBusy || scanning || !aiReady || results.length === 0}
              title={aiReady ? '基于当前关注点结果生成简报' : '请先在设置中配置 AI 密钥'}
            >
              {digestBusy ? <Spinner className="size-4" /> : <FileTextIcon className="size-4" />}
              AI 简报
            </Button>
          </div>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          {aiReady && focus.autoAi && <Badge tone="accent">≥ {focus.minScore} 分</Badge>}
          {focus.tags.map((tag) => (
            <Badge key={tag} tone="neutral">
              <span className="break-all">{tag}</span>
            </Badge>
          ))}
          {focus.exclude && <span className="min-w-0 break-all text-xs font-semibold text-ink-soft">排除：{focus.exclude}</span>}
          <span className="text-xs font-semibold text-ink-soft">
            {aiUnavailable || aiOff ? '按标签匹配' : 'AI 精排已开启，每轮最多 20 条候选'}
          </span>
          {aiUnavailable && <a href="#/settings" className="text-xs font-bold text-ink underline underline-offset-2">配置 AI（可选）</a>}
        </div>

        <p className="mt-2 text-xs font-semibold text-ink-soft">来源：{BOARDS
          .filter((board) => focus.sources.includes(board.id))
          .map((board) => board.name).join('、')}</p>

        <ScanFeedback status={status} candidateLabel="候选" />

        {error && (
          <p className="mt-2 text-xs font-bold text-danger" role="status">
            {error}
          </p>
        )}
      </Card>

      {digest && (
        <DigestCard
          digest={digest}
          busy={digestBusy}
          aiReady={aiReady}
          hasResults={results.length > 0}
          title="AI 关注点简报"
          onGenerate={generateDigest}
        />
      )}

      {results.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <input
            value={fText}
            onChange={(e) => setFText(e.target.value)}
            placeholder="搜索标题或摘要"
            aria-label="过滤关注点结果"
            className="h-8 w-32 rounded-btn border-[3px] border-ink bg-surface px-2.5 text-[13px] font-bold text-ink outline-none placeholder:font-medium placeholder:text-muted focus:shadow-toon-sm"
          />
          <select
            value={fSource}
            onChange={(e) => setFSource(e.target.value as typeof fSource)}
            className={SELECT_CLS}
            aria-label="按来源过滤关注点结果"
          >
            <option value="all">全部来源</option>
            {BOARDS.map((board) => (
              <option key={board.id} value={board.id}>
                {board.name}
              </option>
            ))}
          </select>
          <select
            value={fImp}
            onChange={(e) => setFImp(e.target.value as typeof fImp)}
            className={SELECT_CLS}
            aria-label="按重要度过滤关注点结果"
          >
            <option value="all">全部重要度</option>
            {IMPORTANCE_ORDER.map((level) => (
              <option key={level} value={level}>
                {{ urgent: '紧急', high: '重要', medium: '一般', low: '边缘' }[level]}
              </option>
            ))}
          </select>
          <select
            value={fSort}
            onChange={(e) => setFSort(e.target.value as typeof fSort)}
            className={SELECT_CLS}
            aria-label="关注点结果排序"
          >
            <option value="score">按精排分</option>
            <option value="heat">按热度</option>
            <option value="time">按捕获时间</option>
          </select>
          <span className="ml-auto font-mono text-xs font-bold text-muted">
            {filtered.length} 条
          </span>
        </div>
      )}

      <Card>
        {filtered.length === 0 ? (
          <EmptyState
            icon={<SparkIcon className="size-7" />}
            title={results.length === 0 ? scanEmptyTitle(status, focus.lastScanAt) : '当前筛选条件下没有内容'}
            desc={results.length > 0
              ? '可以更改来源、重要度或搜索词。'
              : focus.paused ? '恢复监控后可继续扫描。'
              : !scanning && !focus.lastScanAt && !status?.error ? '点击上方「立即扫描」，查找符合标签和来源设置的内容。'
              : undefined}
          />
        ) : (
          filtered.map((item) => (
            <ResultCard
              key={item.id}
              item={item}
              isNew={status?.added.some((result) => result.id === item.id)}
              badge={
                item.matchedBy === 'tag' ? (
                  <Badge tone="neutral">标签命中</Badge>
                ) : (
                  <Badge tone="accent">
                    精排 {item.ai?.relevance ?? '-'}
                  </Badge>
                )
              }
            />
          ))
        )}
      </Card>
    </div>
  );
}
