const roundMoney=v=>Math.round(Number(v)*100)/100;
const positive=v=>v!==''&&v!==null&&typeof v!=='boolean'&&Number.isFinite(Number(v))&&Number(v)>0&&Number(v)<=1e12&&Math.abs(Number(v)*100-Math.round(Number(v)*100))<0.0001;
export function validDateKey(v){
  if(typeof v!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(v))return false;
  const d=new Date(v+'T00:00:00Z');return Number.isFinite(+d)&&d.toISOString().slice(0,10)===v;
}
export function normalizeReceipt(raw){
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||!positive(raw.amount))throw Error('Could not identify a valid receipt total. Enter the transaction manually.');
  if(!raw.currency||String(raw.currency).toUpperCase()!=='INR')throw Error('This receipt uses another currency. Enter the converted INR amount manually.');
  const result={amount:roundMoney(raw.amount),note:typeof raw.note==='string'?raw.note.slice(0,250):'',date:validDateKey(raw.date)?raw.date:null,type:raw.type==='income'?'income':'expense',category_suggestion:typeof raw.category_suggestion==='string'?raw.category_suggestion.slice(0,100):null};
  if(raw.entries!==undefined){
    if(!Array.isArray(raw.entries)||raw.entries.length<1||raw.entries.length>30||!raw.entries.every(e=>e&&positive(e.amount)&&typeof e.category_suggestion==='string'&&e.category_suggestion.trim()))throw Error('Receipt breakdown could not be verified. Enter amounts manually.');
    const entries=raw.entries.map(e=>({amount:roundMoney(e.amount),category_suggestion:e.category_suggestion.slice(0,100),note:typeof e.note==='string'?e.note.slice(0,150):''}));
    const total=entries.reduce((sum,e)=>sum+Math.round(e.amount*100),0);
    if(total!==Math.round(result.amount*100))throw Error('Receipt item totals do not match the grand total. Please verify the receipt manually.');
    result.entries=entries;
    if(entries.length===1)result.category_suggestion=entries[0].category_suggestion;
  }
  return result;
}
export function validatePrefill(p,categories,accounts){
  if(!p||!['income','expense'].includes(p.type)||!positive(p.amount)||!validDateKey(p.date))return null;
  if(!accounts.some(a=>a.id===p.account_id))return null;
  const cat=categories.find(c=>c.id===p.category_id&&c.type===p.type);
  return {type:p.type,amount:roundMoney(p.amount),account_id:p.account_id,date:p.date,category_id:cat?.id,note:typeof p.note==='string'?p.note.slice(0,250):''};
}
