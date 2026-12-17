import { useState } from 'react';
import type {
  AssetAgent,
  AssetScope,
  InstallCapabilities,
  McpServerConfig,
  ProjectRow,
} from '@/lib/api';
import { capabilitiesOf } from '@/lib/install-capabilities';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { Input } from '@/components/ui/input';
import { Combobox } from '@/components/ui/combobox';
import { useT } from '@/i18n/I18nProvider';
import { useActionFeedback } from '@/lib/action-feedback';

/** MCP 手填表单（自 LibraryPanel 迁入；添加时选项目或全局）。 */
export function McpForm({
  projects,
  capabilities,
  onInstall,
}: {
  projects: ProjectRow[];
  capabilities: InstallCapabilities | null;
  onInstall: (
    name: string,
    config: McpServerConfig,
    scope: AssetScope,
    agent: AssetAgent,
    project: ProjectRow | null,
  ) => void;
}) {
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [env, setEnv] = useState('');
  const [target, setTarget] = useState<string>('__global__');
  const harnesses = capabilitiesOf('mcp', capabilities).surfaces.map((s) => s.harness);
  const [agent, setAgent] = useState<AssetAgent | undefined>(harnesses[0]);
  const activeAgent = agent && harnesses.includes(agent) ? agent : harnesses[0];
  const t = useT();
  const catalog = useHarnessCatalog();
  const submitState = useActionFeedback().stateOf('mkt-mcp-manual');

  function submit() {
    const n = name.trim();
    const cmd = command.trim();
    if (!n || !cmd || submitState === 'loading' || !activeAgent) return;
    const argList = args.trim() ? args.trim().split(/\s+/) : undefined;
    const lines = env
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const envMap: Record<string, string> = {};
    for (const line of lines) {
      const i = line.indexOf('=');
      if (i > 0) envMap[line.slice(0, i)] = line.slice(i + 1);
    }
    const p = projects.find((x) => String(x.id) === target) ?? null;
    onInstall(
      n,
      {
        command: cmd,
        ...(argList && { args: argList }),
        ...(Object.keys(envMap).length > 0 && { env: envMap }),
      },
      p ? 'project' : 'user',
      activeAgent,
      p,
    );
    setName('');
    setCommand('');
    setArgs('');
    setEnv('');
  }

  return (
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
        onClick={submit}
        disabled={!name.trim() || !command.trim() || !activeAgent || submitState === 'loading'}
        className="shrink-0 rounded bg-blue-900/40 px-2 py-1 text-xs text-blue-300 disabled:opacity-40"
      >
        {t('library.addMcpServer')}
      </button>
    </div>
  );
}
