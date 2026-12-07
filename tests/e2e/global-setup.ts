// Starts each run with an empty test-results/e2e/, so every screenshot and
// transcript there comes from this run.
import { rmSync } from "node:fs";
import { OUT } from "./paths";

export default function globalSetup(): void {
  rmSync(OUT, { recursive: true, force: true });
}
