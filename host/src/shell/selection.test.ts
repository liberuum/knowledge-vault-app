// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";

const rb = vi.hoisted(() => ({ store: undefined as Record<string, unknown> | undefined, notify: vi.fn() }));
vi.mock("@powerhousedao/reactor-browser", () => ({ getActivePHStore: () => rb.store, notifyPHStore: rb.notify }));
import { setSelectedDriveId, setSelectedNodeId } from "./selection.js";

type Ph = { selectedDriveId?: string; selectedNodeId?: string };
const ph = () => (window as { ph?: Ph }).ph;

describe("the selection, written without the URL", () => {
  afterEach(() => {
    rb.store = undefined;
    rb.notify.mockClear();
    delete (window as { ph?: Ph }).ph;
  });

  it("with no bound store, as this app runs, lands in window.ph and tells its hooks: a vault stayed on Opening… when it did not", () => {
    const told: string[] = [];
    const onDrive = () => told.push("drive");
    const onNode = () => told.push("node");
    window.addEventListener("ph:selectedDriveIdUpdated", onDrive);
    window.addEventListener("ph:selectedNodeIdUpdated", onNode);
    setSelectedDriveId("drive-1");
    setSelectedNodeId("node-1");
    setSelectedNodeId(undefined);
    window.removeEventListener("ph:selectedDriveIdUpdated", onDrive);
    window.removeEventListener("ph:selectedNodeIdUpdated", onNode);
    expect(ph()).toEqual({ selectedDriveId: "drive-1", selectedNodeId: undefined });
    expect(told).toEqual(["drive", "node", "node"]);
  });

  it("with a bound store, writes it and notifies only for a repeated value, which the store itself would not announce", () => {
    rb.store = {};
    setSelectedDriveId("drive-1");
    expect(rb.store).toEqual({ selectedDriveId: "drive-1" });
    expect(rb.notify).not.toHaveBeenCalled();
    setSelectedDriveId("drive-1");
    expect(rb.notify).toHaveBeenCalledWith(rb.store, "selectedDriveId");
    expect(ph()).toBeUndefined();
  });
});
