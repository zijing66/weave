import { Eye } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { WeaveMark } from '@/components/WeaveLogo';
import { guestErrorText, type ShareMeta } from './share-data';

/** 访客页外壳：card 形态对齐 dashboard 登录页（居中卡片 + 品牌标记）。 */
export function GuestShell({ children, card }: { children: React.ReactNode; card?: boolean }) {
  const t = useT();
  return (
    <div className="flex h-full items-center justify-center bg-neutral-950 p-4 text-neutral-200">
      {card ? (
        <div className="w-full max-w-xs rounded-2xl border border-neutral-800 bg-neutral-900/60 p-6">
          <div className="mb-4 flex items-center gap-2 text-neutral-300">
            <WeaveMark className="h-[15px] w-auto" />
            <span className="text-sm font-medium">{t('share.short')}</span>
          </div>
          {children}
        </div>
      ) : (
        children
      )}
    </div>
  );
}

/** 访客门（meta 404 / 首拉 / 密码门三态）：已认证返回 null，由 ShareView 接主面。 */
export function ShareGate({
  shareId,
  notFound,
  meta,
  metaError,
  password,
  setPassword,
  loginError,
  loggingIn,
  login,
}: {
  shareId: string;
  notFound: 'revoked' | 'not-found' | null;
  meta: ShareMeta | null;
  metaError: unknown;
  password: string;
  setPassword: (value: string) => void;
  loginError: string | null;
  loggingIn: boolean;
  login: () => Promise<void>;
}) {
  const t = useT();
  if (notFound) {
    return (
      <GuestShell card>
        <div className="flex flex-col items-center gap-2 text-center">
          <Eye className="h-5 w-5 text-neutral-600" />
          <p className="text-sm text-neutral-300">{t(notFound === 'revoked' ? 'share.guestRevoked' : 'share.guestNotFound')}</p>
        </div>
      </GuestShell>
    );
  }
  if (meta === null) {
    return (
      <GuestShell card>
        <div className="flex flex-col items-center gap-3" role="status" aria-label={t('share.guestLoading')}>
          <WeaveMark className="h-6 w-auto animate-pulse text-neutral-400" />
          <p className="text-xs text-neutral-500">
            {metaError ? guestErrorText(metaError) : t('share.guestLoading')}
          </p>
        </div>
      </GuestShell>
    );
  }
  if (meta.authenticated) return null;
  return (
    <GuestShell card>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (password) void login();
        }}
      >
        <div className="flex flex-col items-center gap-1 text-center">
          <div className="flex items-center gap-2 text-sm font-medium text-neutral-200">
            <Eye className="h-4 w-4 text-sky-400" />
            <span>{meta.title}</span>
          </div>
          {meta.projectName && <span className="text-xs text-neutral-500">{meta.projectName}</span>}
        </div>
        {/* 凭据身份标记：hidden username（固定值）让浏览器把分享口令存成 origin 下
            与 dashboard 登录密码并行的第二条凭据（同 origin 消歧键 = username）；
            name 独立命名空间，不与登录页共用。 */}
        <input type="text" hidden readOnly value={`share:${shareId}`} autoComplete="username" />
        <input
          type="password"
          name="weaveSharePassphrase"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder={t('share.guestPasswordPlaceholder')}
          className="w-full rounded-lg border border-neutral-800 bg-neutral-950 px-3 py-2 text-center text-sm text-neutral-200 placeholder:text-neutral-600 outline-none focus:border-neutral-600"
          autoFocus
        />
        {loginError && <p className="text-xs text-rose-400">{loginError}</p>}
        <button
          type="submit"
          disabled={loggingIn || !password}
          className="w-full rounded-lg bg-neutral-200 px-3 py-2 text-sm font-medium text-neutral-900 transition-colors hover:bg-neutral-100 disabled:opacity-50"
        >
          {t('share.guestEnter')}
        </button>
      </form>
    </GuestShell>
  );
}
