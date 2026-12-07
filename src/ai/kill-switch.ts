// DESIGN §17: AI_KILL_SWITCH turns off every model call while sweeps and
// REST keep working. Only "true" (any case, trimmed) turns it on, so an
// unset var leaves chat working.
export function killSwitchOn(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === "true";
}
