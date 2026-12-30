import { useMemo, useState } from 'react';
import type {
  AssetAgent,
  AssetScope,
  InstallCapabilities,
  McpServerConfig,
  McpSharedRow,
  ProjectRow,
} from '@/lib/api';
import { api } from '@/lib/api';
import { capabilitiesOf } from '@/lib/install-capabilities';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { Input } from '@/components/ui/input';
import { Combobox } from '@/components/ui/combobox';
import { useT } from '@/i18n/I18nProvider';
import { useActionFeedback, errorText } from '@/lib/action-feedback';
import { parseMcpJsonDraft } from '@/lib/mcp-json';
import { cn } from '@/lib/utils';
import { McpTestResultView, type McpTestState } from './McpTestResult';

export interface McpFormInitial {
  name: string;
  config: McpServerConfig;
  harness?: AssetAgent;
}

const JSON_PLACEHOLDER = `{
  "mcpServers": {
    "demo": { "command": "npx", "args": ["-y", "@example/mcp"] }
  }
}`;

/** MCP 手动添加：原始 JSON / 表单双模式 + 从已有配置复制 + 连接测试。 */
export function McpForm({
  projects,
  capabilities,
  shared,
  initial,
  onInstall,
  onInstallBatch,
}: {
  projects: ProjectRow[];
  capabilities: InstallCapabilities | null;
  shared: McpSharedRow[];
  initial?: McpFormInitial;
  onInstall: (
    name: string,
    config: McpServerConfig,
    scope: AssetScope,
    agent: AssetAgent,
    project: ProjectRow | null,
  ) => void | Promise<void>;
  onInstallBatch: (
    servers: Record<string, McpServerConfig>,
    scope: AssetScope,
    agent: AssetAgent,
    project: ProjectRow | null,
  ) => void | Promise<void>;
}) {
  const [mode, setMode] = useState<'json' | 'form'>('json');
  const [name, setName] = useState(initial?.name ?? '');
  const [jsonText, setJsonText] = useState(initial ? JSON.stringify(initial.config, null, 2) : '');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [env, setEnv] = useState('');
  const [target, setTarget] = useState<string>('__global__');
  const [copyPick, setCopyPick] = useState('');
  const [tests, setTests] = useState<Record<string, McpTestState>>({});
  const [testing, setTesting] = useState(false);
  const harnesses = capabilitiesOf('mcp', capabilities).surfaces.map((s) => s.harness);
  const [agent, setAgent] = useState<AssetAgent | undefined>(
    initial?.harness && harnesses.includes(initial.harness) ? initial.harness : harnesses[0],
  );
  const activeAgent = agent && harnesses.includes(agent) ? agent : harnesses[0];
  const t = useT();
  const catalog = useHarnessCatalog();
  const submitState = useActionFeedback().stateOf('mkt-mcp-manual');
  const parsed = useMemo(() => parseMcpJsonDraft(jsonText, name), [jsonText, name]);

  const copyOptions = useMemo(
    () =>
      shared.map((s) => ({
        value: `${s.harness}\u0000${s.name}`,
        label: s.name,
        hint: `${catalog.labelOf(s.harness)} · ${s.sourceProjectName}`,
      })),
    [shared, catalog],
  );

  const pickCopy = (value: string): void => {
    setCopyPick(value);
    const row = shared.find((s) => `${s.harness}\u0000${s.name}` === value);
    if (!row) return;
    setMode('json');
    setName(row.name);
    setJsonText(JSON.stringify(row.config, null, 2));
    if (harnesses.includes(row.harness)) setAgent(row.harness);
    setTarget('__global__');
    setTests({});
  };

  const formConfig = (): McpServerConfig | null => {
    const n = name.trim();
    const cmd = command.trim();
    if (!n || !cmd) return null;
    const argList = args.trim() ? args.trim().split(/\s+/) : undefined;
    const envMap: Record<string, string> = {};
    for (const line of env.split('\n').map((l) => l.trim()).filter(Boolean)) {
      const i = line.indexOf('=');
      if (i > 0) envMap[line.slice(0, i)] = line.slice(i + 1);
    }
    return {
      command: cmd,
      ...(argList && { args: argList }),
      ...(Object.keys(envMap).length > 0 && { env: envMap }),
    };
  };

  const targetProject = projects.find((x) => String(x.id) === target) ?? null;
  const targetScope: AssetScope = targetProject ? 'project' : 'user';
  const canSubmitJson =
    parsed.entries.length > 0 && parsed.errors.length === 0 && !!activeAgent && submitState !== 'loading';
  const canSubmitForm = !!name.trim() && !!command.trim() && !!activeAgent && submitState !== 'loading';

  function submit(): void {
    if (!activeAgent) return;
    if (mode === 'json') {
      if (!canSubmitJson) return;
      if (parsed.batch) {
        void onInstallBatch(
          Object.fromEntries(parsed.entries.map((e) => [e.name, e.config])),
          targetScope,
          activeAgent,
          targetProject,
        );
      } else {
        const entry = parsed.entries[0]!;
        void onInstall(entry.name, entry.config, targetScope, activeAgent, targetProject);
      }
      return;
    }
    if (!canSubmitForm) return;
    const config = formConfig();
    if (!config) return;
    void onInstall(name.trim(), config, targetScope, activeAgent, targetProject);
    setName('');
    setCommand('');
    setArgs('');
    setEnv('');
  }

  async function runTests(): Promise<void> {
    if (!activeAgent && mode === 'form') return;
    let entries: Array<{ name: string; config: McpServerConfig }> = [];
    if (mode === 'json') {
      if (parsed.errors.length > 0 || parsed.entries.length === 0) return;
      entries = parsed.entries.map((e) => ({ name: e.name, config: e.config }));
    } else {
      const config = formConfig();
      if (!name.trim() || !config) return;
      entries = [{ name: name.trim(), config }];
    }
    setTesting(true);
    setTests({});
    try {
      for (const entry of entries) {
        setTests((prev) => ({ ...prev, [entry.name]: { status: 'loading' } }));
        try {
          const res = await api.mcpTest(entry.name, entry.config);
          setTests((prev) => ({
            ...prev,
            [entry.name]: res.ok
              ? {
                  status: 'ok',
                  toolCount: res.toolCount ?? 0,
                  toolNames: res.toolNames ?? [],
                  durationMs: res.durationMs ?? 0,
                }
              : { status: 'error', error: res.error ?? 'Unknown error', durationMs: res.durationMs },
          }));
        } catch (e) {
          setTests((prev) => ({ ...prev, [entry.name]: { status: 'error', error: errorText(e) } }));
        }
      }
    } finally {
      setTesting(false);
    }
  }

  const currentFormTest = name.trim() ? tests[name.trim()] : undefined;
  const canTest =
    !testing &&
    (mode === 'json'
      ? parsed.errors.length === 0 && parsed.entries.length > 0
      : !!name.trim() && !!command.trim());

  return (
    <div className="space-y-2">
      {shared.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="shrink-0 text-11 text-neutral-500">{t('market.mcpCopyFrom')}</span>
          <Combobox
            className="min-w-48 rounded border border-edge/[0.1] bg-neutral-900 px-2 py-1 text-11"
            value={copyPick}
            options={copyOptions}
            onChange={pickCopy}
            placeholder={t('market.mcpCopyFromPlaceholder')}
            searchPlaceholder={t('market.mcpCopyFromPlaceholder')}
            emptyText={t('market.mcpCopyFromEmpty')}
            clearLabel={t('market.mcpCopyFromClear')}
          />
        </div>
      )}
      <div className="flex items-center gap-1">
        {(['json', 'form'] as const).map((m) => (
          <button
            key={m}
            type="button"
            onClick={() => setMode(m)}
            className={cn(
              'rounded px-2 py-0.5 text-11 transition-colors',
              mode === m ? 'bg-neutral-700 text-neutral-100' : 'text-neutral-500 hover:text-neutral-300',
            )}
          >
            {t(m === 'json' ? 'market.mcpJsonMode' : 'market.mcpFormMode')}
          </button>
        ))}
      </div>

      {mode === 'json' ? (
        <>
          {!parsed.batch && (
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('library.mcpNamePlaceholder')}
              className="w-56 font-mono"
            />
          )}
          {parsed.batch && <p className="text-10 text-neutral-600">{t('market.mcpJsonNameHint')}</p>}
          <textarea
            value={jsonText}
            onChange={(e) => setJsonText(e.target.value)}
            placeholder={JSON_PLACEHOLDER}
            spellCheck={false}
            rows={8}
            className="min-h-32 w-full resize-y rounded-md border border-edge/[0.08] bg-neutral-900 px-2 py-1.5 font-mono text-11 text-neutral-200 placeholder:text-neutral-600 focus:outline-none focus:border-mac-accent/50"
          />
          {parsed.errors.length > 0 && (
            <ul className="space-y-0.5 rounded border border-rose-500/20 bg-rose-500/[0.04] px-2 py-1.5 text-10 text-rose-300">
              {parsed.errors.map((err) => (
                <li key={err} className="break-all">• {err}</li>
              ))}
            </ul>
          )}
          {parsed.entries.length > 0 && (
            <div className="rounded border border-edge/[0.06] bg-neutral-950/50 px-2 py-1.5">
              <p className="mb-1 text-10 text-neutral-500">
                {t('market.mcpJsonDetected', { n: parsed.entries.length })}
              </p>
              <ul className="space-y-1">
                {parsed.entries.map((entry) => (
                  <li key={entry.name} className="min-w-0 text-11">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate font-mono text-neutral-200">{entry.name}</span>
                      <span className="rounded bg-neutral-800 px-1 text-10 text-neutral-400">{entry.kind}</span>
                      <span className="min-w-0 truncate text-10 text-neutral-500">{entry.summary}</span>
                    </div>
                    {tests[entry.name] && (
                      <div className="mt-0.5">
                        <McpTestResultView state={tests[entry.name]!} />
                      </div>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      ) : (
        <div className="flex flex-wrap items-center gap-1.5">
          <Input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t('library.mcpNamePlaceholder')}
            className="w-32 font-mono"
          />
          <Input
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            placeholder={t('library.mcpCommandPlaceholder')}
            className="w-44 min-w-0 flex-1 font-mono"
          />
          <Input
            value={args}
            onChange={(e) => setArgs(e.target.value)}
            placeholder={t('library.mcpArgsPlaceholder')}
            className="w-36 font-mono"
          />
          <Input
            value={env}
            onChange={(e) => setEnv(e.target.value)}
            placeholder={t('library.mcpEnvPlaceholder')}
            className="w-44 font-mono"
          />
          {currentFormTest && <McpTestResultView state={currentFormTest} />}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {harnesses.length > 1 && (
          <Combobox
            className="shrink-0 min-w-28 rounded border border-edge/[0.1] bg-neutral-900 px-2 py-1 text-11"
            value={activeAgent ?? ''}
            options={harnesses.map((h) => ({ value: h, label: catalog.labelOf(h) }))}
            onChange={(v) => setAgent(v as AssetAgent)}
          />
        )}
        <Combobox
          className="shrink-0 min-w-36 rounded border border-edge/[0.1] bg-neutral-900 px-2 py-1 text-11"
          value={target}
          options={[
            { value: '__global__', label: t('market.destGlobal') },
            ...projects.map((x) => ({ value: String(x.id), label: x.name, hint: x.path })),
          ]}
          onChange={setTarget}
        />
        <button
          type="button"
          onClick={() => void runTests()}
          disabled={!canTest}
          className="shrink-0 rounded border border-edge/[0.14] px-2 py-1 text-xs text-neutral-200 hover:bg-edge/[0.06] disabled:opacity-40"
        >
          {testing ? t('market.mcpTesting') : t('market.mcpTest')}
        </button>
        <button
          type="button"
          onClick={submit}
          disabled={mode === 'json' ? !canSubmitJson : !canSubmitForm}
          className="shrink-0 rounded bg-blue-900/40 px-2 py-1 text-xs text-blue-300 disabled:opacity-40"
        >
          {mode === 'json' && parsed.batch && parsed.entries.length > 0
            ? t('market.mcpBatchAdd', { n: parsed.entries.length })
            : t('library.addMcpServer')}
        </button>
      </div>
    </div>
  );
}
