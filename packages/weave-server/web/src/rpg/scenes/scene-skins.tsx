import { CollabScene } from '../CollabScene';
import { ClassroomScene } from '../ClassroomScene';
import { MeetingScene } from '../MeetingScene';

type SkinProps = { onOpenSession: (projectId: number, sessionId: string) => void };

export function ClassroomSkin(props: SkinProps) {
  return <ClassroomScene {...props} />;
}

export function MeetingSkin(props: SkinProps) {
  return <MeetingScene {...props} />;
}

export function OfficeSkin(props: SkinProps) {
  return <CollabScene skin="office" {...props} />;
}
