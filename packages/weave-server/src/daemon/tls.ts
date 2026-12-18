import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { generate } from 'selfsigned';
import { getCertsDir } from '../db/paths.js';

/** 自签证书目录（`<dataDir>/local/certs`：本机身份，不随数据迁移）。 */
export function daemonCertsDir(): string {
  return getCertsDir();
}

/** 本机对外 IPv4：全部非 internal 地址（局域网访问面），去重排序求稳定序。 */
export function lanIps(): string[] {
  const out = new Set<string>();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) out.add(ni.address);
    }
  }
  return [...out].sort();
}

export interface AccessUrl {
  url: string;
  protocol: 'http' | 'https';
  /** local = 本机回环；lan = 局域网其他设备可达。 */
  scope: 'local' | 'lan';
}

/**
 * 守护进程的全部访问地址（`daemon status` 与设置页同一事实源）：单端口 HTTPS
 *（2026-11-23 裁决 HTTP 下线）——localhost + 每个局域网 IP 各一条。
 */
export function accessUrls(port: number): AccessUrl[] {
  const urls: AccessUrl[] = [{ url: `https://localhost:${port}`, protocol: 'https', scope: 'local' }];
  for (const ip of lanIps()) {
    urls.push({ url: `https://${ip}:${port}`, protocol: 'https', scope: 'lan' });
  }
  return urls;
}

export interface DaemonCert {
  key: string;
  /** 服务器叶子证书（由 `ca` 签发；federation 指纹 / TLS 监听用）。 */
  cert: string;
  /** 本机信任锚 CA 证书（`/cert` 下载、系统信任安装、`NODE_EXTRA_CA_CERTS` 用）。 */
  ca: string;
}

/** SAN 集合（X509Certificate.subjectAltName 的 "DNS:localhost, IP Address:1.2.3.4" 形）。 */
function sanIps(cert: X509Certificate): Set<string> {
  const raw = cert.subjectAltName ?? '';
  const ips = new Set<string>();
  for (const entry of raw.split(',')) {
    const m = entry.trim().match(/^IP Address:(.+)$/);
    if (m) ips.add(m[1]);
  }
  return ips;
}

/**
 * 取本机证书（CA + 叶子两件）：CA 是长期信任锚，叶子由 CA 签发、承载 SAN。
 * 分开而不是自签单件——Claude Code 的 MCP 客户端在默认 CA store（bundled+system）
 * 下会丢掉「自签即服务器证书」的 NODE_EXTRA_CA_CERTS 条目（2026-12-17 实测：
 * 单件自签 → DEPTH_ZERO_SELF_SIGNED_CERT；CA 签叶子 → 通过），且证书续期/换 IP
 * 只重签叶子、不必重新装信任。落盘件可直接复用（未过期 + 私钥匹配 + 当前 IP 仍在
 * SAN 内）；否则重签叶子，CA 无效/缺失才重生成 CA。纯 JS（selfsigned），不依赖 openssl。
 */
