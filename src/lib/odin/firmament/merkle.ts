import { sha256Hex } from "./canonical.ts";

/**
 * Merkle root over ledger entry hashes, published so custody can be compared.
 * An odd node is promoted, not paired with a copy of itself, so [A,B,C] and [A,B,C,C]
 * cannot share a root. The leaf count is folded in as well.
 */
export function merkleRoot(hashes: string[]): string {
  if (hashes.length === 0) return sha256Hex("");
  let level = hashes.slice();
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) {
      const left = level[i]!;
      const right = level[i + 1];
      next.push(right === undefined ? left : sha256Hex(`${left}${right}`));
    }
    level = next;
  }
  return sha256Hex(`${hashes.length}:${level[0]!}`);
}
