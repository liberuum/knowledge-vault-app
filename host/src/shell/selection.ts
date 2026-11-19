import { getActivePHStore, notifyPHStore } from "@powerhousedao/reactor-browser";

type SelectionKey = "selectedDriveId" | "selectedNodeId";

/**
 * Writes the selection into reactor-browser's state without touching the URL.
 *
 * reactor-browser exported `setSelectedDriveId` and `setSelectedNodeId` for this until Powerhouse 6.4, which keeps them
 * internal: an app is meant to set the store's `navigation` and let that write the selection. This shell IS that
 * navigation (desktop-navigation.ts), so it writes the state itself, the way Connect's own router does.
 *
 * Both of the removed setters' cases, because this app runs the second one:
 *  - a store bound with `bindPHStoreToWindow`: assign, and notify when the value did not change, since subscribers
 *    were always told of a repeated set;
 *  - no bound store, the state being a plain `window.ph`: assign there and send the `ph:<key>Updated` event its
 *    hooks subscribe to. Without this the selection is never written and a vault stays on "Opening…" for good.
 */
function writeSelection(key: SelectionKey, value: string | undefined): void {
  const store = getActivePHStore();
  if (store) {
    const unchanged = store[key] === value;
    store[key] = value;
    if (unchanged) notifyPHStore(store, key);
    return;
  }
  const state = ((window as { ph?: Partial<Record<SelectionKey, string>> }).ph ??= {});
  state[key] = value;
  window.dispatchEvent(new CustomEvent(`ph:${key}Updated`));
}

export function setSelectedDriveId(driveId: string | undefined): void {
  writeSelection("selectedDriveId", driveId);
}

export function setSelectedNodeId(nodeId: string | undefined): void {
  writeSelection("selectedNodeId", nodeId);
}
