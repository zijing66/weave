/** 版本字符串（semver）是否 ≥ min。 */
export function isVersionAtLeast(version: string, min: readonly number[]): boolean {
  const parts = version.split('.').map((n) => Number.parseInt(n, 10));
  for (let i = 0; i < min.length; i++) {
    const v = Number.isFinite(parts[i]) ? parts[i]! : 0;
    if (v > min[i]) return true;
    if (v < min[i]) return false;
  }
  return true;
}

/** 宿主版本闸（5.6）：mod 包 enable 前校验；不可得时降级为 warning。 */
export interface ModHostGate {
  ok: boolean;
  message?: string;
  warning?: string;
}

export function evaluateModHostGate(
  version: string | null,
  minVersion: readonly number[],
  hostLabel: string,
): ModHostGate {
  if (process.env.WEAVE_SKIP_MOD_VERSION_CHECK === '1') return { ok: true };
  const minText = minVersion.join('.');
  if (!version) {
    return {
      ok: true,
      warning: `无法检测宿主 ${hostLabel} 版本，mod 工具包需要 ≥ ${minText} 才能被加载`,
    };
  }
  if (!isVersionAtLeast(version, minVersion)) {
    return {
      ok: false,
      message: `宿主 ${hostLabel} ${version} 低于 ${minText}，mod 工具包不落盘（请先升级 ${hostLabel}）`,
    };
  }
  return { ok: true };
}
