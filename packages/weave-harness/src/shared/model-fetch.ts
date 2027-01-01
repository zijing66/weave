import type { ConfigModelOption, ModelFetchApiFormat } from '../driver.js';

const FETCH_TIMEOUT_MS = 15_000;
const ERROR_BODY_MAX_CHARS = 512;
const NON_CHAT_ENDPOINT_TYPES = [
  'image-generation',
  'openai-video',
  'embeddings',
  'jina-rerank',
] as const;
const KNOWN_COMPAT_SUFFIXES = [
  '/api/claudecode',
  '/api/anthropic',
  '/apps/anthropic',
  '/api/coding',
  '/claudecode',
  '/anthropic',
  '/step_plan',
  '/coding',
  '/claude',
] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function endsWithVersionSegment(url: string): boolean {
  const last = url.slice(url.lastIndexOf('/') + 1);
  return /^v\d+$/.test(last);
}

function stripCompatSuffix(baseUrl: string): string | null {
  for (const suffix of KNOWN_COMPAT_SUFFIXES) {
    if (baseUrl.endsWith(suffix)) return baseUrl.slice(0, -suffix.length);
  }
  return null;
}

export function buildModelsUrlCandidates({
  baseUrl,
  modelsUrl,
  apiFormat,
}: {
  baseUrl: string;
  modelsUrl?: string | null;
  apiFormat?: ModelFetchApiFormat;
}): string[] {
  const override = modelsUrl?.trim();
  if (override) return [override];
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Base URL is empty');

  if (apiFormat === 'google-generative-ai') {
    const base = trimmed.replace(/\/v1beta$/, '').replace(/\/v1$/, '');
    return [`${base}/v1beta/models?pageSize=1000`];
  }

  const candidates: string[] = [];
  if (endsWithVersionSegment(trimmed)) {
    candidates.push(`${trimmed}/models`);
    if (!trimmed.endsWith('/v1')) candidates.push(`${trimmed}/v1/models`);
  } else {
    candidates.push(`${trimmed}/v1/models`);
  }
  const stripped = stripCompatSuffix(trimmed);
  if (stripped) {
    const root = stripped.replace(/\/+$/, '');
    if (root && root.includes('://')) {
      candidates.push(`${root}/v1/models`);
      candidates.push(`${root}/models`);
      if (trimmed.endsWith('/apps/anthropic')) {
        candidates.push(`${root}/compatible-mode/v1/models`);
      }
    }
  }
  return [...new Set(candidates)];
}

function limitUrl(url: string, limit: number): string {
  const [path, query] = url.split('?', 2);
  if (!path || !/\/models$/.test(path)) return url;
  return `${path}?${query ? `${query}&` : ''}limit=${limit}`;
}

function fetchHeaders({
  apiKey,
  apiFormat,
  authScheme,
  requestHeaders,
}: {
  apiKey: string;
  apiFormat?: ModelFetchApiFormat;
  authScheme?: 'api-key' | 'bearer';
  requestHeaders?: Record<string, string>;
}): Record<string, string> {
  const headers: Record<string, string> = { 'user-agent': 'weave' };
  if (apiKey) {
    const scheme: 'api-key' | 'bearer' =
      authScheme ?? (apiFormat === 'anthropic-messages' || apiFormat === 'google-generative-ai' ? 'api-key' : 'bearer');
    if (scheme === 'bearer') headers['authorization'] = `Bearer ${apiKey}`;
    else if (apiFormat === 'google-generative-ai') headers['x-goog-api-key'] = apiKey;
    else headers['x-api-key'] = apiKey;
  }
  if (apiFormat === 'anthropic-messages') headers['anthropic-version'] = '2023-06-01';
  for (const [k, v] of Object.entries(requestHeaders ?? {})) headers[k] = v;
  return headers;
}

function nonChatModel(entry: Record<string, unknown>): boolean {
  const types = entry['supported_endpoint_types'];
  if (!Array.isArray(types)) return false;
  const first = types[0];
  return typeof first === 'string' && (NON_CHAT_ENDPOINT_TYPES as readonly string[]).includes(first);
}

