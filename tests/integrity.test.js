import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {normalizeReceipt,validatePrefill} from '../services/aiValidation.js';
import {sealDriveToken,openDriveToken,driveMultipart} from '../services/driveSecurity.js';
import {validSignature,extendPlanExpiry} from '../services/paymentIntegrity.js';
import {getPlanAmount} from '../services/planPricing.js';
test('receipt totals, currency and entries require reconciliation',()=>{
 const data={currency:'INR',amount:550,date:'2026-12-30',entries:[{amount:200,category_suggestion:'Fruit'},{amount:150,category_suggestion:'Grocery'},{amount:200,category_suggestion:'Vegetables'}]};
 assert.equal(normalizeReceipt(data).entries.length,3);
 for(const invalid of [{...data,amount:549},{...data,currency:'USD'},{...data,currency:null},{...data,amount:-550},{...data,entries:[]}])assert.throws(()=>normalizeReceipt(invalid));
 assert.equal(normalizeReceipt({...data,date:'2026-02-30'}).date,null);
});
test('AI draft only pre-fills real account and validated date, amount and category',()=>{
 const p={type:'expense',account_id:'a',date:'2026-12-30',amount:100,category_id:'food'};
 const c=[{id:'food',type:'expense'}],a=[{id:'a'}];
 assert.equal(validatePrefill(p,c,a).category_id,'food');
 assert.equal(validatePrefill({...p,account_id:'another'},c,a),null);
 assert.equal(validatePrefill({...p,date:'2026-02-30'},c,a),null);
 assert.equal(validatePrefill({...p,amount:0},c,a),null);
 assert.equal(validatePrefill({...p,category_id:'fake'},c,a).category_id,undefined);
});
test('Drive refresh token encrypted, authenticated and multipart body has proper boundary',()=>{
 process.env.GOOGLE_DRIVE_TOKEN_ENCRYPTION_KEY='isolated-test-key';const token='test-refresh-token';
 const sealed=sealDriveToken(token);assert.notEqual(sealed,token);assert.equal(openDriveToken(sealed),token);
 const parts=sealed.split('.');parts[1]=Buffer.alloc(16).toString('base64url');assert.throws(()=>openDriveToken(parts.join('.')));
 assert.equal(openDriveToken(token),token);
 const {body,contentType}=driveMultipart({test:true});const boundary=contentType.split('boundary=')[1];assert.ok(body.toString().endsWith('--'+boundary+'--\r\n'));assert.ok(body.toString().includes('{"test":true}'));
});
test('payment signature verification, server pricing and calendar-clamped renewals',()=>{
 const secret='test-secret',data='order|capture',sig=crypto.createHmac('sha256',secret).update(data).digest('hex');
 assert.equal(validSignature(secret,data,sig),true);assert.equal(validSignature(secret,data,'0'.repeat(64)),false);
 delete process.env.FINLY_PREMIUM_MONTHLY_PAISE;assert.equal(getPlanAmount('Premium','monthly'),null);process.env.FINLY_PREMIUM_MONTHLY_PAISE='9900';assert.equal(getPlanAmount('Premium','monthly').amount,9900);delete process.env.FINLY_PREMIUM_MONTHLY_PAISE;assert.equal(getPlanAmount('Pro','monthly'),null);assert.equal(getPlanAmount('Premium','weekly'),null);
 assert.equal(extendPlanExpiry('2024-01-31T12:00:00Z','monthly').toISOString(),'2024-02-29T12:00:00.000Z');
 assert.equal(extendPlanExpiry('2024-02-29T12:00:00Z','yearly').toISOString(),'2025-02-28T12:00:00.000Z');
});
