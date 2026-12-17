import type { HookDispatch, HookEventRow } from '@/lib/api';
import { agentDispatchOf, rawOf, taskNotificationOf } from '@/lib/hook-payload';
import type { LifecycleGroup } from '@/components/tasks/build-lifecycle-groups';
import type { HarnessLifecycle } from '@weavecode/core/harness';

// ---------------------------------------------------------------------------
// 布局（纯函数，可单测）
// ---------------------------------------------------------------------------

export type MindmapKind =
  | 'group'
  | 'event'
  | 'cluster'
  | 'subagent'
  | 'notification'
  | 'rule'
  | 'handler'
  | 'dispatch';

/** 规则最小信息（命中链层级用；handlerType 缺失时跳过处理器层）。 */
export type RuleInfo = { name: string | null; handlerType: string | null };

export interface LaidNode {
  key: string;
  kind: MindmapKind;
  depth: number;
  y: number;
  group?: LifecycleGroup;
  event?: HookEventRow;
  dispatch?: HookDispatch;
  /** kind=rule：命中规则展示名（null → 显示 ruleId 短名）。 */
  ruleId?: string;
  ruleName?: string | null;
  /** kind=handler：处理器类型。 */
  handlerType?: string;
  /** kind=cluster：簇内工具事件（收起态摘要与明细面板用）。 */
  clusterEvents?: HookEventRow[];
  /** 派发子代理 id / 子代理结束的 agent_id（环成员回溯证据）。 */
  agentId?: string;
  /** 当前使用的 model（派发 resolvedModel / SessionStart raw.model）。 */
  model?: string;
  /** 派发环状态：true=子代理未返回（环不闭环）。仅派发事件节点有。 */
  agentRunning?: boolean;
  /** 真有（潜在）子节点才渲染折叠按钮——明细改点击节点右上面板承载。 */
  expandable: boolean;
  expanded: boolean;
  /** 本节点或其子路径上存在 pending 指令 — amber 高光。 */
  highlight: boolean;
}

export const COL_W = 400;
/** 渲染节点宽（与 MindmapNode 的 w-[280px] 对齐）——列间空隙 = COL_W - NODE_W。 */
export const NODE_W = 280;
/** 节点估高（单 tag 行 + 摘要行 + padding）——视口居中坐标用，非布局值。 */
export const NODE_H = 56;
/** 行距大于节点高度：父子边的 smoothstep 折线才有可见竖直段（DAG 连线）。 */
const ROW_H = 128;

/**
 * 簇内还有工具调用没返回（PreToolUse 未等到同 tool_use_id 的 PostToolUse）——
 * 未完成的簇不画尾回环（同派发环「未收到返回不闭环」口径）。缺 tool_use_id 的
 * 事件（非 claude 来源）退化按 Pre 计数多于 Post 判。
 */
function toolClusterRunning(events: readonly HookEventRow[]): boolean {
  const open = new Set<string>();
  let idless = 0;
  for (const e of events) {
    const id = rawOf(e).tool_use_id;
    if (typeof id !== 'string' || !id) {
      idless += e.eventType === 'PreToolUse' ? 1 : -1;
      continue;
    }
    if (e.eventType === 'PostToolUse') open.delete(id);
    else open.add(id);
  }
  return open.size > 0 || idless > 0;
}

/** SessionStart 携带的会话 model（其余事件类型无 model 字段）。 */
export function sessionModelOf(event: HookEventRow): string | undefined {
  if (event.eventType !== 'SessionStart') return undefined;
  const m = rawOf(event).model;
  return typeof m === 'string' && m ? m : undefined;
}

/** 边：closure=true 是闭环回边（末事件 → prompt 根，成环，左出左入走外侧
 *  通道，实线）；vertical=true 是同列时序链（底出顶入，防跨列锚点绕行交叉）；
 *  dashed=true 是弱化从属连线（虚线，展开簇的首边）；clusterLoop / ringLoop
 *  是「子回父」环（簇尾回环虚线、派发环回锚实线）：子端左连接点出（与父
 *  节点邻近）、列间空隙手算折点、父端右 78% 入点（与父的出点错开防交叉）
 *  ——内置 smoothstep 会横穿成员列，waypoints 绕行才成环。静态描边。 */
export interface LaidEdge {
  id: string;
  source: string;
  target: string;
  closure?: boolean;
  vertical?: boolean;
  dashed?: boolean;
  clusterLoop?: boolean;
  ringLoop?: boolean;
  waypoints?: { x: number; y: number }[];
}

