// DESIGN §8: where hostnames come from, and what "release" does, behind one
// interface. The `manual` adapter is HostBusters' own list (Milestones 1 to
// 4); the `cloudflare` adapter is the Custom Hostnames API (Milestone 5).

export interface InventoryItem {
  hostname: string;
  /** The adapter's own id: a row id (manual) or a custom hostname id (cloudflare). */
  ref: string;
}

export interface Inventory {
  /** True for the manual adapter: releases are labelled "Simulated" (§8). */
  readonly simulated: boolean;
  list(
    cursor?: string,
    limit?: number
  ): Promise<{ items: InventoryItem[]; next?: string }>;
  /**
   * Removes the hostname upstream. Safe to repeat: a hostname that is
   * already gone returns "already_gone", which counts as success.
   */
  release(
    item: InventoryItem,
    generation: number
  ): Promise<"released" | "already_gone">;
  confirmGone(item: InventoryItem): Promise<boolean>;
}
