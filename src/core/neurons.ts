// Workers AI cost of a model call, in neurons (DESIGN §15, §17). Pure.
import { CHAT_MODEL_NEURONS_PER_M } from "../config/limits";

/** Neurons for this many input and output tokens; missing counts are 0. */
export function neuronsFor(
  inputTokens: number | undefined,
  outputTokens: number | undefined
): number {
  const tokens = (n: number | undefined) =>
    n !== undefined && Number.isFinite(n) && n > 0 ? n : 0;
  return (
    (tokens(inputTokens) * CHAT_MODEL_NEURONS_PER_M.input +
      tokens(outputTokens) * CHAT_MODEL_NEURONS_PER_M.output) /
    1_000_000
  );
}
