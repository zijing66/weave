import { popupSync } from './sync';

const contributions = new Map<string, Set<string>>();

function sync(): void {
  const all = new Set<string>();
  for (const set of contributions.values()) for (const id of set) all.add(id);
  popupSync.setInstances([...all]);
}

export function setPresence(key: string, instances: string[]): void {
  contributions.set(key, new Set(instances));
  sync();
}

export function clearPresence(key: string): void {
  if (!contributions.delete(key)) return;
  sync();
}

export function presenceInstances(): string[] {
  const all = new Set<string>();
  for (const set of contributions.values()) for (const id of set) all.add(id);
  return [...all];
}
