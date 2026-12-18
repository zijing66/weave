import { useState, type ReactNode } from 'react';
import { Eye, EyeOff, type LucideIcon } from 'lucide-react';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { cn } from '@/lib/utils';

/** 设置分段容器：卡片壳 + 标题行 + 内容；id 供导航锚点与滚动跟随观察。 */
export function SettingsSection(props: { id: string; icon: LucideIcon; title: string; dirty?: boolean; children: ReactNode }) {
  const Icon = props.icon;
  const t = useT();
  return (
    <section
      id={`settings-section-${props.id}`}
      data-settings-section={props.id}
      className="scroll-mt-2 rounded-xl border border-edge/[0.08] bg-neutral-950/50 p-3"
    >
      <div className="mb-3 flex items-center gap-1.5 pb-1.5 border-b border-edge/[0.06]">
        <Icon className="h-3.5 w-3.5 text-neutral-500" />
        <h3 className="text-xs font-semibold text-neutral-200">{props.title}</h3>
        {props.dirty && (
          <span className="ml-auto rounded bg-amber-500/15 px-1.5 py-0.5 text-9 text-amber-300">
            {t('settings.modified')}
          </span>
        )}
      </div>
      <div className="space-y-4">{props.children}</div>
    </section>
  );
}

/** 设置分区导航：桌面竖排侧栏，平板/移动横排可滚条。 */
export function SettingsNav(props: {
  sections: ReadonlyArray<{ id: string; key: MessageKey; icon: LucideIcon }>;
  active: string;
  onJump: (id: string) => void;
  dirty?: ReadonlySet<string>;
  horizontal?: boolean;
}) {
  const t = useT();
  return (
    <nav
      className={cn(
        'shrink-0 gap-0.5',
        props.horizontal
          ? 'flex overflow-x-auto border-b border-edge/[0.06] p-2'
          : 'flex w-32 flex-col border-r border-edge/[0.06] p-2',
      )}
    >
      {props.sections.map((s) => {
        const Icon = s.icon;
        return (
          <button
            key={s.id}
            type="button"
            onClick={() => props.onJump(s.id)}
            className={cn(
              'flex items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs',
              props.horizontal && 'shrink-0 whitespace-nowrap',
              props.active === s.id
                ? 'bg-edge/[0.08] text-neutral-100'
                : 'text-neutral-500 hover:text-neutral-200 hover:bg-edge/[0.04]',
            )}
          >
            <Icon className="h-3.5 w-3.5 shrink-0" />
            {t(s.key)}
            {props.dirty?.has(s.id) && (
              <span className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400" />
            )}
          </button>
        );
      })}
    </nav>
  );
}

/** 字段标签（AI 两卡的「API 地址 / 模型」这类行内小标）。 */
export function FieldLabel(props: { children: ReactNode }) {
  return <span className="block text-11 text-neutral-500">{props.children}</span>;
}

/**
 * 密钥输入（AI 助手 / 决策模型共用）：服务端回显已存 key、掩码展示（眼睛切换明文），
 * 清空文本框 = 保存时清除。掩码走 CSS（masked-input）而非 type=password——后者会让
 * 浏览器把前面的地址框当用户名、这里当密码，弹「保存凭据」并自动填充；
 * one-time-code 比 off/new-password 稳：既不自动填充已存凭据，也不弹强密码生成器
 * （autoComplete/ignore 属性在部分浏览器会被忽略，readOnly 不会——但回显态下
 * readOnly 会挡住首次编辑，故只在「已存 key 且未动过」时只读，聚焦即解）。
 */
export function SecretKeyInput(props: {
  name: string;
  value: string;
  onChange: (value: string) => void;
  keySet: boolean | undefined;
  labels: { set: string; unset: string; show: string; hide: string };
}) {
  const [show, setShow] = useState(false);
  const [focused, setFocused] = useState(false);
  const { labels } = props;
  return (
    <div className="flex items-center gap-2">
      <Input
        type="text"
        value={props.value}
        readOnly={!focused}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onChange={(e) => props.onChange(e.target.value)}
        name={props.name}
        autoComplete="one-time-code"
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        data-1p-ignore
        data-lpignore="true"
        data-bwignore
        className={cn(
          'min-w-0 flex-1 cursor-text rounded-lg bg-neutral-800 border border-edge/[0.08] px-2.5 py-1.5 text-xs text-neutral-200 focus:outline-none focus:ring-1 focus:ring-blue-500',
          !show && 'masked-input',
        )}
        placeholder={props.keySet ? labels.set : labels.unset}
      />
      <Tooltip label={show ? labels.hide : labels.show}>
        <button
          type="button"
          onClick={() => setShow((value) => !value)}
          className="shrink-0 rounded-lg bg-neutral-800 px-2 py-1.5 text-neutral-300 hover:bg-neutral-700"
        >
          {show ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
        </button>
      </Tooltip>
    </div>
  );
}
