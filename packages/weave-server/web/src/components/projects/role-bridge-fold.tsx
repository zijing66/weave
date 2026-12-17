import { useT } from '@/i18n/I18nProvider';
import type { RoleBridgeRow } from './role-bridge';

/** G6 关联角色折叠区：house 成员一行一位（出征·目标 / 待命——派生不出
 *  的态不摆，goal 域收获后补三岔口上报）。 */
export function RoleBridgeFold({
  rows,
  attentionOf,
}: {
  rows: RoleBridgeRow[];
  attentionOf: (roleId: number) => boolean;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-0.5 px-2 pb-1 pl-9">
      {rows.length === 0 ? (
        <p className="text-10 text-neutral-500">{t('project.bridgeNoRoles')}</p>
      ) : (
        rows.map(({ roleId, name, expedition }) => {
          const attention = attentionOf(roleId);
          return (
            <div key={roleId} className="flex items-center gap-2 text-11 py-0.5">
              <span
                className={
                  'h-1.5 w-1.5 shrink-0 rounded-full ' +
                  (attention ? 'animate-pulse bg-amber-400' : expedition ? 'animate-pulse bg-orange-400' : 'bg-neutral-600')
                }
              />
              <span className="min-w-0 flex-1 truncate text-neutral-300">{name}</span>
              {attention ? (
                <span className="shrink-0 text-10 text-amber-300">{t('project.bridgeAttention')}</span>
              ) : expedition ? (
                <span className="shrink-0 text-10 text-orange-300">
                  {t('project.bridgeExpedition', { target: expedition.target })}
                </span>
              ) : (
                <span className="shrink-0 text-10 text-neutral-500">{t('project.bridgeStandby')}</span>
              )}
            </div>
          );
        })
      )}
    </div>
  );
}
