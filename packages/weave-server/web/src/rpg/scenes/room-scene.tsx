import { useT } from '@/i18n/I18nProvider';
import { RoomScene } from '../RoomScene';

export function roomHouseIdOf(sceneKey: string | undefined): number {
  const m = /^room-(\d+)$/.exec(sceneKey ?? '');
  return m ? Number(m[1]) : 0;
}

/** 房间棋盘（G2）：houseId=0（无房或缺省深链）回落提示；有房进 RoomScene。 */
export function RoomBoard({ houseId }: { houseId: number }) {
  const t = useT();
  if (houseId <= 0) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center">
        <p className="text-sm text-[var(--w-text-dim)]">{t('rpg.roomNoHouse')}</p>
      </div>
    );
  }
  return <RoomScene houseId={houseId} />;
}
