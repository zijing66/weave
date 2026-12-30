export type TransferSection = 'downloads' | 'clipboard';

export interface TransferPanelState {
  open: boolean;
  section: TransferSection;
}

let state: TransferPanelState = { open: false, section: 'downloads' };
const listeners = new Set<() => void>();

function publish(): void {
  for (const fn of listeners) fn();
}

export function subscribeTransferPanel(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function transferPanelSnapshot(): TransferPanelState {
  return state;
}

export function openTransferPanel(section: TransferSection = 'downloads'): void {
  if (state.open && state.section === section) return;
  state = { open: true, section };
  publish();
}

export function closeTransferPanel(): void {
  if (!state.open) return;
  state = { open: false, section: state.section };
  publish();
}

export function setTransferSection(section: TransferSection): void {
  if (state.section === section) return;
  state = { ...state, section };
  publish();
}

export function resetTransferPanelForTests(): void {
  state = { open: false, section: 'downloads' };
  listeners.clear();
}
