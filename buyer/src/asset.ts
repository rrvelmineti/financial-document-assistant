/**
 * The asset the buyer pays in: CCD (the default) or a Concordium protocol-level token (PLT) such as a stablecoin.
 *
 *   PRICE_ASSET   CCD (default), or a PLT token id such as EURR or USDR
 *   MAX_PRICE     the most the buyer pays for one answer, in the asset's smallest units (6 decimals for all three
 *                 below: 100000 = 0.1). MAX_PRICE_MICROCCD is the older name, still read for CCD.
 *
 * Decimals come from this table, which the buyer owns, never from the seller's offer: a seller that understated a
 * token's decimals could make a price look smaller than it is. A PLT not in the table needs PLT_DECIMALS.
 */
export const KNOWN_DECIMALS: Record<string, number> = { CCD: 6, EURR: 6, USDR: 6 };

export function decimalsOf(asset: string, env: NodeJS.ProcessEnv = process.env): number | null {
  const known = KNOWN_DECIMALS[asset.toUpperCase()];
  if (known !== undefined) return known;
  const raw = env.PLT_DECIMALS?.trim();
  return raw && /^\d{1,2}$/.test(raw) ? Number(raw) : null;
}

/** "50000", "CCD" -> "0.05 CCD"; "50000", "EURR" -> "0.05 EURR"; anything unknown as given. */
export function formatAmount(amount: string | bigint, asset: string, env: NodeJS.ProcessEnv = process.env): string {
  const s = String(amount);
  const decimals = decimalsOf(asset, env);
  if (decimals === null || !/^\d+$/.test(s)) return `${s} ${asset}`;
  if (decimals === 0) return `${BigInt(s)} ${asset}`;
  const padded = s.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals).replace(/^0+(?=\d)/, "");
  const frac = padded.slice(-decimals).replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} ${asset}`;
}

/** The asset and per-answer budget from the environment. */
export function budget(env: NodeJS.ProcessEnv = process.env): { asset: string; maxAmount: bigint } {
  const asset = env.PRICE_ASSET?.trim() || "CCD";
  if (!/^[A-Za-z0-9.%-]{1,128}$/.test(asset)) throw new Error(`PRICE_ASSET: "${asset}" is not CCD or a token id.`);
  if (decimalsOf(asset, env) === null) throw new Error(`PRICE_ASSET=${asset}: unknown token; set PLT_DECIMALS to its number of decimals.`);
  const raw = env.MAX_PRICE?.trim() || (asset === "CCD" ? env.MAX_PRICE_MICROCCD?.trim() : "") || "100000";
  if (!/^\d+$/.test(raw) || BigInt(raw) <= 0n) throw new Error(`MAX_PRICE must be a positive whole number of the smallest unit of ${asset}.`);
  return { asset, maxAmount: BigInt(raw) };
}
