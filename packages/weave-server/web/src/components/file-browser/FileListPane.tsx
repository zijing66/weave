import type { ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

/** 中栏列表容器：加载中盖半透明蒙版（旧内容透出、整栏不可点）。 */
export function FileListPane({ loading, children }: { loading: boolean; children: ReactNode }) {
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      {children}
      {loading && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-neutral-950/50">
          <Loader2 className="h-4 w-4 animate-spin text-neutral-400" />
        </div>
      )}
    </div>
  );
}
