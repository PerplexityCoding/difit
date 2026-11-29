/**
 * difit fork (claude replies): the header pill (`● Claude (~/proj)` /
 * `○ not connected`) and the **Send to Claude (N)** button.
 */
import { Send } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { ClaudeBridgeInfo, ClaudeConnectionState } from '../../../types/claudeReplies.js';
import { Tooltip } from '../Tooltip';

import { useClaudeRepliesContext } from './ClaudeRepliesContext';

/** How long the inline send result stays visible. */
const RESULT_VISIBLE_MS = 4_000;

function timeOf(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function bridgeLine(bridge: ClaudeBridgeInfo): string {
  const time = timeOf(bridge.connectedAt);
  const kind = bridge.kind === 'wait' ? ' [comment wait]' : '';
  return `${bridge.active ? 'active' : 'standby'}: ${bridge.label}${kind}${time ? ` (${time})` : ''}`;
}

function LaunchHint({ connection }: { connection: ClaudeConnectionState }) {
  return (
    <div className="max-w-sm space-y-1 text-left">
      <div>Start Claude Code in this repository with</div>
      <code className="block whitespace-pre-wrap break-all font-mono text-[11px]">
        {connection.launchCommand}
      </code>
      <div className="text-github-text-secondary">(difit mcp install sets it up)</div>
    </div>
  );
}

function PillTooltip({ connection }: { connection: ClaudeConnectionState }) {
  if (!connection.connected) return <LaunchHint connection={connection} />;
  return (
    <div className="space-y-0.5 text-left">
      {connection.bridges.map((bridge) => (
        <div key={bridge.id}>{bridgeLine(bridge)}</div>
      ))}
    </div>
  );
}

export function SendToClaudeButton() {
  const claude = useClaudeRepliesContext();
  const [isSending, setIsSending] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const resultTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (resultTimerRef.current) clearTimeout(resultTimerRef.current);
    },
    [],
  );

  if (!claude?.available || !claude.connection) return null;
  const { connection, unsentCount } = claude;
  const active = connection.bridges.find((bridge) => bridge.active) ?? connection.bridges[0];
  const connected = connection.connected;
  const disabled = !connected || unsentCount === 0 || isSending;

  const showResult = (next: { ok: boolean; text: string }) => {
    setResult(next);
    if (resultTimerRef.current) clearTimeout(resultTimerRef.current);
    resultTimerRef.current = setTimeout(() => setResult(null), RESULT_VISIBLE_MS);
  };

  const handleSend = async () => {
    if (disabled) return;
    setIsSending(true);
    try {
      const outcome = await claude.sendAll();
      if (!outcome.ok) {
        showResult({ ok: false, text: outcome.error });
      } else if (outcome.response.sent.length === 0) {
        showResult({ ok: false, text: 'nothing to send' });
      } else {
        const count = outcome.response.sent.length;
        showResult({ ok: true, text: `sent ${count} thread${count === 1 ? '' : 's'}` });
      }
    } finally {
      setIsSending(false);
    }
  };

  const label = unsentCount > 0 ? `Send to Claude (${unsentCount})` : 'Send to Claude';
  const button = (
    <button
      type="button"
      onClick={() => void handleSend()}
      disabled={disabled}
      aria-label={label}
      className={`flex items-center gap-1.5 whitespace-nowrap rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
        disabled
          ? 'cursor-not-allowed border-github-border bg-github-bg-tertiary text-github-text-muted'
          : 'cursor-pointer border-github-accent bg-github-accent text-white hover:opacity-90'
      }`}
    >
      <Send size={12} />
      {isSending ? 'Sending…' : label}
    </button>
  );

  return (
    <div className="flex items-center gap-2" data-testid="claude-replies-header">
      <Tooltip content={<PillTooltip connection={connection} />} placement="bottom">
        <span
          tabIndex={0}
          className={`inline-flex max-w-[16rem] items-center gap-1 truncate text-xs ${
            connected ? 'text-github-text-primary' : 'text-github-text-muted'
          }`}
          aria-label={connected ? 'Claude connected' : 'Claude not connected'}
        >
          <span aria-hidden="true" className={connected ? 'text-github-accent' : ''}>
            {connected ? '●' : '○'}
          </span>
          <span className="truncate">
            {connected ? `Claude${active ? ` (${active.label})` : ''}` : 'not connected'}
          </span>
        </span>
      </Tooltip>
      {connected ? (
        button
      ) : (
        // A disabled button gets no hover events; the wrapper carries the tooltip.
        <Tooltip content={<LaunchHint connection={connection} />} placement="bottom">
          <span tabIndex={0} data-testid="claude-send-disabled-wrapper">
            {button}
          </span>
        </Tooltip>
      )}
      {result && (
        <span
          role="status"
          className={`whitespace-nowrap text-xs ${
            result.ok ? 'text-github-text-secondary' : 'text-github-danger'
          }`}
        >
          {result.text}
        </span>
      )}
    </div>
  );
}
