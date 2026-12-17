import { emptyDraft, serialize, type Editing } from '../orchestration-canvas-nodes';

export const blankEditing = (projectId: number | null): Editing => {
  const draft = emptyDraft();
  return { id: null, draft, base: serialize(draft), projectId };
};
