import { useQuery } from '@tanstack/react-query';
import { api, type CommandInputModeRow, type HarnessCommandRow } from '@/lib/api';

/**
 * `/` 命令候选与输入形态表（归 harness 能力面，随候选一起下发）：进面板取一次
 * （目录扫描，不随每条消息重取）。失败（daemon 正在重启 / 网络抖动）不把空表
 * 钉死——按 3s 退一拍重试，最多两拍；否则面板会一直「敲 / 没有候选」，只能等
 * 重挂载才自愈。
 */
export function useConvCommands(sessionId: string): {
  commands: HarnessCommandRow[] | null;
  inputModes: CommandInputModeRow[];
} {
  const query = useQuery({
    queryKey: ['session-commands', sessionId],
    queryFn: () => api.listSessionCommands(sessionId),
    retry: 2,
    retryDelay: 3000,
  });
  const commands = query.data ? query.data.commands : query.isError ? [] : null;
  const inputModes = query.data?.inputModes ?? [];
  return { commands, inputModes };
}
