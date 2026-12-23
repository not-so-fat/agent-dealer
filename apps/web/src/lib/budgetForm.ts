import type { PhaseBudget } from "@agent-dealer/shared";
import { parsePhaseBudget } from "@agent-dealer/shared";

export type BudgetFormValue = {
  maxBudgetUsd: string;
};

export function budgetFormEmpty(): BudgetFormValue {
  return { maxBudgetUsd: "" };
}

export function phaseBudgetFromForm(form: BudgetFormValue): PhaseBudget | null {
  const maxBudgetUsd = form.maxBudgetUsd.trim() ? Number(form.maxBudgetUsd) : null;
  if (maxBudgetUsd == null || !Number.isFinite(maxBudgetUsd) || maxBudgetUsd <= 0) {
    return null;
  }
  return { maxBudgetUsd };
}

export function agentPhaseBudgetFromJson(json: string | null | undefined): BudgetFormValue {
  const budget = parsePhaseBudget(json);
  return {
    maxBudgetUsd: budget?.maxBudgetUsd != null ? String(budget.maxBudgetUsd) : "",
  };
}
