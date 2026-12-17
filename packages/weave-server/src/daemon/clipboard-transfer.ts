import { ClipboardTransferService } from './clipboard-transfer-service.js';
import {
  FolderClipboard,
  PowerShellClipboard,
  defaultFolderDir,
  pluginMediumOf,
  type PluginMediumSource,
} from './clipboard-transfer-media.js';

export {
  ClipboardTransferService,
  type TransferProgress,
  type ReceivedFile,
} from './clipboard-transfer-service.js';
export {
  PowerShellClipboard,
  FolderClipboard,
  type TransferMedium,
  type PluginMediumSource,
} from './clipboard-transfer-media.js';

/**
 * daemon 单例：介质注册表在此登记（内置两项 + 插件介质经此挂进）。
 * 新内置通路 = 加一项；插件通路 = weave-plugin.json 声明 transferMediums。
 */
export const clipboardTransferService = new ClipboardTransferService([
  { id: 'clipboard', label: '系统剪贴板', create: () => new PowerShellClipboard() },
  { id: 'folder', label: '共享文件夹', create: (o) => new FolderClipboard(o?.dir ?? defaultFolderDir()) },
]);

/**
 * 把插件介质登记进服务（loader 装载完成后调用一次；再调 = 全量替换插件段，
 * 内置两项不动——重载场景插件消失即被摘除）。
 */
export function registerPluginTransferMediums(mediums: PluginMediumSource[]): void {
  const kept = clipboardTransferService.mediumsOf().filter((m) => !m.id.includes(':'));
  const pluginMedia = mediums.map(pluginMediumOf);
  clipboardTransferService.replaceMediums([...kept, ...pluginMedia]);
}
