import { useEffect, useState } from 'react';
import { useTheme, useThemePreference } from '@/lib/theme';
import { TerminalView } from '@/components/TerminalView';
import { useShareMeta, useShareLogin, useShareSession } from './use-share-data';
import { ConversationView, turnRunning } from './ConversationView';
import { DanmakuBar } from './DanmakuBar';
import { ShareGate } from './GuestShell';
import { ShareHeader, ShareTabBar } from './ShareChrome';

/**
 * 会话只读分享访客页（/share/:id）：独立于 dashboard 登录门——凭据是 share
 * cookie（服务端 share-auth 签发、滑动续期）。数据只从 /share/:id/* 取
 * （meta → 密码门 → session + events 增量轮询）；轮询本身就是观看心跳
 * （拉取即 touchViewer + cookie 续期一拍），断拍 = TTL 到期回密码门。
 */

export function ShareView({ shareId }: { shareId: string }) {
  const { metaQuery, meta, notFound } = useShareMeta(shareId);
  const { password, setPassword, loginError, loggingIn, login, name, setName } = useShareLogin(shareId);
  const { payload, hasMore, loadingEarlier, loadEarlier, clearHistory } = useShareSession(shareId, meta);
  const [tab, setTab] = useState<'chat' | 'terminal'>('chat');
  const themePref = useThemePreference();
  // 弹幕配色看**解析后的实际主题**——themePref 是偏好（auto 跟系统），auto +
  // 系统浅色时按偏好判会算成深色页、胶囊发白（实测）。
  const themeActual = useTheme();

  // 主题与界面缩放的首拍兜底：index.html 的内联脚本同源规则只对 dashboard 生效
  // 场景写死过（theme 内联有、fontScale 内联也在），但访客页直链进来若存储有值
  // 而 React 侧没触发 apply（theme 内联已落 data-theme，zoom 内联也已落）——真正
  // 缺的是 theme.ts/font-scale.ts 模块从未被 import 时的 apply 副作用。ShareView
  // 引了 theme 模块（applyTheme 首拍只在 setThemePreference 时跑），auto 跟系统
  // 的监听在模块 import 时即挂上，这里只需保证 zoom 落上（font-scale 模块 import
  // 有副作用，直接引它即可）。
  useEffect(() => {
    void import('@/lib/font-scale');
  }, []);

  // 窗口标题带会话名（访客多开几个分享 tab 时分得清）；卸载恢复默认。
  useEffect(() => {
    const prev = document.title;
    document.title = meta ? `Weave · ${meta.title} 分享` : 'Weave · 会话分享';
    return () => {
      document.title = prev;
    };
  }, [meta?.title]);

  if (notFound || meta === null || !meta.authenticated) {
    return (
      <ShareGate
        shareId={shareId}
        notFound={notFound}
        meta={meta}
        metaError={metaQuery.error}
        password={password}
        setPassword={setPassword}
        loginError={loginError}
        loggingIn={loggingIn}
        login={login}
      />
    );
  }

  const session = payload?.session ?? null;
  // h-full 不用 h-dvh：根 zoom 下视口单位被二次放大（125% 时整页溢出 25%，
  // 终端屏下被截）——html/body/#root 已钉 100%（index.css），百分比链不溢出。
  return (
    <div className="flex h-full flex-col bg-neutral-950 text-neutral-200">
      <ShareHeader meta={meta} themePref={themePref} />
      <ShareTabBar
        tab={tab}
        onTab={setTab}
        canTerminal={!!session?.webInstanceId}
        onClearHistory={clearHistory}
      />
      <main
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(e) => {
          // 滚到顶且还有更早历史 → 向上翻页（翻到分享指定的消息范围为止）
          const el = e.currentTarget;
          if (tab === 'chat' && el.scrollTop < 24 && hasMore && !loadingEarlier) void loadEarlier();
        }}
      >
        {tab === 'chat' ? (
          <ConversationView
            events={payload?.events ?? []}
            narration={payload?.narration ?? null}
            running={payload?.session?.turnOpen != null ? payload.session.turnOpen : turnRunning(payload?.events ?? [])}
            sessionId={session?.sessionId ?? ''}
            harness={session?.harness ?? ''}
            projectId={session?.projectId ?? 0}
            lifecycle={session?.lifecycle ?? null}
            compaction={session?.compaction ?? null}
            shareId={shareId}
            loading={payload === null ? null : (payload.events.length > 0 || !!payload.session)}
            live={payload?.live}
          />
        ) : session?.webInstanceId ? (
          <TerminalView instanceId={session.webInstanceId} interactive={false} />
        ) : null}
      </main>
      <DanmakuBar shareId={shareId} name={name} onName={setName} light={themeActual === 'light'} />
    </div>
  );
}
