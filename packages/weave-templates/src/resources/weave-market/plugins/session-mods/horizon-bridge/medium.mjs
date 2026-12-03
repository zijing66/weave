import { spawn } from 'node:child_process';

/**
 * Horizon guestinfo 介质（weave 插件扩展点⑧）：SCP 协议消息经 VMware Tools
 * guestinfo 变量在宿主与 VDI 桌面之间摆渡——不依赖 HGFS 共享文件夹，Horizon
 * Instant Clone 环境即用（本机已实测：16KB 单值上限、读写双向通）。
 *
 * 协议映射：每条 SCP 消息 = guestinfo 变量的一次 set（消息文本全文进值）；
 * readText 轮询拉取对端写的消息。双向用两把变量键：
 *   weavetx.<slot>  = 本端写、对端读（slot = 通道名，缺省 default）
 * 接收游标 = 值内容哈希去重（同值不重发；发送节流窗内对端读到的都是新值）。
 *
 * 容量事实（2026-12-02 本机 Horizon VDI 实测）：guestinfo 单值经命令行传递
 * 上限 16KB（CreateProcess 32767 的一半）→ SCP chunkSize 建议 ≤8KB（base64 后 ~11KB）。
 */

const VMTOOLSD = 'C:/Program Files/VMware/VMware Tools/vmtoolsd.exe';
const KEY_PREFIX = 'weavetx';

export default {
  create(options = {}) {
    const slot = sanitizeSlot(options.slot ?? options.mediumSlot ?? 'default');
    return new GuestinfoClipboard(slot, options);
  },
};

function sanitizeSlot(raw) {
  const s = String(raw).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 32);
  return s || 'default';
}

class GuestinfoClipboard {
  #slot;
  #tool;
  #lastRead;
  #lastWritten;

  constructor(slot, options = {}) {
    this.#slot = slot;
    this.#tool = options.vmtoolsdPath || VMTOOLSD;
    this.#lastRead = null;
    this.#lastWritten = null;
  }

  get maxWriteBytes() {
    // spawn 命令行传值：CreateProcess 上限 32767 字符，扣掉 --cmd 前缀与 guestinfo 键名留一半。
    return 16000;
  }

  #run(args, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const child = spawn(this.#tool, ['--cmd', ...args], { windowsHide: true });
      let out = '';
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error('vmtoolsd timeout'));
      }, timeoutMs);
      child.stdout.on('data', (d) => (out += d.toString('utf8')));
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new Error(`vmtoolsd exit ${code}`));
      });
      child.stdin.end();
    });
  }

  async writeText(text) {
    // 同值去重：SCP 发送节流窗内重复写同一条消息没意义（对端按值变化感知新消息）
    if (text === this.#lastWritten) return;
    this.#lastWritten = text;
    await this.#run([`info-set guestinfo.${KEY_PREFIX}.${this.#slot} ${text}`]);
  }

  async readText() {
    const raw = await this.#run([`info-get guestinfo.${KEY_PREFIX}.${this.#slot}`]).catch(() => '');
    const text = raw.replace(/\r?\n$/, '');
    if (!text || text === this.#lastRead) return '';
    this.#lastRead = text;
    return text;
  }
}
