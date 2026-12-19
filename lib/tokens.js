// Text token estimates from DSH's tokenMeter, so Strata counts like its
// thresholds do. DSH 0.2 and 0.3 meters have `measure` and `estimateMessage`
// but no `estimateText` (dsh-token-meter src/index.ts); a text is priced as a
// one-block user message. `estimateText` is still used when a meter has it.

/**
 * @param {any} meter - DSH's tokenMeter (or undefined).
 * @param {unknown} text
 * @returns {number | undefined} the meter's estimate; undefined when it has none, so callers keep their own fallback.
 */
export function meterTextTokens(meter, text) {
  const value = String(text ?? "");
  try {
    const counted = meter?.estimateText?.(value);
    if (Number.isFinite(counted)) return counted;
  } catch {}
  try {
    const counted = meter?.estimateMessage?.({ role: "user", content: [{ type: "text", text: value }] });
    if (Number.isFinite(counted)) return counted;
  } catch {}
  return undefined;
}
