/** The caller stopped waiting. The operation may still own live resources. */
export const BUDGET_EXPIRED = Symbol('mcp-scope.budget-expired')

/**
 * Bound the wait without cancelling the operation. Both handlers stay attached
 * after expiry, so a late rejection is handled. Callers own any late cleanup.
 */
export function withBudget<T>(work: Promise<T>, budgetMs?: number): Promise<T | typeof BUDGET_EXPIRED> {
  if (budgetMs === undefined || !Number.isFinite(budgetMs) || budgetMs <= 0) return work
  return new Promise<T | typeof BUDGET_EXPIRED>((resolve, reject) => {
    const timer = setTimeout(() => resolve(BUDGET_EXPIRED), budgetMs)
    timer.unref?.()
    work.then(
      value => {
        clearTimeout(timer)
        resolve(value)
      },
      error => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