export async function ensureDaemonCert(
  dir: string = daemonCertsDir(),
  opts: { ips?: string[]; hostname?: string; now?: Date } = {},
): Promise<DaemonCert> {
  const ips = opts.ips ?? ['127.0.0.1', ...lanIps()];
  const hostname = opts.hostname ?? os.hostname();
  const now = opts.now ?? new Date();
  const keyPath = path.join(dir, 'host.key');
  const certPath = path.join(dir, 'host.crt');
  const caKeyPath = path.join(dir, 'ca.key');
  const caCertPath = path.join(dir, 'ca.crt');

  // 信任锚 CA 复用判据：CA:true + clientAuth EKU（Windows 双击导入向导按用途预检，
  // 只有 serverAuth 会被判「无效的安全证书」，2026-12-02 实测）+ 私钥匹配 + 未临期。
  let caKey: string | null = null;
  let caCert: string | null = null;
  if (existsSync(caKeyPath) && existsSync(caCertPath)) {
    try {
      const k = readFileSync(caKeyPath, 'utf-8');
      const c = readFileSync(caCertPath, 'utf-8');
      const x509 = new X509Certificate(c);
      const hasClientAuth = (x509.keyUsage ?? []).includes('1.3.6.1.5.5.7.3.2');
      if (
        x509.ca &&
        hasClientAuth &&
        x509.checkPrivateKey(createPrivateKey(k)) &&
        Date.parse(x509.validTo) > now.getTime() + 7 * 86400_000
      ) {
        caKey = k;
        caCert = c;
      }
    } catch {
      // 坏 CA 文件 → 重生成
    }
  }

  if (caKey && caCert && existsSync(keyPath) && existsSync(certPath)) {
    try {
      const key = readFileSync(keyPath, 'utf-8');
      const cert = readFileSync(certPath, 'utf-8');
      const x509 = new X509Certificate(cert);
      const caX509 = new X509Certificate(caCert);
      const hasClientAuth = (x509.keyUsage ?? []).includes('1.3.6.1.5.5.7.3.2');
      const coversIps = ips.every((ip) => sanIps(x509).has(ip));
      if (
        !x509.ca &&
        hasClientAuth &&
        x509.checkIssued(caX509) &&
        x509.verify(caX509.publicKey) &&
        x509.checkPrivateKey(createPrivateKey(key)) &&
        Date.parse(x509.validTo) > now.getTime() + 7 * 86400_000 &&
        coversIps
      ) {
        return { key, cert, ca: caCert };
      }
    } catch {
      // 坏叶子/老格式自签单件 → 重签叶子
    }
  }

  let caPems: { private: string; cert: string };
  if (caKey && caCert) {
    caPems = { private: caKey, cert: caCert };
  } else {
    caPems = await generate([{ name: 'commonName', value: 'weave-daemon-ca' }], {
      keySize: 2048,
      algorithm: 'sha256',
      notAfterDate: new Date(now.getTime() + 3650 * 86400_000),
      extensions: [
        { name: 'basicConstraints', cA: true, critical: true },
        {
          name: 'keyUsage',
          digitalSignature: true,
          keyEncipherment: true,
          keyCertSign: true,
          cRLSign: true,
          critical: true,
        },
        { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
      ],
    });
  }
  const leaf = await generate([{ name: 'commonName', value: 'weave-daemon' }], {
    keySize: 2048,
    // sha256 必须显式给：selfsigned 缺省 sha1，Chromium 对 SHA-1 签名的证书
    // 直接判 ERR_CERT_INVALID（连「继续前往」都不给，其他主机打不开的真凶）。
    algorithm: 'sha256',
    notAfterDate: new Date(now.getTime() + 825 * 86400_000),
    ca: { key: caPems.private, cert: caPems.cert },
    extensions: [
      { name: 'basicConstraints', cA: false },
      {
        name: 'keyUsage',
        digitalSignature: true,
        keyEncipherment: true,
        critical: true,
      },
      { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
      {
        name: 'subjectAltName',
        altNames: [
          { type: 2, value: 'localhost' },
          { type: 2, value: hostname },
          ...ips.map((ip) => ({ type: 7 as const, ip })),
        ],
      },
    ],
  });
  mkdirSync(dir, { recursive: true });
  if (!caKey || !caCert) {
    writeFileSync(caKeyPath, caPems.private, { mode: 0o600 });
    writeFileSync(caCertPath, caPems.cert);
  }
  writeFileSync(keyPath, leaf.private, { mode: 0o600 });
  writeFileSync(certPath, leaf.cert);
  return { key: leaf.private, cert: leaf.cert, ca: caPems.cert };
}

/**
 * Node 系子进程（agent 的 MCP http 客户端）只认 `NODE_EXTRA_CA_CERTS` 指向的单个
 * PEM 文件；用户可能已用它装了公司 CA 包。不能覆盖也不能忽略本机自签件——把两者
 * 并成一份组合包（本机证书在前）再指过去；已有值不可读时退回本机证书单件。
 */
export function composeExtraCaBundle(certPath: string, existingPath?: string): string {
  const bundlePath = path.join(path.dirname(certPath), 'ca-bundle.pem');
  if (!existingPath || existingPath === bundlePath) return existingPath ?? certPath;
  let existing: string;
  try {
    existing = readFileSync(existingPath, 'utf-8');
  } catch {
    return certPath;
  }
  let own: string;
  try {
    own = readFileSync(certPath, 'utf-8');
  } catch {
    return existingPath;
  }
  if (existing.includes(own.trim())) return existingPath;
  const next = `${own.trim()}\n${existing.trim()}\n`;
  try {
    if (!existsSync(bundlePath) || readFileSync(bundlePath, 'utf-8') !== next) {
      writeFileSync(bundlePath, next, 'utf-8');
    }
    return bundlePath;
  } catch {
    return existingPath;
  }
}

/**
 * 建主 HTTPS 监听（daemon 的唯一网络面，2026-11-23 裁决 HTTP 下线）。证书取
 * 自签盘件（缺失/过期/IP 变了会重签）。返回的 server 由调用方 listen。
 */
export async function createDaemonServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  opts: { certDir?: string } = {},
): Promise<https.Server> {
  const { key, cert, ca } = await ensureDaemonCert(opts.certDir);
  return https.createServer({ key, cert: `${cert.trim()}\n${ca.trim()}\n` }, handler);
}

// ---- 本机信任安装（用户级、无提权，daemon 启动期跑一次） ----

export interface TrustCmd {
  cmd: string;
  args: string[];
}

const NSS_DB = () => `sql:${path.join(os.homedir(), '.pki', 'nssdb')}`;

/** 已在库/已信任的探测：命中就不再调用安装命令——安装命令每次都会弹系统
 *  授权框（Windows 安全警告、macOS 钥匙串提示），「只在首次提示」全靠这一步。 */
function trustProbeFor(platform: NodeJS.Platform, certPath: string, thumbprintSha1: string): TrustCmd | null {
  switch (platform) {
    case 'win32':
      // -verifystore 只查不写，无弹框；当前用户 Root store。
      return { cmd: 'certutil', args: ['-user', '-verifystore', 'Root', thumbprintSha1] };
    case 'darwin':
      // 真正问「这份证书是否被信任」（库里存在 ≠ 信任标了 root）。
      return { cmd: 'security', args: ['verify-cert', '-c', certPath, '-p', 'ssl'] };
    case 'linux':
      return { cmd: 'certutil', args: ['-d', NSS_DB(), '-L', '-n', 'weave-daemon'] };
    default:
      return null;
  }
}

/** 安装到**用户级**受信任根（免管理员/root；失败只警告不拦启动）。 */
function trustInstallFor(platform: NodeJS.Platform, certPath: string): TrustCmd | null {
  switch (platform) {
    case 'win32':
      // certutil -user：当前用户 Root store，无 UAC（首次会有一次安全警告框）。
      return { cmd: 'certutil', args: ['-user', '-addstore', 'Root', certPath] };
    case 'darwin':
      // 用户登录钥匙串 + 用户域信任标；不带 -d（-d 是系统域，要 root）。
      return {
        cmd: 'security',
        args: ['add-trusted-cert', '-r', 'trustRoot', '-p', 'ssl', '-k', path.join(os.homedir(), 'Library', 'Keychains', 'login.keychain-db'), certPath],
      };
    case 'linux':
      // NSS 共享库（Chrome/Firefox 用户库）；certutil 来自 libnss3-tools。
      return { cmd: 'certutil', args: ['-d', NSS_DB(), '-A', '-t', 'C,,', '-n', 'weave-daemon', '-i', certPath] };
    default:
      return null;
  }
}

/** 记录已安装的证书指纹（兜底探测之外的快路径）。 */
function trustMarkerPath(dir: string): string {
  return path.join(dir, 'trust-installed');
}

export type TrustRunner = (spec: TrustCmd, timeoutMs: number) => Promise<number | null>;

function runTrustCmd(spec: TrustCmd, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    void (async () => {
      const { spawn } = await import('node:child_process');
      const child = spawn(spec.cmd, spec.args, { stdio: 'ignore', windowsHide: true });
      let settled = false;
      const done = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(code);
      };
      const timer = setTimeout(() => {
        child.kill();
        done(null);
      }, timeoutMs);
      timer.unref();
      child.on('error', () => done(null)); // 命令不存在（如 linux 未装 libnss3-tools）
      child.on('close', (code) => done(code));
    })();
  });
}

