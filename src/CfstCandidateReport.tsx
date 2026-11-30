import { Button } from '@/components/ui/button'
import type { CfstCandidatePreview } from '@/desktop/contract'

const counts = new Intl.NumberFormat('zh-CN')

export function CfstCandidateReport({
  result,
  onSelectLine,
}: {
  result: CfstCandidatePreview
  onSelectLine: (line: number) => void
}) {
  return (
    <section
      className="cfst-candidate-report flex max-h-36 shrink-0 flex-col gap-1.5 overflow-y-auto rounded-md border border-border p-2.5"
      aria-label="候选检查结果"
      aria-live="polite"
    >
      <output className="cfst-candidate-total font-semibold">
        {result.total === null
          ? `发现 ${counts.format(result.issueCount)} 处错误`
          : `本轮候选 ${counts.format(result.total)} 个`}
      </output>
      <dl className="cfst-candidate-counts grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-2 gap-y-1">
        <dt className="cfst-candidate-source">直接 IP</dt>
        <dd className="cfst-candidate-count text-right tabular-nums">
          {counts.format(result.direct)}
        </dd>
        {result.ipv4Cidr !== '0' && (
          <>
            <dt className="cfst-candidate-source">IPv4 网段覆盖</dt>
            <dd className="cfst-candidate-count text-right tabular-nums">
              {counts.format(BigInt(result.ipv4Cidr))}
            </dd>
          </>
        )}
        {result.ipv6Cidr !== '0' && (
          <>
            <dt className="cfst-candidate-source">IPv6 网段覆盖</dt>
            <dd className="cfst-candidate-count max-w-[24ch] text-right break-all tabular-nums">
              {counts.format(BigInt(result.ipv6Cidr))}
            </dd>
          </>
        )}
        {result.subscriptions.map(({ line, valid }) => (
          <div
            key={line}
            className="cfst-candidate-subscription col-span-full grid grid-cols-subgrid items-baseline"
          >
            <dt className="cfst-candidate-source">
              <Button
                className="cfst-candidate-source-line h-auto px-0"
                type="button"
                variant="link"
                size="xs"
                onClick={() => onSelectLine(line)}
              >
                第 {line} 行订阅
              </Button>
            </dt>
            <dd className="cfst-candidate-count text-right tabular-nums">{counts.format(valid)}</dd>
          </div>
        ))}
      </dl>
      {result.issues.length > 0 && (
        <ul className="cfst-candidate-issues flex flex-col gap-1 text-destructive">
          {result.issues.map(({ line, message }) => (
            <li className="cfst-candidate-issue" key={line}>
              <Button
                className="cfst-candidate-issue-line mr-1 h-auto px-0 text-current"
                type="button"
                variant="link"
                size="xs"
                onClick={() => onSelectLine(line)}
              >
                第 {line} 行
              </Button>
              {message}
            </li>
          ))}
          {result.issueCount > result.issues.length && (
            <li className="cfst-candidate-issues-remaining">
              另有 {counts.format(result.issueCount - result.issues.length)} 处错误
            </li>
          )}
        </ul>
      )}
    </section>
  )
}
