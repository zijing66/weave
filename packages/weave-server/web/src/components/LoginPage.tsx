import { useEffect, useState, type ReactNode } from 'react';
import { HelpCircle } from 'lucide-react';
import { AuthError, login } from '@/lib/auth';
import { useT } from '@/i18n/I18nProvider';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { WeaveMark } from '@/components/WeaveLogo';
import { nextTip } from '@/lib/tips';

/** 轮播间隔：一条读得完的最短节奏（用户裁决 2026-12-06：登录框下方轮播 tips）。 */
const LOGIN_TIP_ROTATE_MS = 6000;

/**
 * 仅密码登录页（无用户名、**无改密入口**——改密只走 CLI `weave chpass <新密码>`）。
 * 反馈沿仓内口径：按钮三态 + 失败不静默（错密码 toast 本地化文案，不透服务端英文）。
 */
export function LoginPage() {
  const t = useT();
  const fb = useActionFeedback();
  const [password, setPassword] = useState('');
  const state = fb.stateOf('login');
  // 轮播 tips：挂载取一条，6s 换一条（顺序圈转：圈内全覆盖、圈间重洗不接同条）
  const [tip, setTip] = useState(() => nextTip('login'));
  // 下载成功后显示的安装指引（按 OS：GUI 指引为主、命令为次）
  const [certInfo, setCertInfo] = useState<ReturnType<typeof certInstallInfo>>(null);
  useEffect(() => {
    const timer = setInterval(() => setTip(nextTip('login')), LOGIN_TIP_ROTATE_MS);
    return () => clearInterval(timer);
  }, []);

  const submit = (): void => {
    if (!password) return;
    void fb.run(
      'login',
      async () => {
        await login(password);
      },
      {
        fail: (e) =>
          e instanceof AuthError && e.status === 401 ? t('auth.wrongPassword') : errorText(e),
      },
    );
  };

  return (
    <div className="grid h-full place-items-center bg-neutral-950 px-4">
      <form
        className="w-full max-w-xs rounded-2xl border border-neutral-800 bg-neutral-900/60 p-6"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="mb-5 flex items-center gap-2 text-neutral-200">
          {/* 品牌标记：与顶栏 / favicon 同一份图形（WeaveMark），单一来源 */}
          <WeaveMark className="h-[15px] w-auto" />
          <span className="text-sm font-medium">{t('auth.title')}</span>
        </div>
        {/* 登录凭据的**唯一**归属框：current-password 让浏览器把保存的密码稳定填这里；
            设置里的 API key 输入已标为非凭据（见 SettingsModal），两者不再互抢。 */}
        <div className="relative">
          <Input
            type="password"
            value={password}
            autoFocus
            autoComplete="current-password"
            name="weaveDashboardPassword"
            spellCheck={false}
            autoCorrect="off"
            autoCapitalize="off"
            onChange={(e) => setPassword(e.target.value)}
            placeholder={t('auth.passwordPlaceholder')}
            className="w-full rounded-lg border border-neutral-800 bg-neutral-950 py-2 pl-3 pr-9 text-sm text-neutral-200 placeholder:text-neutral-600 focus:border-neutral-600 focus:outline-none"
          />
          {/* chpass 提示收进「?」：图标与输入框行同高（py-2 行内垂直居中）。
              hint 词条里的反引号段渲染成 code（Tooltip 只输出纯文本，markdown 不解析）。 */}
          <Tooltip
            label={renderCodeHint(t('auth.hint'))}
            side="bottom"
            className="absolute right-2 top-1/2 -translate-y-1/2"
          >
            <span
              role="img"
              aria-label={t('auth.hint')}
              className="flex h-5 w-5 cursor-help items-center justify-center text-neutral-600 transition-colors hover:text-neutral-400"
            >
              <HelpCircle className="h-3.5 w-3.5" />
            </span>
          </Tooltip>
        </div>
        <button
          type="submit"
          disabled={state === 'loading' || password === ''}
          className="mt-3 flex w-full items-center justify-center gap-2 rounded-lg bg-neutral-200 px-3 py-2 text-sm font-medium text-neutral-900 transition-colors hover:bg-neutral-100 disabled:opacity-50"
        >
          <FeedbackIcon state={state} />
          {t('auth.login')}
        </button>
        {/* 证书下载（/cert 免认证）：手机首访还卡在证书告警页时，点穿一次即可拿到
            这份锚，装成受信任的 CA 后重载就不再告警。fetch→Blob 下载：系统下载器
            对自签站点会**重新发请求**再走一次系统信任校验（页内豁免不传给它），
            Android Edge 下载任务由此卡死（2026-12-08 用户实测）——Blob 由浏览器
            进程内完成、复用页内豁免，多端全通。失败不静默（feedback 三态）。 */}
        <Tooltip label={t('auth.certHint')} side="bottom" className="mt-3 w-full justify-center">
          <button
            type="button"
            onClick={() =>
              void fb.run(
                'cert',
                async () => {
                  const res = await fetch('/cert');
                  if (!res.ok) throw new Error(`HTTP ${res.status}`);
                  const blob = await res.blob();
                  const url = URL.createObjectURL(blob);
                  try {
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = 'weave-daemon.crt';
                    a.click();
                  } finally {
                    setTimeout(() => URL.revokeObjectURL(url), 10_000);
                  }
                  setCertInfo(certInstallInfo());
                },
                { fail: () => t('auth.certDownloadFailed') },
              )
            }
            className="inline-flex items-center justify-center gap-1 text-11 text-neutral-500 underline-offset-2 transition-colors hover:text-neutral-300 hover:underline disabled:opacity-50"
          >
            <FeedbackIcon state={fb.stateOf('cert')} className="h-3 w-3" />
            {t('auth.certDownload')}
          </button>
        </Tooltip>
        {certInfo && (
          <div className="mt-2 rounded-md bg-neutral-950 px-2 py-1.5 text-left">
            <p className="text-10 leading-4 text-neutral-400">{t(certInfo.guide)}</p>
            {certInfo.cmd && (
              <>
                <p className="mt-1 text-10 text-neutral-500">{t('auth.certInstallCmd')}</p>
                <code className="mt-0.5 block break-all font-mono text-10 text-neutral-300">{certInfo.cmd}</code>
              </>
            )}
          </div>
        )}
      </form>
      {/* 轮播 tips：登录框下方一行小字（框外），6s 一换；key = 文案，换条时重放淡入 */}
      <p
        key={tip.key}
        className="login-tip-fade fixed inset-x-0 bottom-6 px-4 text-center text-11 text-neutral-500"
      >
        {t('tips.prefix')}：{t(tip.key)}
      </p>
    </div>
  );
}

