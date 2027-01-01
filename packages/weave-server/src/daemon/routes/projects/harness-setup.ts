import os from 'node:os';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness, HARNESS_KEYS } from '@weavecode/core';
import { HARNESS_DRIVERS, HARNESS_INSTALL } from '@weavecode/harness';
import type { WeaveServerDeps } from '../../server.js';
import { configSurfaceFor } from '../../../surfaces.js';
import { listGateways } from '../../../config/gateways.js';
import { listSharedGateways } from '../../../config/shared-gateways.js';
import { sendJson } from '../../http.js';
import { probeBinVersion } from '../../project-harnesses.js';
import { getHarnessConfigDir } from '../../../db/paths.js';

/** GET /harness-install-status 的短 TTL 缓存：装完 init 后引导卡要能看到「已装」。 */
let installStatusCache: { at: number; value: Promise<unknown> } | null = null;
const INSTALL_STATUS_TTL_MS = 15_000;

/**
 * 机器级 harness 安装态与配置页步骤路由。返回 true = 本路由认领；false = 未命中。
 */
export async function handleHarnessSetupRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
): Promise<boolean> {
  // GET /harness-install-status — 机器级 harness 安装态（首启引导卡展示
  // 「这台机器装没装 claude/codex」）。与项目行内的 600s 版本 promise 缓存
  // 分开：这里短 TTL（装完 init 后回卡上能很快看到已装）。authProbe 槽缺席
  // 的 harness auth 恒 null（该 harness 无认证闸，引导卡不显示认证行）。
  if (pathname === '/harness-install-status' && req.method === 'GET') {
    if (!installStatusCache || Date.now() - installStatusCache.at >= INSTALL_STATUS_TTL_MS) {
      const value = Promise.all(
        HARNESS_KEYS.map(async (h) => {
          // bin 走 resolveBin 面（daemon 冻结 PATH，后装宿主裸名探不到会误判未安装）
          const spec = HARNESS_DRIVERS[h].resume;
          const bin = (spec?.resolveBin?.() ?? spec?.bin) || null;
          const version = bin ? await probeBinVersion(bin) : null;
          const probe = HARNESS_DRIVERS[h].authProbe;
          const auth = probe
            ? await probe.probe({ homedir: os.homedir() }).catch(() => ({ state: 'unknown' as const }))
            : null;
          return { harness: h, installed: version !== null, version, auth };
        }),
      );
      installStatusCache = { at: Date.now(), value };
    }
    sendJson(res, 200, { status: await installStatusCache.value });
    return true;
  }

  // GET /harness-setup-steps — 配置页三/四步（安装 → 登录与网关 → 默认权限[可选] → 通用配置）。
  // 步骤清单与状态全按能力面派生（安装命令/官网归 HARNESS_INSTALL、认证态归
  // authProbe、网关键形归 config.gateway、权限档位归 config.permissions），状态即时
  // 探测、不落进度账（重启/换机天然正确）。web 是一份通用步骤条，不写 harness 名。
  if (pathname === '/harness-setup-steps' && req.method === 'GET') {
    const url = new URL(req.url ?? '', 'http://x');
    const harness = url.searchParams.get('harness');
    if (!isHarness(harness)) {
      sendJson(res, 400, { error: 'Unknown harness' });
      return true;
    }
    // 项目视图带 projectId：网关/模型步的落档与读取切到项目上下文（仅支持
    // 项目级覆盖的 harness 生效，见 gateway.projectFile / modelSetting.projectFile）。
    const projectIdRaw = url.searchParams.get('projectId');
    const projectIdNum = projectIdRaw != null && Number.isInteger(Number(projectIdRaw)) && Number(projectIdRaw) > 0
      ? Number(projectIdRaw)
      : null;
    const projectRow = projectIdNum != null ? deps.projects.getById(projectIdNum) : null;
    const projectCtx =
      projectRow != null
        ? { projectPath: projectRow.path, projectId: projectRow.id, homedir: os.homedir() }
        : null;
    const spec = HARNESS_DRIVERS[harness].resume;
    const bin = (spec?.resolveBin?.() ?? spec?.bin) || null;
    const version = bin ? await probeBinVersion(bin) : null;
    const installed = version !== null;
    const root = getHarnessConfigDir();
    const surface = configSurfaceFor(harness);
    const install = HARNESS_INSTALL[harness];
    const steps: Array<Record<string, unknown>> = [];

    // ① 安装：装没装 + 官方安装命令与官网（安装知识归 harness 包，web 零分支）。
    steps.push({
      id: 'install',
      state: installed ? 'ok' : 'pending',
      version,
      install: { command: install.command, website: install.website },
    });

    // ② 登录与网关：官方认证（authProbe）与自定义网关（config.gateway）合一步。
    const probe = HARNESS_DRIVERS[harness].authProbe;
    const auth = probe
      ? await probe
          .probe({ homedir: os.homedir() })
          .catch(() => ({ state: 'unknown' as const, detail: undefined, reason: undefined, viaGateway: undefined }))
      : null;
    const authPart = probe
      ? {
          // probe 三态里 unknown = 探不到（如实 unsupported，不猜）；none = 待完成
          state: auth!.state === 'ok' ? 'ok' : auth!.state === 'none' ? 'pending' : 'unsupported',
          detail: auth?.detail ?? null,
          reason: auth?.reason ?? null,
          loginCommand: probe.loginCommand ?? null,
          viaGateway: auth?.viaGateway ?? null,
          // 活检测能力位（web 展开对应折叠条时才真跑，见 /harness-config/auth-check）
          canCheckOfficial: probe.checkOfficial != null,
          canCheckGateway: probe.checkGateway != null,
        }
      : null;
    let gatewayPart: Record<string, unknown> | null = null;
    if (surface?.gateway) {
      // 网关步读档：项目视图且面支持项目级 → 读项目档（claude 项目覆盖优先），
      // 否则读用户级档；`user` 段恒给全局态（项目视图只读展示）。
      const gwFile = surface.gateway.file;
      const projGwFile = surface.gateway.projectFile ?? null;
      const readGwFile =
        projectCtx != null && projGwFile != null ? projGwFile : gwFile;
      const readCtx: { projectPath: string | null; homedir: string } =
        readGwFile === gwFile
          ? { projectPath: null, homedir: os.homedir() }
          : { projectPath: projectCtx!.projectPath, homedir: os.homedir() };
      let gwState: 'ok' | 'pending' = 'pending';
      let gwDetail: string | null = null;
      let gateways: Array<{ id: string; name: string; baseUrl: string; model: string | null; models: Array<{ id: string; name?: string; tier?: string }> | null; active: boolean }> = [];
      // 反向识别：现行自定义网关（表单预填；键形归面）
      let gwCurrent: Record<string, unknown> | null = null;
      let userGw: Record<string, unknown> | null = null;
      try {
        const values = await surface.read(readGwFile, readCtx);
        const judged = surface.gateway.configured(values);
        gwState = judged.state;
        gwDetail = judged.detail ?? null;
        gwCurrent = surface.gateway.current?.(values) ?? null;
        if (readGwFile !== gwFile) {
          const userValues = await surface.read(gwFile, { projectPath: null, homedir: os.homedir() });
          userGw = {
            state: surface.gateway.configured(userValues).state,
            current: surface.gateway.current?.(userValues) ?? null,
          };
        }
        const store = await listGateways(root, harness);
        gateways = store.gateways.map((g) => ({
          id: g.id,
          name: g.name,
          baseUrl: g.baseUrl,
          // 凭据回填本人界面（同 gateway.current 口径：用户自己配置文件里的值不算泄露）
          authToken: g.authToken,
          wireFormat: g.wireFormat,
          model: g.model ?? null,
          models: g.models ?? null,
          active: g.id === store.activeId,
        }));
      } catch {
        gwState = 'pending';
      }
      gatewayPart = {
        state: gwState,
        detail: gwDetail,
        file: gwFile,
        projectFile: projGwFile,
        wireFormats: surface.gateway.wireFormats,
        defaultWireFormat: surface.gateway.defaultWireFormat,
        // 档案清单的多模型词表随步下发（web 逐面渲染，不写 harness 名）
        modelSlots: surface.gateway.modelSlots ?? null,
        modelFields: surface.gateway.modelFields ?? null,
        singleModelField: surface.gateway.singleModelField ?? false,
        gateways,
        current: gwCurrent,
        // 通用网关表（跨 harness 共享，配置时采集——不运行时抽取）：小下拉框代入候选
        shared: await listSharedGateways(root),
        ...(userGw != null ? { user: userGw } : {}),
      };
    }
    steps.push({
      id: 'authGateway',
      // 两条认证路任一通 = 该步完成；两面都缺 = 该 harness 无此概念。
      state:
        (authPart?.state === 'ok' || gatewayPart?.state === 'ok') ? 'ok'
        : (!probe && !surface?.gateway) ? 'unsupported'
        : 'pending',
      auth: authPart,
      gateway: gatewayPart,
    });

    // ③ 默认权限（可选增强，面缺席 = 不出步）：档位词表随步下发（嵌套 permissions
    // 段，与 gateway 段同形）。项目视图且面支持项目级覆盖时，项目档未配 = 继承
    // 全局档（有效配置就是全局档），按已完成算；项目档读失败才 pending。
    if (surface?.permissions) {
      const hasProjectOverride = surface.permissions.projectFile != null && projectCtx != null;
      const permFile = hasProjectOverride ? surface.permissions.projectFile! : surface.permissions.file;
      const permCtx = hasProjectOverride
        ? { projectPath: projectCtx!.projectPath, homedir: os.homedir() }
        : { projectPath: null, homedir: os.homedir() };
      let permCurrent: string | null = null;
      let globalCurrent: string | null = null;
      let projectReadable = true;
      try {
        permCurrent = surface.permissions.current(await surface.read(permFile, permCtx));
      } catch {
        projectReadable = false;
      }
      if (hasProjectOverride) {
        try {
          globalCurrent = surface.permissions.current(
            await surface.read(surface.permissions.file, { projectPath: null, homedir: os.homedir() }),
          );
        } catch {
          globalCurrent = null;
        }
      } else {
        globalCurrent = permCurrent;
      }
      const inherited = hasProjectOverride && projectReadable && permCurrent == null;
      const state = projectReadable && (permCurrent != null || inherited) ? 'ok' : 'pending';
      steps.push({
        id: 'permissions',
        state,
        optional: true,
        permissions: {
          state,
          optional: true,
          file: permFile,
          projectFile: surface.permissions.projectFile ?? null,
          inherited,
          globalCurrent,
          modes: surface.permissions.modes,
          recommended: surface.permissions.recommended,
          current: permCurrent,
        },
      });
    }

    // ④ 通用配置：有 config 面 = 可管理（管理落点，不是里程碑）。模型配置已并入
    // 步②网关表单（2026-12-08 用户裁决：步②已含步③内容，删独立模型步）。
    steps.push({ id: 'general', state: surface ? 'ok' : 'unsupported' });

    sendJson(res, 200, { harness, steps });
    return true;
  }

  return false;
}
