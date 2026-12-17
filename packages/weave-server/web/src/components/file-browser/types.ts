import type { ProjectFileEntry } from '@/lib/api';

export interface FilePreview {
  path: string;
  text: string | null;
  truncated: boolean;
}

export interface DirPreview {
  dir: string;
  entries: ProjectFileEntry[];
  total: number;
}
