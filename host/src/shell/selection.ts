import { getActivePHStore, notifyPHStore } from "@powerhousedao/reactor-browser";

/**
 * Writes the selection into reactor-browser's store without touching the URL.
 *
 * reactor-browser exported `setSelectedDriveId` and `setSelectedNodeId` for this until Powerhouse 6.4, which keeps them
 * internal: an app is meant to set the store's `navigation` and let that write the selection. This shell IS that
 * navigation (desktop-navigation.ts), so it writes the store itself, the way Connect's own router does. Same steps as
 * the removed setters: assign, and notify when the value did not change, since subscribers were always told of a
 * repeated set.
 */
function writeSelection(key: "selectedDriveId" | "selectedNodeId", value: string | undefined): void {
  const store = getActivePHStore();
  if (!store) return;
  const unchanged = store[key] === value;
  store[key] = value;
  if (unchanged) notifyPHStore(store, key);
}

export function setSelectedDriveId(driveId: string | undefined): void {
  writeSelection("selectedDriveId", driveId);
}

export function setSelectedNodeId(nodeId: string | undefined): void {
  writeSelection("selectedNodeId", nodeId);
}
