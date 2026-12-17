import { useState } from 'react';
import type { ConfigEnvVarSpec } from '@/lib/api';
import { Combobox } from '@/components/ui/combobox';
import { useT } from '@/i18n/I18nProvider';

/**
 * env 底下「加一个变量」：候选是文档里的变量名（可搜），也允许自己敲一个——
 * 值先进 edits 再照常保存。
 */
export function EnvVarPicker({
  depth,
  envVars,
  exists,
  onAdd,
}: {
  depth: number;
  envVars: readonly ConfigEnvVarSpec[];
  exists: (name: string) => boolean;
  onAdd: (name: string) => void;
}) {
  const t = useT();
  const [picked, setPicked] = useState('');
  const spec = envVars.find((v) => v.name === picked);
  return (
    <div style={{ paddingLeft: depth * 14 }} className="flex items-start gap-1.5 rounded-md px-1 py-1">
      {/* 391 个候选走统一 Combobox（虚拟滚动 + 可搜）；词表是建议不是白名单，creatable 兜自由输入。
          选定即落进表单（待保存行），不再要一次「写入」——值下一步就能填。 */}
      <Combobox
        value={picked}
        options={envVars.map((v) => ({ value: v.name, hint: v.description }))}
        onChange={(name) => {
          if (!name) {
            setPicked('');
            return;
          }
          if (exists(name)) {
            setPicked(name);
            return;
          }
          onAdd(name);
          setPicked('');
        }}
        placeholder={t('cfg.addEnvVar')}
        searchPlaceholder={t('cfg.search')}
        creatable
        className="w-[38%] shrink-0 font-mono text-11"
      />
      <div className="min-w-0 flex-1">
        {spec && <p className="truncate text-11 text-neutral-500">{spec.description}</p>}
        {spec && exists(picked) && (
          <p className="text-11 text-neutral-600">{t('cfg.alreadySet')}</p>
        )}
      </div>
    </div>
  );
}
