import type { MessagingCapability, PromptLimits } from '@/lib/api';
import type { ActionState } from '@/lib/action-feedback';

export interface SessionMessagesProps {
  sessionId: string;
  /** 会话所属项目（路由锚点；会话可能采集到跨项目事件，过滤只按 sessionId）。 */
  projectId: number;
  /** 会话显示名（title 回退 sessionId 前 8 位，调用方已解好）。 */
  label: string;
  /** 项目目录名（标题副行）：跨项目同名会话只靠会话名分不清。 */
  projectLabel: string;
  /** 该会话 harness 的能力行（TasksPanel 从能力矩阵按 harness 取）。 */
  capability: MessagingCapability;
  /** prompt 长度策略（服务端下发；未就绪 null = 不预检、不提示）。 */
  promptLimits: PromptLimits | null;
  /** 本会话被阻塞问答挂起（弹窗状态归 TasksPanel，与会话行图标/组头 tag 同一份）。 */
  answerPending?: boolean;
  /** 开作答弹窗：尾部那枚「回答」按钮（关掉不丢入口，答完待答面没了按钮随之消失）。 */
  onOpenAnswer?: () => void;
  /** 停止会话（向 pane 打一记 ESC）：与事件链组头那枚同一实现、同一 fb 键，
   *  两处按钮同转同灭。 */
  onInterrupt: (sessionId: string) => void;
  interruptStateOf: (sessionId: string) => ActionState;
  /** 挂起中（只藏不卸）：草稿与已选图片都还在，几扇对话各自独立互不影响。 */
  minimized: boolean;
  /** 对话已弹出到独立窗口：主窗隐藏的终端面板不再占用同一终端实例。 */
  poppedOut?: boolean;
  /** 挂起（浮窗限定：嵌入形态下切走由调用方置 `minimized`）。 */
  onMinimize?: () => void;
  /** 真销毁（浮窗限定：嵌入形态右栏就是这扇对话，没有关闭这回事；框架页 pane
   *  复用同一通道关自己的 pane）。 */
  onClose?: () => void;
  /** 嵌进任务视图右栏（不再套门户与蒙版、不可拖拽缩放，填满容器）。 */
  embedded?: boolean;
  /** 右上角「事件链」：把事件链开成弹窗（嵌入形态下才有这一枚）。 */
  onOpenChain?: () => void;
  /** 有活 Web 终端实例时才给：头部那枚切到右栏终端视图（busy/resume/gone 都不摆）。 */
  webTerminal?: {
    available: boolean;
    onOpen: () => void;
  } | null;
  /** 嵌入形态才给：把这扇对话弹出到独立框架页（右栏留占位 + 切回）。 */
  onPopout?: () => void;
  /** 独立框架页形态（/pane 弹出窗里的那扇）：状态读取窄化到本会话、询问清单
   *  就地拉、状态栏条跳过（配置入口在主窗），输入面照常可用。 */
  pane?: boolean;
  /** 框架页窗控·切回（头部右上角、关闭左侧）：视图归还主窗（主窗留空壳占位），
   *  本窗 pane 不销毁。 */
  onFrameReclaim?: () => void;
  /** 框架页窗控·关闭（头部右上角最右）：释放这扇 pane（主窗占位一并撤）。 */
  onFrameClose?: () => void;
  /** 框架页 pane 头部 = 拖拽把手：'grab'（悬停提示可拖）/'grabbing'（拖拽中）/
   *  缺省（主窗/浮窗）不带拖拽语义。 */
  headerCursor?: 'grab' | 'grabbing';
  /** 框架页 pane 的就地 Web 终端（ConversationPane 自持实例 id）：非空时终端
   *  覆盖「过滤行+气泡区+输入区」整块、只留标题行——与主窗 panel 覆盖同形。 */
  paneTerminal?: { instanceId: string; onClose: () => void } | null;
}
