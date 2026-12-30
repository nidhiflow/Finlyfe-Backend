// Historical allocations are recognized by explicit ledger types and stable built-in
// category/subcategory IDs, never by keywords in free-text notes.
// Insurance/education and ambiguous old investment entries remain actual expenses.
export const COST_SUBCATEGORIES = ['iv4','iv5','iv6','iv12'];
export const ASSET_SUBCATEGORIES = ['iv1','iv2','iv3','iv7','iv8','iv9','iv10','iv11'];
export const isLegacyAllocation = t => t.type === 'savings' ||
  (t.type === 'expense' && (t.category_id === 'savings' ||
    (t.category_id === 'invest' && ASSET_SUBCATEGORIES.includes(t.subcategory_id))));
export const legacyAllocationSql = (alias='t') => `(${alias}.type='savings' OR (${alias}.type='expense' AND
  (COALESCE(${alias}.category_id,'')='savings' OR (COALESCE(${alias}.category_id,'')='invest' AND
  COALESCE(${alias}.subcategory_id,'') IN (${ASSET_SUBCATEGORIES.map(s=>"'"+s+"'").join(',')})))))`;
export const expenseSql = (alias='t') => `(${alias}.type='expense' AND NOT ${legacyAllocationSql(alias)})`;
export const investmentDirectionSql = `CASE WHEN t.type='transfer' AND t.loan_event IS NULL AND a.id IS NOT NULL AND a2.id IS NOT NULL THEN
  CASE WHEN LOWER(a.type) <> 'investment' AND LOWER(a2.type)='investment' THEN 'in'
       WHEN LOWER(a.type)='investment' AND LOWER(a2.type)<>'investment' THEN 'out' END END`;
export const accountJoins = `LEFT JOIN accounts a ON a.id=t.account_id AND a.user_id=t.user_id
  LEFT JOIN accounts a2 ON a2.id=t.to_account_id AND a2.user_id=t.user_id`;
export const cashFlowSelect = `COALESCE(SUM(t.amount) FILTER (WHERE t.type='income'),0) AS income,
  COALESCE(SUM(t.amount) FILTER (WHERE ${expenseSql()}),0) AS expense,
  COALESCE(SUM(t.amount) FILTER (WHERE ${legacyAllocationSql()}),0) AS legacy_allocated,
  COALESCE(SUM(t.amount) FILTER (WHERE (${investmentDirectionSql})='in'),0) AS invested,
  COALESCE(SUM(t.amount) FILTER (WHERE (${investmentDirectionSql})='out'),0) AS withdrawn`;
export const money = n => Math.round((Number(n)||0)*100)/100;
export function cashFlowSummary(row) {
  const income=money(row.income),expense=money(row.expense),legacyAllocated=money(row.legacy_allocated);
  const invested=money(row.invested),withdrawn=money(row.withdrawn),savings=money(income-expense);
  return {income,expense,savings,invested,withdrawn,legacyAllocated,balance:money(savings-legacyAllocated-invested+withdrawn)};
}
// Only cash-like recorded accounts are available to spend; investments and debts
// remain in the full reconciliation and net account balance.
export const isLiquidAccount = type => ['savings','salary','current','cash','bank','digital','wallet','upi'].includes(String(type??'').toLowerCase());
