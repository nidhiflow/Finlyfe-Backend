// Treat explicit built-in allocation categories as actual deductions from the
// unallocated monthly cash flow. Never infer allocation from free-text notes.
export const COST_SUBCATEGORIES = ['iv4','iv5','iv6','iv12'];
export const ASSET_SUBCATEGORIES = ['iv1','iv2','iv3','iv7','iv8','iv9','iv10','iv11'];
const allocationType = t => ['expense','savings'].includes(t.type);
export function allocationKind(t) {
  if (!allocationType(t)) return null;
  if(t.category_id==='invest'&&!COST_SUBCATEGORIES.includes(t.subcategory_id))return 'investment';
  if(t.type==='savings'||t.category_id==='savings')return 'savings';
  return null;
}
export const isLegacyAllocation = t => allocationKind(t)!==null;
export const investmentAllocationSql = (alias='t') => `(${alias}.type IN ('expense','savings') AND
  COALESCE(${alias}.category_id,'')='invest' AND COALESCE(${alias}.subcategory_id,'') NOT IN (${COST_SUBCATEGORIES.map(s=>"'"+s+"'").join(',')}))`;
export const savingsAllocationSql = (alias='t') => `(${alias}.type IN ('expense','savings') AND
  (${alias}.type='savings' OR COALESCE(${alias}.category_id,'')='savings') AND NOT ${investmentAllocationSql(alias)})`;
export const legacyAllocationSql = (alias='t') => `(${savingsAllocationSql(alias)} OR ${investmentAllocationSql(alias)})`;
export const expenseSql = (alias='t') => `(${alias}.type='expense' AND NOT ${legacyAllocationSql(alias)})`;
export const investmentDirectionSql = `CASE WHEN t.type='transfer' AND t.loan_event IS NULL AND a.id IS NOT NULL AND a2.id IS NOT NULL THEN
  CASE WHEN LOWER(a.type) <> 'investment' AND LOWER(a2.type)='investment' THEN 'in'
       WHEN LOWER(a.type)='investment' AND LOWER(a2.type)<>'investment' THEN 'out' END END`;
export const accountJoins = `LEFT JOIN accounts a ON a.id=t.account_id AND a.user_id=t.user_id
  LEFT JOIN accounts a2 ON a2.id=t.to_account_id AND a2.user_id=t.user_id`;
export const cashFlowSelect = `COALESCE(SUM(t.amount) FILTER (WHERE t.type='income'),0) AS income,
  COALESCE(SUM(t.amount) FILTER (WHERE ${expenseSql()}),0) AS expense,
  COALESCE(SUM(t.amount) FILTER (WHERE ${savingsAllocationSql()}),0) AS savings,
  COALESCE(SUM(t.amount) FILTER (WHERE ${investmentAllocationSql()}),0) AS direct_invested,
  COALESCE(SUM(t.amount) FILTER (WHERE (${investmentDirectionSql})='in'),0) AS transferred_invested,
  COALESCE(SUM(t.amount) FILTER (WHERE (${investmentDirectionSql})='out'),0) AS withdrawn,
  COALESCE(SUM(t.amount) FILTER (WHERE t.loan_event='disbursement' AND t.loan_account_id IS NOT NULL AND t.type='transfer'),0) AS loan_proceeds,
  COALESCE(SUM(t.amount) FILTER (WHERE t.loan_event='principal' AND t.loan_account_id IS NOT NULL AND t.type='transfer'),0) AS loan_principal,
  COALESCE(SUM(t.amount) FILTER (WHERE t.loan_event='interest' AND t.loan_account_id IS NOT NULL AND t.type='expense'),0) AS loan_interest`;
export const money = n => Math.round((Number(n)||0)*100)/100;
export function cashFlowSummary(row) {
  const income=money(row.income),expense=money(row.expense),savings=money(row.savings);
  const directInvested=money(row.direct_invested),transferredInvested=money(row.transferred_invested),withdrawn=money(row.withdrawn);
  const invested=money(directInvested+transferredInvested),totalOutflow=money(expense+savings+invested);
  // The original totals are earned income/spending for score, budgets and existing clients.
  // Cash-flow totals additionally include loan distributions and principal repayments exactly once.
  const loans={proceeds:money(row.loan_proceeds),principal:money(row.loan_principal),interest:money(row.loan_interest)};
  const cashIncome=money(income+loans.proceeds),cashExpense=money(expense+loans.principal);
  const investment=money(savings+invested-withdrawn);
  const cashFlow={income:cashIncome,expense:cashExpense,investment,balance:money(cashIncome-cashExpense-investment),loans};
  return {income,expense,savings,invested,withdrawn,directInvested,transferredInvested,totalOutflow,cashFlow,
    legacyAllocated:money(savings+directInvested),balance:money(income-totalOutflow+withdrawn)};
}
// Real account balances are tracked separately from the selected period's available income.
export const isLiquidAccount = type => ['savings','salary','current','cash','bank','digital','wallet','upi'].includes(String(type??'').toLowerCase());
