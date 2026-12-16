import { useSyncExternalStore } from 'react';
import type { PopupKind, PopupWindowRecord } from './types';

export interface PopupChoiceRequest {
  id: string;
  kind: PopupKind;
  candidates: PopupWindowRecord[];
  resolve: (choice: PopupWindowRecord | 'new' | null) => void;
}

let current: PopupChoiceRequest | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function requestPopupChoice(kind: PopupKind, candidates: PopupWindowRecord[]): Promise<PopupWindowRecord | 'new' | null> {
  return new Promise((resolve) => {
    if (current) current.resolve(null);
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    current = {
      id,
      kind,
      candidates,
      resolve: (choice) => {
        if (current?.id === id) current = null;
        emit();
        resolve(choice);
      },
    };
    emit();
  });
}

export function resolvePopupChoice(choice: PopupWindowRecord | 'new' | null): void {
  current?.resolve(choice);
}

export function usePopupChoice(): PopupChoiceRequest | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
  );
}
