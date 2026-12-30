import { useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2 } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';

export type McpTestState =
  | { status: 'loading' }
  | { status: 'ok'; toolCount: number; toolNames: string[]; durationMs: number }
  | { status: 'error'; error: string; durationMs?: number };

export function McpTestResultView({ state }: { state: McpTestState }) {
  const t = useT();
  const [showNames, setShowNames] = useState(false);
  if (state.status === 'loading') {
    return (
      <span className="inline-flex items-center gap-1 text-10 text-neutral-500">
        <Loader2 className="h-3 w-3 animate-spin" />
        {t('market.mcpTesting')}
      </span>
    );
  }
  if (state.status === 'error') {
    return (
      <span className="inline-flex min-w-0 items-start gap-1 break-all text-10 text-rose-300">
        <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
        {t('market.mcpTestFailed', { error: state.error })}
      </span>
    );
  }
  return (
    <div className="min-w-0 text-10">
      <div className="flex flex-wrap items-center gap-1 text-emerald-300">
        <CheckCircle2 className="h-3 w-3 shrink-0" />
        {t('market.mcpTestOk', { n: state.toolCount, ms: state.durationMs })}
        {state.toolNames.length > 0 && (
          <button
            type="button"
            onClick={() => setShowNames((v) => !v)}
            className="rounded px-1 text-10 text-emerald-400/80 underline-offset-2 hover:underline"
          >
            {showNames ? t('market.mcpTestHideTools') : t('market.mcpTestShowTools')}
          </button>
        )}
      </div>
      {showNames && state.toolNames.length > 0 && (
        <p className="mt-0.5 break-all text-10 text-neutral-500">{state.toolNames.join(', ')}</p>
      )}
    </div>
  );
}