/**
 * 把自签证书装进本机**用户级**受信任根（2026-11-23 用户裁决：daemon 启动时自动装，
 * 本机访问不报「证书不受信任」）。先探测（指纹标记 → 平台探测），只在确实没装过
 * 时才调用安装命令——系统授权框只在首次出现。平台差异收在本文件两处命令表里；
 * 任何失败都只警告，不影响 HTTPS 监听本身（浏览器可回落手动信任一次）。
 */
export async function installCertTrust(
  certPath: string,
  dir: string = daemonCertsDir(),
  deps: { run?: TrustRunner; platform?: NodeJS.Platform } = {},
): Promise<void> {
  const run = deps.run ?? runTrustCmd;
  const platform = deps.platform ?? process.platform;
  const install = trustInstallFor(platform, certPath);
  if (!install) return;
  let fp = '';
  let thumbprint = '';
  try {
    const x509 = new X509Certificate(readFileSync(certPath));
    fp = x509.fingerprint256;
    thumbprint = x509.fingerprint.replace(/:/g, '');
  } catch {
    return; // 证书都读不了：监听侧会重签，信任这拍等下一轮
  }

  const marker = trustMarkerPath(dir);
  try {
    if (readFileSync(marker, 'utf8').trim() === fp) return;
  } catch {
    /* 首次：往下走 */
  }

  const markDone = (): void => {
    try {
      writeFileSync(marker, fp);
    } catch {
      /* 标记写不进无所谓：下次探测兜住 */
    }
  };

  const probe = trustProbeFor(platform, certPath, thumbprint);
  if (probe && (await run(probe, 10_000)) === 0) {
    markDone();
    return;
  }

  // 安装可能等用户点一次系统授权框，给足时间；daemon 启动不等它（调用方 void）。
  const code = await run(install, 120_000);
  if (code === 0) markDone();
  else console.warn(`[weave] cert trust install failed (${install.cmd} exit ${code ?? 'timeout'}) — 浏览器可手动信任一次 ${certPath}`);
}
