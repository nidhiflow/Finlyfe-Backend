export function configuredPrices(){
  const valid=v=>typeof v==='string'&&/^\d+$/.test(v)&&Number.isSafeInteger(Number(v))&&Number(v)>0;
  const m=process.env.FINLY_PREMIUM_MONTHLY_PAISE,y=process.env.FINLY_PREMIUM_YEARLY_PAISE;
  return {monthly:valid(m)?Number(m):null,yearly:valid(y)?Number(y):null};
}
export function getPlanAmount(plan,billingCycle='monthly'){
  if(plan!=='Premium'||!['monthly','yearly'].includes(billingCycle))return null;
  const amount=configuredPrices()[billingCycle];return amount?{amount,billingCycle}:null;
}
