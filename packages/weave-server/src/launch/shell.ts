/**
 * launch 条目命令的 spawn 形：command 是 shell 字符串（用户/会话的意图表达），
 * 按平台 shell 语义执行——win32 = powershell -Command，其余 = sh -c。
 * 这是 eval 面的**意图边界**（条目作者 = 持项目 token 的会话/用户，与宿主工具面
 * 同信任域），不是注入防线；cwd containment 在 core.checkCwd。
 */

export function platformShell(command: string): { command: string; args: string[] } {
  if (process.platform === 'win32') {
    return { command: 'powershell.exe', args: ['-NoLogo', '-Command', command] };
  }
  return { command: 'sh', args: ['-c', command] };
}
