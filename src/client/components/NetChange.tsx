// difit fork (diff stats): "net (+added −removed)", the net colored by its sign.

import { formatCount } from '../utils/diffStats';

interface NetChangeProps {
  added: number;
  removed: number;
  /** Formats an absolute (non-negative) amount. */
  format?: (value: number) => string;
  /** Hide the "(+added −removed)" part, e.g. when it would only repeat the net. */
  showBreakdown?: boolean;
  /** Class for the net amount (size / weight); the breakdown is always smaller. */
  netClassName?: string;
  breakdownClassName?: string;
}

function netColorClass(net: number): string {
  if (net > 0) return 'text-github-accent';
  if (net < 0) return 'text-github-danger';
  return 'text-github-text-muted';
}

export function NetChange({
  added,
  removed,
  format = formatCount,
  showBreakdown = true,
  netClassName = 'font-medium',
  breakdownClassName = 'text-xs',
}: NetChangeProps) {
  const net = added - removed;
  const sign = net > 0 ? '+' : net < 0 ? '−' : '±';
  return (
    <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap tabular-nums">
      <span className={`${netColorClass(net)} ${netClassName}`}>
        {sign}
        {format(Math.abs(net))}
      </span>
      {showBreakdown && (
        <span className={`text-github-text-muted ${breakdownClassName}`}>
          (<span className="text-github-accent">+{format(added)}</span>{' '}
          <span className="text-github-danger">−{format(removed)}</span>)
        </span>
      )}
    </span>
  );
}
