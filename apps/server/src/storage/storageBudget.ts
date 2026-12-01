/** The automatic budget when the user hasn't set one: roomy on big drives, gentle on tight ones. */
export function smartBudgetGB(freeDiskGB: number, totalUsedGB: number): number {
  return Math.max(12, Math.min(80, Math.floor(freeDiskGB * 0.25 + totalUsedGB)));
}
