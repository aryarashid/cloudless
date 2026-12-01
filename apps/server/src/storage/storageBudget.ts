/**
 * The automatic budget when the user hasn't set one: roomy on big drives, gentle on tight ones.
 * Below the 80 GB cap it never falls under what is already in use, so rounding on a nearly full
 * disk cannot make installed models look over the limit.
 */
export function smartBudgetGB(freeDiskGB: number, totalUsedGB: number): number {
  const roomy = Math.max(Math.floor(freeDiskGB * 0.25 + totalUsedGB), Math.ceil(totalUsedGB));
  return Math.max(12, Math.min(80, roomy));
}