/** 提示文本里的 `反引号` 段渲染成 code（偶数段普通文本）。 */
function renderCodeHint(text: string): ReactNode {
  const parts = text.split('`');
  return parts.map((part, i) =>
    i % 2 === 1 ? (
      <code key={i} className="rounded bg-neutral-800 px-1 font-mono text-10 text-neutral-200">
        {part}
      </code>
    ) : (
      part
    ),
  );
}

/** 按当前 OS 给「把下载的证书装进受信任根」的指引（前端 UA 识别）：主指引用
 *  系统 GUI 安装器点明应当存放的档位（Windows「自动选择」实测落中间机构档，
 *  是装了不生效的真凶），命令行作为次选（mac/linux GUI 路径弱）。未知平台
 *  null（不摆块）。 */
function certInstallInfo(): { guide: 'auth.certGuideWin' | 'auth.certGuideMac' | 'auth.certGuideLinux' | 'auth.certGuideMobile'; cmd: string | null } | null {
  const ua = navigator.userAgent;
  if (/Windows/i.test(ua)) {
    return {
      guide: 'auth.certGuideWin',
      cmd: 'certutil -user -addstore Root "%USERPROFILE%\\Downloads\\weave-daemon.crt"',
    };
  }
  if (/Macintosh/i.test(ua)) {
    return {
      guide: 'auth.certGuideMac',
      cmd: 'sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ~/Downloads/weave-daemon.crt',
    };
  }
  if (/Android|iPhone|iPad|Mobile/i.test(ua)) {
    return { guide: 'auth.certGuideMobile', cmd: null };
  }
  if (/Linux/i.test(ua)) {
    return {
      guide: 'auth.certGuideLinux',
      cmd: 'sudo cp ~/Downloads/weave-daemon.crt /usr/local/share/ca-certificates/weave-daemon.crt && sudo update-ca-certificates',
    };
  }
  return null;
}
