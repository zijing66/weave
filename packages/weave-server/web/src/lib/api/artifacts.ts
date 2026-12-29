import { apiFetch, API_BASE } from './client';

export interface SessionArtifact {
  artifactId: string;
  path: string;
  scope: 'project' | 'external';
  ext: string;
  name: string;
  status: 'active' | 'archived';
  size: number | null;
  mtime: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
  lastSourceKind: string;
  lastSourceSummary: string;
}

export interface SessionArtifactEvent {
  at: string;
  action: 'created' | 'modified' | 'archived' | 'restored';
  sourceKind: string;
  toolName: string;
  snippet: string;
  size: number | null;
}

export interface SessionArtifactsResult {
  supported: boolean;
  reason?: string;
  extensions: string[];
  items: SessionArtifact[];
  history?: SessionArtifact[];
  historyCount: number;
  refreshing: boolean;
}

export interface SessionArtifactDetail {
  artifact: SessionArtifact;
  events: SessionArtifactEvent[];
}

export const artifactsApi = {
  sessionArtifacts: (sessionId: string, opts?: { history?: boolean }): Promise<SessionArtifactsResult> =>
    apiFetch<SessionArtifactsResult>(
      `/sessions/${encodeURIComponent(sessionId)}/artifacts${opts?.history ? '?history=1' : ''}`,
    ),
  sessionArtifactDetail: (sessionId: string, artifactId: string): Promise<SessionArtifactDetail> =>
    apiFetch<SessionArtifactDetail>(
      `/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}`,
    ),
  sessionArtifactFileUrl: (
    sessionId: string,
    artifactId: string,
    version?: string | null,
    download?: boolean,
  ): string => {
    const params = new URLSearchParams();
    if (version) params.set('v', version);
    if (download) params.set('dl', '1');
    const qs = params.toString();
    return `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/file${
      qs ? `?${qs}` : ''
    }`;
  },
  openSessionArtifactFolder: (sessionId: string, artifactId: string): Promise<{ ok: true }> =>
    apiFetch(`/sessions/${encodeURIComponent(sessionId)}/artifacts/${encodeURIComponent(artifactId)}/open-folder`, {
      method: 'POST',
    }),
};