function modelNameOf(entry: Record<string, unknown>): string | undefined {
  for (const key of ['display_name', 'displayName', 'name']) {
    const v = entry[key];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return undefined;
}

function createdOf(entry: Record<string, unknown>): string | undefined {
  for (const key of ['created_at', 'createdAt']) {
    const v = entry[key];
    if (typeof v === 'string' && v) return v;
  }
  return undefined;
}

export function parseFetchedModels(body: unknown, includeNonChatModels = false): ConfigModelOption[] {
  if (!isPlainObject(body)) return [];
  const out: ConfigModelOption[] = [];
  if (Array.isArray(body['data'])) {
    for (const item of body['data']) {
      if (!isPlainObject(item) || typeof item['id'] !== 'string' || !item['id']) continue;
      if (!includeNonChatModels && nonChatModel(item)) continue;
      const name = modelNameOf(item);
      const createdAt = createdOf(item);
      out.push({
        id: item['id'],
        ...(name && name !== item['id'] ? { name } : {}),
        ...(createdAt ? { createdAt } : {}),
      });
    }
  } else if (Array.isArray(body['models'])) {
    for (const item of body['models']) {
      if (!isPlainObject(item)) continue;
      const rawId =
        typeof item['slug'] === 'string' && item['slug']
          ? item['slug']
          : typeof item['id'] === 'string' && item['id']
            ? item['id']
            : typeof item['name'] === 'string' && item['name'].startsWith('models/')
              ? item['name'].slice('models/'.length)
              : '';
      if (!rawId) continue;
      const name = modelNameOf(item);
      out.push({ id: rawId, ...(name && name !== rawId ? { name } : {}) });
    }
  }
  out.sort((a, b) => a.id.localeCompare(b.id));
  return out;
}

function redactBody(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join('***');
  }
  return out.length > ERROR_BODY_MAX_CHARS ? `${out.slice(0, ERROR_BODY_MAX_CHARS)}…` : out;
}

export async function fetchGatewayModels(input: {
  baseUrl: string;
  apiKey?: string | null;
  apiFormat?: ModelFetchApiFormat;
  authScheme?: 'api-key' | 'bearer';
  modelsUrl?: string | null;
  limit?: number;
  timeoutMs?: number;
  requestHeaders?: Record<string, string>;
  includeNonChatModels?: boolean;
}): Promise<ConfigModelOption[]> {
  const rawCandidates = buildModelsUrlCandidates({
    baseUrl: input.baseUrl,
    modelsUrl: input.modelsUrl,
    apiFormat: input.apiFormat,
  });
  const candidates =
    input.limit != null && !input.modelsUrl?.trim()
      ? rawCandidates.map((u) => limitUrl(u, input.limit!))
      : rawCandidates;
  const apiKey = input.apiKey?.trim() ?? '';
  const headers = fetchHeaders({
    apiKey,
    apiFormat: input.apiFormat,
    authScheme: input.authScheme,
    requestHeaders: input.requestHeaders,
  });
  const secrets = [apiKey, ...Object.values(input.requestHeaders ?? {})];
  let lastErr = 'no candidates';
  for (const url of candidates) {
    let res: Response;
    try {
      res = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(input.timeoutMs ?? FETCH_TIMEOUT_MS),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(/abort|timeout/i.test(msg) ? 'Request timed out' : `Request failed: ${msg}`);
    }
    if (res.ok) {
      let body: unknown;
      try {
        body = await res.json();
      } catch {
        throw new Error('Failed to parse response');
      }
      return parseFetchedModels(body, input.includeNonChatModels);
    }
    const text = redactBody(await res.text().catch(() => ''), secrets);
    lastErr = `HTTP ${res.status}${text ? `: ${text}` : ''}`;
    if (res.status === 404 || res.status === 405) continue;
    throw new Error(lastErr);
  }
  throw new Error(`All candidates failed: ${lastErr}`);
}
