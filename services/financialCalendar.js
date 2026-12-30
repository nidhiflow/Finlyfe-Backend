// Finly's INR ledger uses a fixed India reporting calendar across devices.
// Date-only inputs describe calendar days; explicit timestamps retain their instant.
export const FINANCIAL_TIME_ZONE = 'Asia/Kolkata';
export const validMonth = value => typeof value === 'string' && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value);
export const validDay = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value+'T00:00:00Z')) && new Date(value+'T00:00:00Z').toISOString().slice(0,10)===value;
export function currentFinancialMonth(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA',{timeZone:FINANCIAL_TIME_ZONE,year:'numeric',month:'2-digit'}).formatToParts(now);
  return parts.find(x=>x.type==='year').value+'-'+parts.find(x=>x.type==='month').value;
}
export function shiftMonth(month, delta) {
  if(!validMonth(month)||!Number.isInteger(delta))throw new RangeError('Invalid month');
  const [y,m]=month.split('-').map(Number);
  return new Date(Date.UTC(y,m-1+delta,1)).toISOString().slice(0,7);
}
export function monthBounds(month) {
  if(!validMonth(month))throw new RangeError('Invalid month');
  return {
    start:new Date(month+'-01T00:00:00+05:30').toISOString(),
    end:new Date(shiftMonth(month,1)+'-01T00:00:00+05:30').toISOString(),
  };
}
function timestamp(value) {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T/.test(value)||!validDay(value.slice(0,10))||!/(Z|[+-]\d{2}:?\d{2})$/i.test(value)||!Number.isFinite(Date.parse(value)))throw new RangeError('Invalid date range');
  return new Date(value).toISOString();
}
export function dateRange({month,startDate,endDate}={}) {
  if(month!==undefined && !validMonth(month))throw new RangeError('Invalid month');
  if(startDate!==undefined||endDate!==undefined) {
    const start=startDate===undefined?null:validDay(startDate)?new Date(startDate+'T00:00:00+05:30').toISOString():timestamp(startDate);
    const dateOnly=validDay(endDate);
    const end=endDate===undefined?null:dateOnly?new Date(Date.parse(endDate+'T00:00:00+05:30')+86400000).toISOString():timestamp(endDate);
    if(start&&end&&(start>end||(dateOnly&&start===end)))throw new RangeError('Invalid date range');
    return {start,end,endInclusive:!dateOnly};
  }
  return month?{...monthBounds(month),endInclusive:false}:{start:null,end:null,endInclusive:false};
}
// All callers supply a static SQL column name (never user input).
export function appendDateRange(sql,params,filter,column='t.date') {
  const {start,end,endInclusive}=dateRange(filter);
  if(start){params.push(start);sql+=' AND '+column+'::timestamptz >= $'+params.length+'::timestamptz';}
  if(end){params.push(end);sql+=' AND '+column+'::timestamptz '+(endInclusive?'<=':'<')+' $'+params.length+'::timestamptz';}
  return sql;
}
