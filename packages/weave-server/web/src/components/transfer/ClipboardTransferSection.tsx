import { useCallback, useRef, useState, useSyncExternalStore } from 'react';
import { Copy, Download, History, Send, Square } from 'lucide-react';
import { api, type ClipboardTransferStatus, type ReceivedFileInfo } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { errorText } from '@/lib/action-feedback';
import { copyText } from '@/lib/clipboard';
import { bufferToB64 } from '@/lib/push';
import { sizeText } from '@/components/file-browser/entry-display';
import { useToast } from '@/components/Toast';
import {
  clipboardTransferSnapshot,
  refreshClipboardTransfer,
  subscribeClipboardTransfer,
} from '@/lib/clipboard-transfer-store';

/** 发送接收页签：左右分栏，传输路径在工具栏下拉切换。 */
export function ClipboardTransferSection() {
  const t = useT();
  const status = useSyncExternalStore(
    subscribeClipboardTransfer,
    clipboardTransferSnapshot,
    clipboardTransferSnapshot,
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const mediums = status?.mediums ?? [];
  const files = status?.files ?? [];
  const history = status?.history ?? [];
  const selected =
    mediums.find((m) => m.id === selectedId) ??
    mediums.find(
      (m) =>
        m.listening ||
        m.sending ||
        files.some((f) => f.mediumId === m.id && f.status === 'receiving'),
    ) ??
    mediums[0];

  if (!status) {
    return <p className="p-4 text-center text-xs text-neutral-500">{t('clipTransfer.loading')}</p>;
  }
  if (!selected) {
    return <p className="p-4 text-center text-xs text-neutral-500">{t('clipTransfer.noMediums')}</p>;
  }
  const selectedFiles = files.filter((f) => f.mediumId === selected.id);
  const selectedHistory = history.filter((h) => h.mediumId === selected.id);
  const sp = selected.sendProgress;
  const pct = sp && sp.totalChunks > 0 ? Math.round((sp.sentChunks / sp.totalChunks) * 100) : 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-edge/[0.06] px-3 py-2">
        <label className="flex min-w-0 items-center gap-1.5 text-10 text-neutral-500">
          <span className="shrink-0">{t('clipTransfer.medium')}</span>
          <select
            value={selected.id}
            onChange={(e) => setSelectedId(e.target.value)}
            className="min-w-0 rounded border border-edge/[0.08] bg-neutral-950 px-1.5 py-0.5 text-11 text-neutral-200 outline-none focus:border-neutral-600"
          >
            {mediums.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        {selected.listening && (
          <span className="flex shrink-0 items-center gap-1 text-10 text-neutral-500">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
            {t('clipTransfer.listening')}
          </span>
        )}
        {sp?.status === 'sending' && (
          <span className="shrink-0 text-10 text-neutral-500">
            {t('clipTransfer.sendingBusy')} {sp.sentChunks}/{sp.totalChunks}
          </span>
        )}
      </div>
      <div className="grid min-h-0 flex-1 grid-cols-2 gap-2 p-2.5 max-sm:grid-cols-1 max-sm:overflow-y-auto">
        <SendBox
          key={selected.id}
          mediumId={selected.id}
          sending={selected.sending}
          sp={sp}
          pct={pct}
          history={selectedHistory}
          onRefresh={refreshClipboardTransfer}
        />
        <ReceiveBox
          medium={selected}
          files={selectedFiles}
          onRefresh={refreshClipboardTransfer}
        />
      </div>
    </div>
  );
}

function ReceiveBox({
  medium,
  files,
  onRefresh,
}: {
  medium: ClipboardTransferStatus['mediums'][number];
  files: ReceivedFileInfo[];
  onRefresh: () => void;
}) {
  const t = useT();
  const { show } = useToast();

  const copyMissing = useCallback(
    (f: ReceivedFileInfo) => {
      void copyText(f.missingSeqs.join(', ')).then((ok) =>
        show(ok ? 'success' : 'error', t(ok ? 'clipTransfer.missingCopied' : 'common.copyFailed')),
      );
    },
    [show, t],
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-2 rounded-lg border border-edge/[0.06] bg-neutral-950/50 p-2.5">
      <div className="flex shrink-0 items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-11 font-medium text-neutral-300">
          <Download className="h-3 w-3 text-sky-400" />
          {t('clipTransfer.tab_receive')}
        </p>
        <button
          type="button"
          onClick={() => {
            const call = medium.listening
              ? api.clipboardTransferStop(medium.id)
              : api.clipboardTransferListen(medium.id);
            void call.then(onRefresh).catch((e) => show('error', errorText(e)));
          }}
          className={`rounded px-2 py-0.5 text-10 font-medium transition-colors ${
            medium.listening
              ? 'bg-red-900/40 text-red-300 hover:bg-red-900/60'
              : 'bg-emerald-700/80 text-white hover:bg-emerald-600'
          }`}
        >
          {medium.listening ? t('clipTransfer.stopListen') : t('clipTransfer.startListen')}
        </button>
      </div>
      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto">
        {files.length ? (
          files.map((f) => {
            const fpct = f.totalChunks > 0 ? Math.round((f.receivedChunks / f.totalChunks) * 100) : 0;
            return (
              <div key={`${f.transferId}:${f.fileIndex}`} className="rounded-lg border border-edge/[0.06] bg-neutral-950 p-2">
                <div className="flex items-baseline justify-between gap-2 text-11">
                  <span className="min-w-0 truncate text-neutral-200">{f.filename}</span>
                  <span
                    className={`shrink-0 rounded px-1 py-px text-10 ${
                      f.status === 'complete'
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : f.status === 'failed'
                          ? 'bg-red-500/15 text-red-300'
                          : 'bg-neutral-800 text-neutral-400'
                    }`}
                  >
                    {t(`clipTransfer.status_${f.status}`)}
                  </span>
                </div>
                <div className="mt-1 flex items-center gap-2 text-10 text-neutral-600">
                  <span>
                    {f.receivedChunks}/{f.totalChunks} · {fpct}%
                  </span>
                  <span>{sizeText(f.fileSize)}</span>
                </div>
                {f.status === 'receiving' && (
                  <div className="mt-1 h-1 overflow-hidden rounded bg-neutral-800">
                    <div className="h-full bg-sky-500 transition-all" style={{ width: `${Math.max(fpct, 3)}%` }} />
                  </div>
                )}
                {f.missingSeqs.length > 0 && f.status !== 'complete' && (
                  <div className="mt-1 flex flex-wrap items-center gap-1">
                    <button
                      type="button"
                      onClick={() => copyMissing(f)}
                      className="flex items-center gap-1 rounded bg-amber-500/10 px-1.5 py-px text-10 text-amber-300 hover:bg-amber-500/20"
                    >
                      <Copy className="h-2.5 w-2.5" />
                      {t('clipTransfer.missingChunks', { n: f.missingSeqs.length })}
                    </button>
                    <span className="max-w-full truncate text-10 text-neutral-600">
                      {t('clipTransfer.missingSeqs', { seqs: f.missingSeqs.slice(0, 8).join(', ') })}
                      {f.missingSeqs.length > 8 ? '…' : ''}
                    </span>
                  </div>
                )}
                {f.error && <p className="mt-1 text-10 text-red-400/80">{f.error}</p>}
                {f.status === 'complete' && (
                  <p className="mt-1 flex items-center gap-1 text-10 text-emerald-400/80">
                    <Download className="h-2.5 w-2.5" />
                    {t('clipTransfer.downloaded')}
                  </p>
                )}
              </div>
            );
          })
        ) : (
          <p className="py-3 text-center text-10 text-neutral-600">
            {medium.listening ? t('clipTransfer.receiveEmpty') : t('clipTransfer.receiveIdle')}
          </p>
        )}
      </div>
    </div>
  );
}

function SendBox({
  mediumId,
  sending,
  sp,
  pct,
  history,
  onRefresh,
}: {
  mediumId: string;
  sending: boolean;
  sp: ClipboardTransferStatus['mediums'][number]['sendProgress'];
  pct: number;
  history: ClipboardTransferStatus['history'];
  onRefresh: () => void;
}) {
  const t = useT();
  const { show } = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [resendFrom, setResendFrom] = useState<Record<string, number>>({});
  // 可靠性档位：udp（默认，广播尽力而为）/ tcp（滑窗 + 逐窗确认，流量控制）
  const [reliability, setReliability] = useState<'udp' | 'tcp'>('udp');

  const sendFile = useCallback(
    async (file: File): Promise<void> => {
      try {
        const dataBase64 = bufferToB64(await file.arrayBuffer());
        if (dataBase64 === null) return;
        await api.clipboardTransferSend({
          mediumId,
          filename: file.name,
          mimeType: file.type || 'application/octet-stream',
          dataBase64,
          reliability,
        });
        show('success', t('clipTransfer.sendStarted', { name: file.name }));
        onRefresh();
      } catch (e) {
        show('error', t('clipTransfer.sendFailed', { error: errorText(e) }));
      }
    },
    [mediumId, show, t, onRefresh, reliability],
  );

  const resend = useCallback(
    (transferId: string, from: number) => {
      void api
        .clipboardTransferResend(mediumId, transferId, from)
        .then(() => show('success', t('clipTransfer.resendStarted', { n: from })))
        .catch((e) => show('error', errorText(e)));
    },
    [mediumId, show, t],
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-2 rounded-lg border border-edge/[0.06] bg-neutral-950/50 p-2.5">
      <p className="flex shrink-0 items-center gap-1.5 text-11 font-medium text-neutral-300">
        <Send className="h-3 w-3 text-emerald-400" />
        {t('clipTransfer.tab_send')}
      </p>
      <input
        ref={fileRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          for (const file of e.target.files ?? []) void sendFile(file);
          e.target.value = '';
        }}
      />
      <button
        type="button"
        disabled={sending}
        onClick={() => fileRef.current?.click()}
        className="flex shrink-0 items-center justify-center gap-2 rounded-lg border border-dashed border-neutral-700 py-3 text-xs text-neutral-400 transition-colors hover:border-emerald-600/60 hover:text-emerald-300 disabled:opacity-40"
      >
        <Send className="h-4 w-4" />
        {sending ? t('clipTransfer.sendingBusy') : t('clipTransfer.pickFiles')}
      </button>
      <div className="flex shrink-0 flex-wrap items-center gap-1 text-10">
        <span className="text-neutral-600">{t('clipTransfer.reliability')}</span>
        {(['udp', 'tcp'] as const).map((r) => (
          <button
            key={r}
            type="button"
            disabled={sending}
            onClick={() => setReliability(r)}
            className={`rounded px-1.5 py-px font-medium transition-colors disabled:opacity-40 ${
              reliability === r ? 'bg-emerald-700/80 text-white' : 'bg-neutral-800 text-neutral-400 hover:bg-neutral-700'
            }`}
          >
            {r.toUpperCase()}
          </button>
        ))}
        <span className="min-w-0 truncate text-neutral-600">
          {reliability === 'udp' ? t('clipTransfer.reliabilityUdp') : t('clipTransfer.reliabilityTcp')}
        </span>
      </div>
      {sp && (
        <div className="shrink-0 rounded-lg border border-edge/[0.06] bg-neutral-950 p-2">
          <div className="flex items-baseline justify-between gap-2 text-11">
            <span className="min-w-0 truncate text-neutral-300">{sp.filename}</span>
            <span className="shrink-0 text-neutral-500">
              {sp.sentChunks}/{sp.totalChunks} · {pct}%
              {sp.reliability === 'tcp' && sp.ackedThrough !== undefined && ` · ✓${sp.ackedThrough}`}
            </span>
          </div>
          <div className="mt-1.5 h-1 overflow-hidden rounded bg-neutral-800">
            <div
              className={`h-full transition-all ${sp.status === 'failed' ? 'bg-red-500' : 'bg-emerald-500'}`}
              style={{ width: `${Math.max(pct, 3)}%` }}
            />
          </div>
          <div className="mt-1.5 flex items-center justify-between text-10">
            <span className="text-neutral-500">{sp.bytesPerSecond ? `${sizeText(sp.bytesPerSecond)}/s` : ''}</span>
            {sp.status === 'sending' ? (
              <button
                type="button"
                onClick={() => void api.clipboardTransferCancel(mediumId).then(onRefresh)}
                className="flex items-center gap-1 text-neutral-500 hover:text-red-300"
              >
                <Square className="h-2.5 w-2.5" />
                {t('clipTransfer.cancel')}
              </button>
            ) : (
              <span
                className={
                  sp.status === 'failed' ? 'text-red-400/80' : sp.acknowledged ? 'text-emerald-400' : 'text-neutral-400'
                }
              >
                {t(`clipTransfer.send_${sp.status}`)}
                {sp.status === 'done' &&
                  (sp.acknowledged ? ` · ${t('clipTransfer.acked')}` : ` · ${t('clipTransfer.unacked')}`)}
              </span>
            )}
          </div>
        </div>
      )}
      {history.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col gap-1">
          <p className="flex shrink-0 items-center gap-1 text-10 text-neutral-600">
            <History className="h-2.5 w-2.5" />
            {t('clipTransfer.history')}
          </p>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto">
            {history.map((h) => {
              const from = resendFrom[h.transferId] ?? 0;
              return (
                <div key={h.transferId} className="flex items-center gap-1.5 rounded bg-neutral-900/70 px-2 py-1 text-10">
                  <span className="min-w-0 flex-1 truncate text-neutral-400">{h.filename}</span>
                  <span
                    className={`shrink-0 ${
                      h.status === 'done' ? 'text-emerald-400/70' : h.status === 'failed' ? 'text-red-400/70' : 'text-neutral-500'
                    }`}
                  >
                    {t(`clipTransfer.send_${h.status}`)}
                  </span>
                  <Tooltip label={t('clipTransfer.resendFrom')} side="top">
                    <input
                      type="number"
                      min={0}
                      max={Math.max(0, h.totalChunks - 1)}
                      value={from}
                      onChange={(e) =>
                        setResendFrom((m) => ({ ...m, [h.transferId]: Math.max(0, Number(e.target.value) || 0) }))
                      }
                      className="w-12 rounded border border-edge/[0.08] bg-neutral-950 px-1 py-px text-10 text-neutral-300"
                    />
                  </Tooltip>
                  <button
                    type="button"
                    disabled={sending}
                    onClick={() => resend(h.transferId, from)}
                    className="shrink-0 rounded bg-neutral-800 px-1.5 py-px text-neutral-300 hover:bg-neutral-700 disabled:opacity-40"
                  >
                    {t('clipTransfer.resend')}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
