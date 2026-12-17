import { useState } from 'react';
import type { McpServerConfig } from '@/lib/api';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';

/** MCP 配置编辑：JSON 原文 / 表单双视图切换（只展示；提交走行内分段控制器）。 */
export function McpConfigEditor({ config }: { config: McpServerConfig }) {
  const t = useT();
  const [mode, setMode] = useState<'json' | 'form'>('json');
  const json = JSON.stringify(config, null, 2);
  return (
    <div className="rounded bg-neutral-950/60 p-2">
      <div className="mb-1.5 flex items-center gap-1">
        <span className="text-11 text-neutral-500">{t('market.mcpConfigEdit')}</span>
        <div className="ml-auto flex items-center rounded bg-neutral-900 p-0.5">
          {(['json', 'form'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              className={cn(
                'rounded px-2 py-0.5 text-11',
                mode === m ? 'bg-neutral-700 text-neutral-100' : 'text-neutral-500 hover:text-neutral-300',
              )}
            >
              {t(m === 'json' ? 'market.mcpConfigJson' : 'market.mcpConfigForm')}
            </button>
          ))}
        </div>
      </div>
      {mode === 'json' ? (
        <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-neutral-900 p-2 font-mono text-11 text-neutral-300">
          {json}
        </pre>
      ) : (
        <div className="space-y-1 text-11 text-neutral-300">
          {'command' in config ? (
            <>
              <div className="flex flex-wrap gap-2">
                <span className="text-neutral-500">{t('library.mcpCommandPlaceholder')}:</span>
                <span className="font-mono">{config.command}</span>
              </div>
              {config.args && config.args.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  <span className="text-neutral-500">{t('library.mcpArgsPlaceholder')}:</span>
                  <span className="font-mono break-all">{config.args.join(' ')}</span>
                </div>
              )}
            </>
          ) : (
            <div className="flex flex-wrap gap-2">
              <span className="text-neutral-500">url:</span>
              <span className="font-mono break-all">{config.url}</span>
            </div>
          )}
          {'env' in config && config.env && Object.keys(config.env).length > 0 && (
            <div className="flex flex-wrap gap-2">
              <span className="text-neutral-500">{t('library.mcpEnvPlaceholder')}:</span>
              <span className="font-mono break-all">
                {Object.entries(config.env).map(([k, v]) => `${k}=${v}`).join(', ')}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
