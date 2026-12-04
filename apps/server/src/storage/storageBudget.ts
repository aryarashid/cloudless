/** Minimum Automatic storage limit in GB. */
export const SMART_BUDGET_MIN_GB = 12;
/**
 * Maximum Automatic storage limit in GB on large drives. High enough for a workstation
 * trio (including 35B+ smart models, vision projectors, and Apple MLX caches) without
 * silently blocking downloads on drives with hundreds of GB free.
 */
export const SMART_BUDGET_MAX_GB = 160;

/**
 * The automatic budget when the user hasn't set one: roomy on big drives, gentle on tight ones.
 * Below the cap it never falls under what is already in use, so rounding on a nearly full
 * disk cannot make installed models look over the limit.
 */
export function smartBudgetGB(freeDiskGB: number, totalUsedGB: number): number {
  const roomy = Math.max(Math.floor(freeDiskGB * 0.25 + totalUsedGB), Math.ceil(totalUsedGB));
  return Math.max(SMART_BUDGET_MIN_GB, Math.min(SMART_BUDGET_MAX_GB, roomy));
}
