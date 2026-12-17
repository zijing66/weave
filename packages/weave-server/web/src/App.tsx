import { useCallback, useState } from 'react';
import { parseRoute } from '@/lib/route';
import { useAuthState } from '@/lib/auth';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { ShareView } from '@/components/share/ShareView';
import { LoginPage } from '@/components/LoginPage';
import { PaneFramePage } from '@/components/tasks/term-panes/PaneFramePage';
import { PreviewWallPage } from '@/components/PreviewWall';
import { BackupOverlay } from '@/components/BackupOverlay';
import { BootSplash } from '@/components/BootSplash';
import { useAuthProbe } from '@/components/app-shell/use-auth-probe';
import { useBootProgress } from '@/components/app-shell/use-boot-progress';
import { Dashboard } from '@/components/app-shell/dashboard';

/**
 * 认证门：未探测 → 启动页（不闪内容）；未登录 → **默认落登录页**（仅密码，
 * 无改密入口——改密只走 CLI）；已登录 → 原 dashboard 本体。
 * 任一 API 401 / SSE 被拒也会把状态打回 anonymous（见 lib/api.ts、lib/sse.ts）。
 */
export default function App() {
  const auth = useAuthState();
  const t = useT();
  useAuthProbe();
  // 启动页在认证探测期间就挂上（此时下面什么都还没渲染），一路活到「登录页出现」
  // 或「dashboard 首份数据就位」——换挂载点会让那段生长动画重头再来一遍。
  const [bootReady, setBootReady] = useState(false);
  const handleBootReady = useCallback(() => setBootReady(true), []);
  // useBootProgress 里 useSessionStatus 要 Provider 在——App 本就包在 SessionStatusProvider 内，直接调
  const { progress, done, total, stage } = useBootProgress();
  const anonymous = auth === 'anonymous';
  // 进 dashboard 的门 = 数据门（shellReady → onBootReady）一个，与进度条完全
  // 解耦——进度只是展示效果，绝不能反过来阻塞功能加载（2026-11-06 实测
  // 57/65 卡死：分母固化自上次启动，本次少发几个进度就到不了 1）。
  const dataReady = auth === 'authenticated' && bootReady;
  const stageLabel = t(`app.bootStage.${anonymous || auth === 'unknown' ? 'link' : stage}` as MessageKey);
  // 弹窗页（/pane-frame 会话/终端、/preview-wall 实时画面）：独立页面，不加载
  // dashboard 本体；内容读 schema 3 localStorage 记录，不进 URL。
  const route = parseRoute(location.pathname);
  const popoutMode = route.kind === 'pane-frame';
  const previewWallMode = route.kind === 'preview-wall';
  const standaloneMode = popoutMode || previewWallMode;
  // 只读分享访客页（/share/:id）：独立于 dashboard 登录门——凭据是 share cookie，
  // 主应用的 anonymous 门不得盖它（访客输的是分享密码，不是 dashboard 口令）。
  const shareMode = route.kind === 'share';
  // harness descriptor 就位门：登录后的页面（dashboard / 弹窗页 / 画面墙）统一
  // 等同一份 /capabilities 查询落定再挂载，组件内不各自处理「目录未到」。
  const harnessCatalog = useHarnessCatalog();
  const capsReady = harnessCatalog.settled;
  return (
    <>
      {shareMode && <ShareView shareId={route.shareId} />}
      {!shareMode && anonymous && <LoginPage />}
      {!shareMode &&
        auth === 'authenticated' &&
        capsReady &&
        (popoutMode ? (
          <PaneFramePage />
        ) : previewWallMode ? (
          <PreviewWallPage />
        ) : (
          <Dashboard onBootReady={handleBootReady} />
        ))}
      {!shareMode && !standaloneMode && <BackupOverlay />}
      {!shareMode && (
        <BootSplash
          ready={anonymous || dataReady || (standaloneMode && auth === 'authenticated' && capsReady)}
          progress={anonymous || standaloneMode ? 1 : progress}
          stageLabel={stageLabel}
          done={anonymous ? total : done}
          total={total}
        />
      )}
    </>
  );
}