/**
 * 展开集驱动的可见树 + 分层布局（depth 列、叶子顺序流、父居子中）：
 * 层级 = prompt 组 → hook 事件（SubagentStop=子代理分型）→ 命中规则 →
 * 处理器（handlerType 已知时）→ 派发结果。**组内事件按实际调用时序成链**：
 * 根→首事件→…→末事件→根（虚线闭环）——一次 prompt 完成闭环，非放射 DAG。
 * 节点明细走点击右上角浮层。
 */
export function layoutMindmap(
  groups: LifecycleGroup[],
  expanded: ReadonlySet<string>,
  ruleInfo: ReadonlyMap<string, RuleInfo>,
  sessionModel: string | undefined,
  lifecycle: HarnessLifecycle,
): { nodes: LaidNode[]; edges: LaidEdge[] } {
  interface TNode {
    key: string;
    kind: MindmapKind;
    group?: LifecycleGroup;
    event?: HookEventRow;
    dispatch?: HookDispatch;
    ruleId?: string;
    ruleName?: string | null;
    handlerType?: string;
    clusterEvents?: HookEventRow[];
    agentId?: string;
    model?: string;
    /** 派发环：true=子代理尚未返回（不画闭环）。 */
    agentRunning?: boolean;
    children: TNode[];
    /** 有（潜在）子节点——折叠按钮只给这类块。 */
    hasPotential: boolean;
    /** 自身或子树含 pending 指令（回传高光）。 */
    highlight: boolean;
  }

  const dispatchNodes = (list: HookDispatch[]): TNode[] =>
    list.map((d) => {
      const pending = d.status === 'pending';
      // 派发是叶子：明细由点击节点的右上面板承载（不再有 detail 子层）。
      return {
        key: `d:${d.id}`,
        kind: 'dispatch' as const,
        dispatch: d,
        children: [],
        hasPotential: false,
        highlight: pending,
      };
    });

  /** 事件的命中链子树：按 ruleId 去重 → rule →（已知类型时）handler → dispatch。 */
  const hitChain = (eventId: number, dispatches: HookDispatch[]): TNode[] => {
    const byRule = new Map<string, HookDispatch[]>();
    for (const d of dispatches) {
      const list = byRule.get(d.ruleId) ?? [];
      list.push(d);
      byRule.set(d.ruleId, list);
    }
    const out: TNode[] = [];
    for (const [ruleId, ds] of byRule) {
      const rKey = `e:${eventId}:r:${ruleId}`;
      const info = ruleInfo.get(ruleId);
      const pending = ds.some((d) => d.status === 'pending');
      const dispatchKids = dispatchNodes(ds);
      let kids: TNode[];
      if (info?.handlerType) {
        const hKey = `${rKey}:h`;
        kids = [
          {
            key: hKey,
            kind: 'handler',
            handlerType: info.handlerType,
            children: dispatchKids,
            hasPotential: dispatchKids.length > 0,
            highlight: pending,
          },
        ];
      } else {
        kids = dispatchKids; // 规则已删/类型未知：跳过处理器层
      }
      out.push({
        key: rKey,
        kind: 'rule',
        ruleId,
        ruleName: info ? info.name : null,
        children: kids,
        hasPotential: kids.length > 0,
        highlight: pending,
      });
    }
    return out;
  };

  const roots: TNode[] = [];
  /** 派发环收集（walk 后重构成链）：锚节点 + 环成员 + 是否已返回（可闭环）。 */
  const rings: { anchor: TNode; members: TNode[]; closed: boolean }[] = [];
  for (const g of groups) {
    const gKey = `g:${g.id}`;
    const children: TNode[] = [];
    if (expanded.has(gKey)) {
      if (g.events.length > 0) {
        // 主链 = 非环成员事件（时序）。三类节点：
        // ① 派发锚（PostToolUse + toolResponse.agentId）——进主链，登记锚表；
        // ② 环成员：SubagentStop.agent_id / task-notification 匹配锚 → 挂锚下
        //    不进主链（子代理的生命周期挂回派发节点，成独立环）；
        // ③ 其余 SubagentStop → 时序前驱分叉（同步子代理，无派发证据）。
        const chain: TNode[] = [];
        const nodesByRow = new Map<number, TNode>();
        /** 派发锚索引：agentId / tool_use_id → 锚节点。 */
        const anchors = new Map<string, TNode>();
        const ringMembers = new Map<TNode, TNode[]>();
        let prevRow: HookEventRow | null = null;
        const emit = (e: HookEventRow): void => {
          const eKey = `e:${e.id}`;
          const hits = g.dispatches.filter((d) => d.eventId === e.id);
          const kids = expanded.has(eKey) ? hitChain(e.id, hits) : [];
          const isSub = e.eventType === lifecycle.subagentStop;
          const ad = agentDispatchOf(e);
          const notif = taskNotificationOf(e);

          // 环成员归锚：先于主链判定（匹配则挂锚、不占主链）
          if (notif || isSub) {
            const raw = rawOf(e);
            const agentId =
              notif?.taskId ?? (typeof raw.agent_id === 'string' ? raw.agent_id : null);
            const anchor =
              (notif?.toolUseId ? anchors.get(notif.toolUseId) : undefined) ??
              (agentId ? anchors.get(agentId) : undefined);
            if (anchor) {
              const member: TNode = {
                key: eKey,
                kind: notif ? 'notification' : 'subagent',
                event: e,
                children: kids,
                hasPotential: kids.length > 0,
                highlight: kids.some((k) => k.highlight),
                // 环成员继承派发锚的 model（子代理实际使用的模型）
                model: anchor.model,
                agentId: anchor.agentId,
              };
              const list = ringMembers.get(anchor) ?? [];
              list.push(member);
              ringMembers.set(anchor, list);
              nodesByRow.set(e.id, member);
              if (notif) anchor.agentRunning = false; // 收到返回 → 环可闭环
              return;
            }
            // 通知挂不上锚（派发在窗口外）：留主链作普通事件，不丢证据
          }

          const node: TNode = {
            key: eKey,
            kind: notif ? 'notification' : isSub ? 'subagent' : 'event',
            event: e,
            children: kids,
            hasPotential: hits.length > 0, // 无触发指令的事件是叶子——不给折叠按钮
            highlight: kids.some((k) => k.highlight),
            agentId: ad?.agentId ?? notif?.taskId ?? undefined,
            model: ad?.model ?? sessionModelOf(e), // 派发=resolvedModel；SessionStart=会话 model
            agentRunning: ad ? true : undefined,
          };
          if (ad) {
            anchors.set(ad.agentId, node);
            if (ad.toolUseId) anchors.set(ad.toolUseId, node);
            ringMembers.set(node, []);
          }

          if (isSub) {
            const prevNode = prevRow ? nodesByRow.get(prevRow.id) : undefined;
            if (prevNode) {
              prevNode.children.unshift(node); // 分叉：挂前驱下、恒显示
              prevNode.highlight = prevNode.highlight || node.highlight;
              prevRow = e;
              nodesByRow.set(e.id, node);
              return;
            }
            // 首事件即 SubagentStop（无前驱）：退化并入主链
          }
          chain.push(node);
          nodesByRow.set(e.id, node);
          prevRow = e;
        };
        // 连续 Pre/PostToolUse（无派发证据、无命中指令）折成簇默认收起——
        // 工具调用是事件链噪音主体，点簇展开还原为成员事件（时序竖链）。
        let buf: HookEventRow[] = [];
        const flushBuf = (): void => {
          if (buf.length === 0) return;
          if (buf.length >= 2) {
            const cKey = `c:${buf[0]!.id}`;
            chain.push({
              key: cKey,
              kind: 'cluster',
              children: expanded.has(cKey)
                ? buf.map((ev) => ({
                    key: `e:${ev.id}`,
                    kind: 'event' as const,
                    event: ev,
                    children: [],
                    hasPotential: false,
                    highlight: false,
                  }))
                : [],
              hasPotential: true,
              highlight: false,
              clusterEvents: buf,
            });
            prevRow = null; // 簇是主链断点：其后 SubagentStop 前驱不可见 → 退化进主链
          } else {
            emit(buf[0]!); // 孤立工具事件不折（与散事件同形）
          }
          buf = [];
        };
        for (const e of g.events) {
          const isToolNoise =
            (e.eventType === 'PreToolUse' || e.eventType === 'PostToolUse') &&
            !agentDispatchOf(e) &&
            !g.dispatches.some((d) => d.eventId === e.id);
          if (isToolNoise) {
            buf.push(e);
            continue;
          }
          flushBuf();
          emit(e);
        }
        flushBuf();
        // 环成员挂锚前部（分叉语义，先于命中链子树展示）。
        // 派发即生子节点：锚下尚无成员且子代理执行中 → 先生成占位子节点
        //（SubagentStop/task-notification 到达后由真实事件节点替换）。
        for (const [anchor, members] of ringMembers) {
          if (members.length === 0 && anchor.agentRunning) {
            members.push({
              key: `${anchor.key}:agent`,
              kind: 'subagent',
              children: [],
              hasPotential: false,
              highlight: false,
              agentId: anchor.agentId,
              model: anchor.model,
              agentRunning: true,
            });
          }
          if (members.length > 0) {
            anchor.children = [...members, ...anchor.children];
            anchor.highlight = anchor.highlight || members.some((m) => m.highlight);
            rings.push({ anchor, members, closed: !anchor.agentRunning });
          }
        }
        children.push(...chain);
      } else {
        // 游离指令组（orphan，调用方已过滤）：指令直挂 prompt 根下。
        children.push(...dispatchNodes(g.dispatches));
      }
    }
    const hl =
      children.some((c) => c.highlight) || g.dispatches.some((d) => d.status === 'pending');
    roots.push({
      key: gKey,
      kind: 'group',
      group: g,
      children,
      hasPotential: g.events.length > 0 || g.dispatches.length > 0,
      highlight: hl,
      model: sessionModel,
    });
  }

  // 后序分配 y：叶子占槽递增，父取子中点；边构建随遍历走。
  const nodes: LaidNode[] = [];
  const edges: LaidEdge[] = [];
  let cursor = 0;
  const walk = (n: TNode, depth: number, parentKey: string | null): number => {
    if (parentKey) edges.push({ id: `${parentKey}->${n.key}`, source: parentKey, target: n.key });
    let y: number;
    if (n.children.length === 0) {
      y = cursor * ROW_H;
      cursor += 1;
    } else {
      const first = walk(n.children[0], depth + 1, n.key);
      let last = first;
      for (let i = 1; i < n.children.length; i++) last = walk(n.children[i], depth + 1, n.key);
      y = (first + last) / 2;
    }
    nodes.push({
      key: n.key,
      kind: n.kind,
      depth,
      y,
      group: n.group,
      event: n.event,
      dispatch: n.dispatch,
      ruleId: n.ruleId,
      ruleName: n.ruleName,
      handlerType: n.handlerType,
      clusterEvents: n.clusterEvents,
      agentId: n.agentId,
      model: n.model,
      agentRunning: n.agentRunning,
      expandable: n.hasPotential,
      expanded: expanded.has(n.key),
      highlight: n.highlight,
    });
    return y;
  };
  for (const r of roots) walk(r, 0, null);

  // 组内事件改为**实际调用时序链 + 闭环**：删 walk 生成的根→事件放射边，
  // 改 根→首事件→…→末事件→根（closure 虚线回边）——一次 prompt 首尾相接
  // 成环（可成环，非 DAG）；事件的规则/指令子树边保留。
  for (const r of roots) {
    if (r.kind !== 'group') continue;
    const evs = r.children.filter(
      (c) =>
        c.kind === 'event' ||
        c.kind === 'cluster' ||
        c.kind === 'subagent' ||
        c.kind === 'notification',
    );
    if (evs.length === 0) continue; // orphan 直挂 dispatch 维持放射
    const evKeys = new Set(evs.map((c) => c.key));
    for (let i = edges.length - 1; i >= 0; i--) {
      const e = edges[i]!;
      if (e.source === r.key && evKeys.has(e.target)) edges.splice(i, 1);
    }
    edges.push({ id: `${r.key}->${evs[0]!.key}`, source: r.key, target: evs[0]!.key });
    for (let i = 0; i + 1 < evs.length; i++) {
      // 同列时序链：底出顶入直连（vertical），不走跨列锚点绕行
      edges.push({
        id: `${evs[i]!.key}->${evs[i + 1]!.key}`,
        source: evs[i]!.key,
        target: evs[i + 1]!.key,
        vertical: true,
      });
    }
    // 闭环回根 = 该 prompt 已等到自己的 Stop（正常结束）；进行中/中断
    //（open，没有 Stop 这一闭环事件）不画回边。
    if (!r.group?.open) {
      edges.push({
        id: `${evs[evs.length - 1]!.key}->${r.key}`,
        source: evs[evs.length - 1]!.key,
        target: r.key,
        closure: true,
      });
    }
  }

  // 派发环：删 walk 给环成员生成的 锚→成员 放射边，改 锚→SubagentStop?→
  // task-notification 链；**收到返回通知才补 环→锚 闭环回边**——执行中的
  // 子代理（未返回）保持开环。
  // 簇展开：簇→成员的放射边改竖链（成员同列时序，底出顶入，防绕行）。
  const collectClusters = (n: TNode): TNode[] => [
    ...(n.kind === 'cluster' ? [n] : []),
    ...n.children.flatMap(collectClusters),
  ];
  const yOf = new Map(nodes.map((n) => [n.key, n.y]));
  const depthOf = new Map(nodes.map((n) => [n.key, n.depth]));
  for (const c of roots.flatMap(collectClusters)) {
    if (c.children.length === 0) continue;
    const kidKeys = new Set(c.children.map((k) => k.key));
    for (let i = edges.length - 1; i >= 0; i--) {
      const e = edges[i]!;
      if (e.source === c.key && kidKeys.has(e.target)) edges.splice(i, 1);
    }
    // 首尾虚线（簇↔子节点的从属连线弱化）+ 成员间实线时序链，成下探闭环。
    edges.push({
      id: `${c.key}->${c.children[0]!.key}`,
      source: c.key,
      target: c.children[0]!.key,
      dashed: true,
    });
    for (let i = 0; i + 1 < c.children.length; i++) {
      edges.push({
        id: `${c.children[i]!.key}->${c.children[i + 1]!.key}`,
        source: c.children[i]!.key,
        target: c.children[i + 1]!.key,
        vertical: true,
      });
    }
    // 尾回环手算折点：末成员**左出**（与父节点邻近的连接点——左缘直对
    // 簇列，进空隙即朝父方向）→ 空隙内上行至簇入点高 → 左入簇右 78%。
    // 内置 smoothstep 会横穿成员列（水平段固定在 target 高度），手算绕行
    // 才成环。y 对齐 handle 实际锚点：源=节点中线（'c' 左出中点），
    // 目标=右缘 78%（'rt'），首尾段才水平不斜。
    // 簇内还有在飞的工具调用 → 不画回环（回路虚线得等真返回）。
    if (toolClusterRunning(c.clusterEvents ?? [])) continue;
    const lastKid = c.children[c.children.length - 1]!;
    const ys = (yOf.get(lastKid.key) ?? 0) + NODE_H / 2;
    const yt = (yOf.get(c.key) ?? 0) + NODE_H * 0.78;
    const cDepth = depthOf.get(c.key) ?? 0;
    const gapX = cDepth * COL_W + NODE_W + (COL_W - NODE_W) / 2;
    edges.push({
      id: `${lastKid.key}->${c.key}`,
      source: lastKid.key,
      target: c.key,
      clusterLoop: true,
      waypoints: [
        { x: gapX, y: ys },
        { x: gapX, y: yt },
      ],
    });
  }

  for (const { anchor, members, closed } of rings) {
    const memberKeys = new Set(members.map((m) => m.key));
    for (let i = edges.length - 1; i >= 0; i--) {
      const e = edges[i]!;
      if (e.source === anchor.key && memberKeys.has(e.target)) edges.splice(i, 1);
    }
    let prev = anchor.key;
    for (const m of members) {
      edges.push({ id: `${prev}->${m.key}`, source: prev, target: m.key, vertical: prev !== anchor.key });
      prev = m.key;
    }
    if (closed) {
      // 回锚与工具调用簇环同构：尾成员左出（与锚邻近）→ 空隙上行/下行 →
      // 锚右 78% 入（与锚的出点错开）；实线（clusterLoop 才虚线）。
      const aDepth = depthOf.get(anchor.key) ?? 0;
      const ys = (yOf.get(prev) ?? 0) + NODE_H / 2;
      const yt = (yOf.get(anchor.key) ?? 0) + NODE_H * 0.78;
      const gapX = aDepth * COL_W + NODE_W + (COL_W - NODE_W) / 2;
      edges.push({
        id: `${prev}->${anchor.key}`,
        source: prev,
        target: anchor.key,
        ringLoop: true,
        waypoints: [
          { x: gapX, y: ys },
          { x: gapX, y: yt },
        ],
      });
    }
  }
  return { nodes, edges };
}
