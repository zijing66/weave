import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  api,
  type ConfigModelOption,
  type GatewayEntryRow,
  type GatewayPreviewResponse,
  type SetupStep,
} from '@/lib/api';
import type { Harness } from '@weavecode/core/harness';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText } from '@/lib/action-feedback';
import { splitModelValue } from '@/lib/config-form';
import { NEW_PROFILE_ID, draftOfGateway, type ProfileDraft } from './gateway-model';
import { publishModelCandidates } from './model-candidates';

/** 网关表单状态与档案动作（档案折叠条、新建草稿、测试连通、两段式预览确认）。 */
export function useGatewayForm({
  gateway,
  harness,
  projectId,
  onDone,
}: {
  gateway: NonNullable<SetupStep['gateway']>;
  harness: Harness;
  projectId: number | null;
  onDone: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const queryClient = useQueryClient();
  // 项目视图三分：支持项目级覆盖（操作只留档案行激活）/ 网关为全局配置（整体只读）/ 全局视图。
  const projectView = projectId != null && gateway.projectFile != null;
  const globalOnlyView = projectId != null && gateway.projectFile == null;
  const scope = projectView ? projectId : null;
  const [saving, setSaving] = useState(false);
  const [removeTarget, setRemoveTarget] = useState<GatewayEntryRow | null>(null);
  // --- 档案折叠条（唯一视图；多份可同时展开）：展开即预填草稿，未改动收起不落盘 ---
  /** 展开编辑只在全局表单区（项目级覆盖只经档案行激活，现裁决不变）。 */
  const editable = !projectView;
  const [expandedProfiles, setExpandedProfiles] = useState<Set<string>>(new Set());
  const [profileDrafts, setProfileDrafts] = useState<Record<string, ProfileDraft>>({});
  const [showProfileToken, setShowProfileToken] = useState<Record<string, boolean>>({});
  /** 档案折叠条内「测试连通」拉到的候选（按档案 id 分键）。 */
  const [profileCandidates, setProfileCandidates] = useState<Record<string, ConfigModelOption[] | null>>({});
  const [profileTestState, setProfileTestState] = useState<Record<string, 'idle' | 'testing' | 'ok' | 'fail'>>({});
  const [profileTestNotes, setProfileTestNotes] = useState<Record<string, string | null>>({});
  const [profileBusy, setProfileBusy] = useState<Record<string, boolean>>({});
  /** 新建：展开态虚拟档案（NEW_PROFILE_ID 折叠条；保存时以草稿里的名字落库）。 */
  const [newProfileName, setNewProfileName] = useState('');
  const [newProfileDraft, setNewProfileDraft] = useState<ProfileDraft | null>(null);
  /** 写前预览弹层（确认后才真正落盘）。 */
  const [preview, setPreview] = useState<GatewayPreviewResponse['sections'] | null>(null);
  /** 预览确认后要执行的动作（id 激活 / 草稿保存并激活）。 */
  const [pendingAction, setPendingAction] = useState<(() => Promise<void>) | null>(null);

  const cur = gateway.current;

  /** preview → DiffDialog；确认后执行 pendingAction（两段式的公共路径）。 */
  const previewThen = async (run: () => Promise<void>, previewBody: Record<string, unknown>): Promise<void> => {
    setSaving(true);
    try {
      const r = await api.postConfigGateway({ harness, action: 'preview', projectId: scope, ...previewBody });
      if ((r.sections ?? []).length === 0) {
        // 无变化 = 直接执行（落盘幂等，不弹空 diff）
        await run();
        return;
      }
      setPendingAction(() => run);
      setPreview(r.sections!);
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
    }
  };

  /** 按给定地址/Key 拉模型清单（档案展开与草稿补丁共用；失败静默）。 */
  const fetchProfileCandidates = async (
    id: string,
    baseUrl: string,
    token: string,
    wireFormat: string,
    modelsUrl: string,
  ): Promise<void> => {
    if (!baseUrl || !token) return;
    try {
      const r = await api.postConfigModels({
        harness,
        file: gateway.file,
        projectId: null,
        baseUrl,
        authToken: token,
        apiKey: token,
        wireFormat,
        ...(modelsUrl ? { modelsUrl } : {}),
      });
      if (r.models.length > 0) {
        setProfileCandidates((c) => ({ ...c, [id]: r.models }));
        publishModelCandidates(queryClient, harness, r.models);
      }
    } catch {
      // 拉不到 = 该档案维持纯手输（草稿既有值不受影响）
    }
  };

  // --- 档案折叠条：展开/收起（首展预填草稿，凭据/线格式随行集回填）与草稿补丁 ---
  /** 档案存值 → 展开态草稿（首展预填与「重置」同一份）。 */
  const draftOf = (g: GatewayEntryRow): ProfileDraft => draftOfGateway(g, gateway.defaultWireFormat);

  const toggleProfile = (g: GatewayEntryRow): void => {
    if (!editable) return;
    setExpandedProfiles((prev) => {
      const next = new Set(prev);
      if (next.has(g.id)) {
        next.delete(g.id);
      } else {
        next.add(g.id);
        // 展开即按档案存值拉模型清单（候选回填下拉；失败静默 = 纯手输照旧）
        void fetchProfileCandidates(g.id, g.baseUrl, g.authToken, g.wireFormat || gateway.defaultWireFormat, g.modelsUrl ?? '');
        setProfileDrafts((d) => (d[g.id] ? d : { ...d, [g.id]: draftOf(g) }));
      }
      return next;
    });
  };

  /** 展开态草稿只在展开期间持有；档案数据变了（保存/激活后 onDone 重拉）也不覆盖未保存草稿。 */
  const patchProfileDraft = (id: string, patch: Partial<ProfileDraft>): void => {
    setProfileDrafts((d) => (d[id] ? { ...d, [id]: { ...d[id], ...patch } } : d));
  };

  /** 放弃草稿改动：回到档案存值（测试结果随之作废，候选按存值重拉）。 */
  const resetProfileDraft = (g: GatewayEntryRow): void => {
    setProfileDrafts((d) => ({ ...d, [g.id]: draftOf(g) }));
    setProfileCandidates((c) => ({ ...c, [g.id]: null }));
    setProfileTestState((c) => ({ ...c, [g.id]: 'idle' }));
    setProfileTestNotes((c) => ({ ...c, [g.id]: null }));
    void fetchProfileCandidates(g.id, g.baseUrl, g.authToken, g.wireFormat || gateway.defaultWireFormat, g.modelsUrl ?? '');
  };

  /** 档案折叠条内测试：list=false 只验连通，true 拉清单回填候选。 */
  const testProfile = async (g: GatewayEntryRow, list: boolean): Promise<void> => {
    const draft = profileDrafts[g.id];
    if (!draft) return;
    setProfileTestState((c) => ({ ...c, [g.id]: 'testing' }));
    setProfileTestNotes((c) => ({ ...c, [g.id]: null }));
    try {
      const r = await api.postConfigModels({
        harness,
        file: gateway.file,
        projectId: null,
        ...(draft.baseUrl ? { baseUrl: draft.baseUrl } : {}),
        ...(draft.authToken ? { authToken: draft.authToken, apiKey: draft.authToken } : {}),
        wireFormat: draft.wireFormat || gateway.defaultWireFormat,
        ...(draft.modelsUrl ? { modelsUrl: draft.modelsUrl } : {}),
        mode: list ? 'list' : 'test',
        ...(draft.models[0]?.id ? { model: splitModelValue(draft.models[0].id).model } : {}),
      });
      if (list) {
        setProfileCandidates((c) => ({ ...c, [g.id]: r.models.length > 0 ? r.models : null }));
        if (r.models.length > 0) publishModelCandidates(queryClient, harness, r.models);
      }
      if (r.credential === 'ok') {
        setProfileTestState((c) => ({ ...c, [g.id]: 'ok' }));
        setProfileTestNotes((c) => ({ ...c, [g.id]: list ? t('cfg.setup.testOk', { n: r.models.length }) : t('cfg.setup.testConnected') }));
      } else if (r.credential === 'set') {
        setProfileTestState((c) => ({ ...c, [g.id]: list ? 'ok' : 'idle' }));
        setProfileTestNotes((c) => ({ ...c, [g.id]: list ? t('cfg.setup.testLocal', { n: r.models.length }) : t('cfg.setup.testNeedModel') }));
      } else {
        setProfileTestState((c) => ({ ...c, [g.id]: list ? 'ok' : 'idle' }));
        setProfileTestNotes((c) => ({ ...c, [g.id]: list ? t('cfg.setup.testLocal', { n: r.models.length }) : t('cfg.setup.testLocalPlain') }));
      }
    } catch (e) {
      setProfileTestState((c) => ({ ...c, [g.id]: 'fail' }));
      setProfileTestNotes((c) => ({ ...c, [g.id]: t('cfg.setup.testFail', { error: errorText(e) }) }));
    }
  };

  /** 仅保存档案（同名 upsert，不动激活态、不预览）。 */
  const saveProfile = async (g: GatewayEntryRow): Promise<void> => {
    const draft = profileDrafts[g.id];
    if (!draft) return;
    setProfileBusy((c) => ({ ...c, [g.id]: true }));
    try {
      await api.postConfigGateway({
        harness,
        action: 'save',
        name: g.name,
        baseUrl: draft.baseUrl,
        authToken: draft.authToken,
        ...(draft.models.length > 0 ? { models: draft.models } : { models: [] }),
        wireFormat: draft.wireFormat || gateway.defaultWireFormat,
        modelsUrl: draft.modelsUrl ?? '',
        projectId: null,
      });
      show('success', t('cfg.setup.profileSaved'));
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setProfileBusy((c) => ({ ...c, [g.id]: false }));
    }
  };

  /** 保存草稿并激活：先 save 落档案（拿同名档案 id），再走 preview 两段式激活。 */
  const saveAndActivateProfile = (g: GatewayEntryRow): void => {
    const draft = profileDrafts[g.id];
    if (!draft) return;
    const wire = draft.wireFormat || gateway.defaultWireFormat;
    void previewThen(
      async () => {
        setProfileBusy((c) => ({ ...c, [g.id]: true }));
        try {
          const r = await api.postConfigGateway({
            harness,
            action: 'save',
            name: g.name,
            baseUrl: draft.baseUrl,
            authToken: draft.authToken,
            models: draft.models,
            wireFormat: wire,
            modelsUrl: draft.modelsUrl ?? '',
            projectId: null,
          });
          if (r.gateway) {
            await api.postConfigGateway({ harness, action: 'activate', id: r.gateway.id, projectId: scope });
          }
          show('success', t('cfg.setup.activateOk'));
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setProfileBusy((c) => ({ ...c, [g.id]: false }));
        }
      },
      { baseUrl: draft.baseUrl, authToken: draft.authToken, models: draft.models, wireFormat: wire, modelsUrl: draft.modelsUrl ?? '' },
    );
  };

  /** 档案改名（id/激活态/清单保留；重名 409 → 行上红字，输入框不落值）。 */
  const renameProfile = async (id: string, name: string, input: HTMLInputElement): Promise<void> => {
    try {
      await api.postConfigGateway({ harness, action: 'rename', id, name, projectId: null });
      show('success', t('cfg.setup.profileRenamed'));
      onDone();
    } catch (e) {
      input.value = gateway.gateways.find((g) => g.id === id)?.name ?? input.value;
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    }
  };

  /** 按档案一键激活（模型清单整组切；项目上下文 = 项目级独立激活）。 */
  const activate = async (id: string): Promise<void> => {
    await previewThen(
      async () => {
        setSaving(true);
        try {
          await api.postConfigGateway({ harness, action: 'activate', id, projectId: scope });
          show('success', t('cfg.setup.activateOk'));
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setSaving(false);
        }
      },
      { id },
    );
  };

  /** 激活档案与活文件有没有差异（口径 = 活文件反向识别出的现行网关是否仍等于该档案
   * 的地址/线格式；外部手改配置文件即出现差异，重激活即对齐）。 */
  const driftedFromLive = (g: GatewayEntryRow): boolean => {
    if (!cur) return true;
    return cur.baseUrl !== g.baseUrl || (cur.wireFormat ?? gateway.defaultWireFormat) !== (g.wireFormat || gateway.defaultWireFormat);
  };

  const remove = async (id: string): Promise<void> => {
    setSaving(true);
    try {
      await api.postConfigGateway({ harness, action: 'remove', id, projectId: null });
      show('success', t('cfg.setup.removeOk'));
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
      setRemoveTarget(null);
    }
  };

  /** 切回官方默认（清网关键，登录态不动）；项目上下文 = 清项目覆盖回落全局。 */
  const reset = async (): Promise<void> => {
    setSaving(true);
    try {
      await api.postConfigGateway({ harness, action: 'reset', projectId: scope });
      show('success', t('cfg.setup.resetOk'));
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setSaving(false);
    }
  };

  // --- 新建虚拟档案条：打开即空白草稿；现行网关在而档案清单空（如 agy 直配过
  // 配置文件从没存过档案）= 预填现行值并拉候选，一拍存档不重录 ---
  const openNewProfile = (): void => {
    setExpandedProfiles((prev) => new Set(prev).add(NEW_PROFILE_ID));
    const seed = gateway.gateways.length === 0 && cur?.baseUrl ? cur : null;
    setNewProfileDraft({
      baseUrl: seed?.baseUrl ?? '',
      authToken: seed?.authToken ?? '',
      wireFormat: seed?.wireFormat || gateway.defaultWireFormat,
      modelsUrl: '',
      models: [],
    });
    if (seed?.baseUrl && seed.authToken) {
      void fetchProfileCandidates(
        NEW_PROFILE_ID,
        seed.baseUrl,
        seed.authToken,
        seed.wireFormat || gateway.defaultWireFormat,
        '',
      );
    }
  };

  const dismissNewProfile = (): void => {
    setNewProfileDraft(null);
    setNewProfileName('');
    setExpandedProfiles((prev) => {
      const next = new Set(prev);
      next.delete(NEW_PROFILE_ID);
      return next;
    });
  };

  /** 新建草稿保存为具名档案（同名 upsert；保存后收起虚拟条、清草稿）。 */
  const saveNewProfile = async (): Promise<void> => {
    const draft = newProfileDraft;
    const name = newProfileName.trim();
    if (!draft || !name || !draft.baseUrl || !draft.authToken) return;
    setProfileBusy((c) => ({ ...c, [NEW_PROFILE_ID]: true }));
    try {
      await api.postConfigGateway({
        harness,
        action: 'save',
        name,
        baseUrl: draft.baseUrl,
        authToken: draft.authToken,
        ...(draft.models.length > 0 ? { models: draft.models } : { models: [] }),
        wireFormat: draft.wireFormat || gateway.defaultWireFormat,
        modelsUrl: draft.modelsUrl ?? '',
        projectId: null,
      });
      show('success', t('cfg.setup.profileSaved'));
      setNewProfileDraft(null);
      setNewProfileName('');
      setExpandedProfiles((prev) => {
        const next = new Set(prev);
        next.delete(NEW_PROFILE_ID);
        return next;
      });
      onDone();
    } catch (e) {
      show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
    } finally {
      setProfileBusy((c) => ({ ...c, [NEW_PROFILE_ID]: false }));
    }
  };

  /** 新建草稿保存并激活（save 落档案拿 id → preview 两段式 activate）。 */
  const saveAndActivateNewProfile = (): void => {
    const draft = newProfileDraft;
    const name = newProfileName.trim();
    if (!draft || !name || !draft.baseUrl || !draft.authToken) return;
    const wire = draft.wireFormat || gateway.defaultWireFormat;
    void previewThen(
      async () => {
        setProfileBusy((c) => ({ ...c, [NEW_PROFILE_ID]: true }));
        try {
          const r = await api.postConfigGateway({
            harness,
            action: 'save',
            name,
            baseUrl: draft.baseUrl,
            authToken: draft.authToken,
            models: draft.models,
            wireFormat: wire,
            modelsUrl: draft.modelsUrl ?? '',
            projectId: null,
          });
          if (r.gateway) {
            await api.postConfigGateway({ harness, action: 'activate', id: r.gateway.id, projectId: scope });
          }
          show('success', t('cfg.setup.activateOk'));
          setNewProfileDraft(null);
          setNewProfileName('');
          setExpandedProfiles((prev) => {
            const next = new Set(prev);
            next.delete(NEW_PROFILE_ID);
            return next;
          });
          onDone();
        } catch (e) {
          show('error', t('cfg.onboard.saveFailed', { error: errorText(e) }));
        } finally {
          setProfileBusy((c) => ({ ...c, [NEW_PROFILE_ID]: false }));
        }
      },
      { baseUrl: draft.baseUrl, authToken: draft.authToken, models: draft.models, wireFormat: wire, modelsUrl: draft.modelsUrl ?? '' },
    );
  };

  /** 新建条测试：list=false 只验连通，true 拉清单回填候选。 */
  const testNewProfile = async (list: boolean): Promise<void> => {
    const draft = newProfileDraft;
    if (!draft) return;
    setProfileTestState((c) => ({ ...c, [NEW_PROFILE_ID]: 'testing' }));
    setProfileTestNotes((c) => ({ ...c, [NEW_PROFILE_ID]: null }));
    try {
      const r = await api.postConfigModels({
        harness,
        file: gateway.file,
        projectId: null,
        ...(draft.baseUrl ? { baseUrl: draft.baseUrl } : {}),
        ...(draft.authToken ? { authToken: draft.authToken, apiKey: draft.authToken } : {}),
        wireFormat: draft.wireFormat || gateway.defaultWireFormat,
        ...(draft.modelsUrl ? { modelsUrl: draft.modelsUrl } : {}),
        mode: list ? 'list' : 'test',
        ...(draft.models[0]?.id ? { model: splitModelValue(draft.models[0].id).model } : {}),
      });
      if (list) {
        setProfileCandidates((c) => ({ ...c, [NEW_PROFILE_ID]: r.models.length > 0 ? r.models : null }));
        if (r.models.length > 0) publishModelCandidates(queryClient, harness, r.models);
      }
      if (r.credential === 'ok') {
        setProfileTestState((c) => ({ ...c, [NEW_PROFILE_ID]: 'ok' }));
        setProfileTestNotes((c) => ({ ...c, [NEW_PROFILE_ID]: list ? t('cfg.setup.testOk', { n: r.models.length }) : t('cfg.setup.testConnected') }));
      } else if (r.credential === 'set') {
        setProfileTestState((c) => ({ ...c, [NEW_PROFILE_ID]: list ? 'ok' : 'idle' }));
        setProfileTestNotes((c) => ({ ...c, [NEW_PROFILE_ID]: list ? t('cfg.setup.testLocal', { n: r.models.length }) : t('cfg.setup.testNeedModel') }));
      } else {
        setProfileTestState((c) => ({ ...c, [NEW_PROFILE_ID]: list ? 'ok' : 'idle' }));
        setProfileTestNotes((c) => ({ ...c, [NEW_PROFILE_ID]: list ? t('cfg.setup.testLocal', { n: r.models.length }) : t('cfg.setup.testLocalPlain') }));
      }
    } catch (e) {
      setProfileTestState((c) => ({ ...c, [NEW_PROFILE_ID]: 'fail' }));
      setProfileTestNotes((c) => ({ ...c, [NEW_PROFILE_ID]: t('cfg.setup.testFail', { error: errorText(e) }) }));
    }
  };

  return {
    projectView,
    globalOnlyView,
    scope,
    saving,
    removeTarget,
    setRemoveTarget,
    editable,
    expandedProfiles,
    profileDrafts,
    showProfileToken,
    setShowProfileToken,
    profileCandidates,
    profileTestState,
    profileTestNotes,
    profileBusy,
    newProfileName,
    setNewProfileName,
    newProfileDraft,
    setNewProfileDraft,
    preview,
    setPreview,
    pendingAction,
    setPendingAction,
    cur,
    toggleProfile,
    patchProfileDraft,
    resetProfileDraft,
    testProfile,
    saveProfile,
    saveAndActivateProfile,
    renameProfile,
    activate,
    driftedFromLive,
    remove,
    reset,
    openNewProfile,
    dismissNewProfile,
    saveNewProfile,
    saveAndActivateNewProfile,
    testNewProfile,
  };
}
