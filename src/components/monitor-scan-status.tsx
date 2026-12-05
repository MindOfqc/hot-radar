import { boardMeta } from '../lib/boards';
import type { MonitorScanStatus } from '../lib/monitor-scans';
import { Badge } from './ui';

export function ScanFeedback({ status, candidateLabel = '匹配' }: {
  status?: MonitorScanStatus;
  candidateLabel?: string;
}) {
  if (!status) return null;
  if (status.scanning) {
    return <p className="mt-3 text-sm font-semibold text-ink-soft" role="status">正在扫描所选数据源…</p>;
  }
  const { sources, added, matched, pending, error } = status;
  if (!sources.length && !error) return null;
  const failed = sources.filter((source) => !source.ok || source.partial).length;
  const hasSnapshot = sources.some((source) => source.snapshot);
  const checked = sources.some((source) => source.ok);
  return (
    <div className="mt-3 space-y-2">
      <div role="status" className="space-y-1 text-sm font-semibold text-ink-soft">
        {checked && (
          <p>
            {failed > 0 ? '部分来源不可用' : '扫描完成'} · {matched} 条{candidateLabel} · {added.length} 条新增
            {hasSnapshot && ' · 含快照数据'}
          </p>
        )}
        {error && <p className="break-words text-ink">{error}</p>}
        {!!pending && <p>另有 {pending} 条候选等待下次精排。</p>}
      </div>
      {!!sources.length && (
        <details className="text-xs font-semibold text-ink-soft">
          <summary className="w-fit cursor-pointer py-1">查看来源状态</summary>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {sources.map((stat) => (
              <Badge key={stat.source} tone={!stat.ok || stat.partial ? 'warn' : 'neutral'}>
                {boardMeta(stat.source).name} {stat.ok ? `${stat.matched} 条` : '不可用'}
                {stat.snapshot ? ' · 快照' : stat.partial ? ' · 部分结果' : ''}
              </Badge>
            ))}
          </div>
        </details>
      )}
    </div>
  );
}

export function scanEmptyTitle(status: MonitorScanStatus | undefined, lastScanAt?: number) {
  if (status?.scanning) return '正在扫描';
  if (status?.error && !status.sources.some((source) => source.ok)) return '暂时无法获取结果';
  if (lastScanAt) return '暂无命中内容';
  return '还没有扫描记录';
}
