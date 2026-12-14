import { getStore } from '@netlify/blobs';
import { timingSafeEqual, createHash } from 'node:crypto';
import catalog from '../lib/catalog.json';
const products=new Map(catalog.products.map(p=>[p.id,p]));
const json=(data,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
const hash=s=>createHash('sha256').update(s).digest();
const clean=(s,min,max)=>typeof s==='string'&&s.trim().length>=min&&s.trim().length<=max?s.trim():null;
function normalize(d){
 if(!d||!/^TINA-[A-F0-9]{12}$/.test(d.reference)||!Array.isArray(d.cart)||!d.cart.length||d.cart.length>100)return null;
 const name=clean(d.name,2,80),phone=clean(d.phone,7,24),area=clean(d.area,2,100),address=clean(d.address,5,340);
 if(!name||!phone||!area||!address||!/^[+\d٠-٩ ().-]+$/.test(phone))return null;
 const digits=phone.replace(/[٠-٩]/g,x=>x.charCodeAt(0)-1632).replace(/[\s().-]/g,'').replace(/^(?:\+|00)?961/,'');
 if(!/^\d{7,8}$/.test(digits))return null;
 if(!['Cash on delivery','Whish Money - pending transfer'].includes(d.method))return null;
 const sender=d.method.startsWith('Whish')&&d.sender?clean(d.sender,7,24):'';
 if(sender===null||sender&&!/^[+\d٠-٩ ().-]+$/.test(sender))return null;
 const counts=[0,0,0], items=[];
 for(const t of d.cart){
  if(!t||!Number.isInteger(t.k)||t.k<0||t.k>2||!Number.isInteger(t.qty)||t.qty<1||t.qty>100)return null;
  const p=products.get(t.id);if(!p||!p.sizes.includes(t.k===2?'100':'50'))return null;
  counts[t.k]+=t.qty;items.push({id:t.id,name:p.name,pack:['Premium 50 ml','Simple 50 ml','100 ml'][t.k],qty:t.qty});
 }
 if(counts.reduce((a,b)=>a+b,0)>100)return null;
 const subtotal=counts.reduce((s,n,k)=>s+n*catalog.price[k],0);
 const discounted=counts.reduce((s,n,k)=>s+Math.floor(n/2)*catalog.duo[k]+n%2*catalog.price[k],0);
 return {reference:d.reference,name,phone,area,address,method:d.method,sender,items,subtotal,savings:subtotal-discounted,delivery:catalog.fee,total:discounted+catalog.fee};
}
async function notify(o){
 const {RESEND_API_KEY,ORDER_EMAIL,ORDER_FROM}=process.env;
 if(!RESEND_API_KEY||!ORDER_EMAIL||!ORDER_FROM)return 'not_configured';
 try{
  const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:`Bearer ${RESEND_API_KEY}`,'Content-Type':'application/json','Idempotency-Key':`ec-tina/${o.reference}`},body:JSON.stringify({from:ORDER_FROM,to:[ORDER_EMAIL],subject:`EC × TINA | New order ${o.reference}`,text:`A new order is saved. Reference: ${o.reference}\nOpen your private dashboard: https://tinaec.online/orders.html`}),signal:AbortSignal.timeout(6000)});
  return r.ok?'accepted':'failed';
 }catch{return 'failed';}
}
export default async function(req){
 try{
  const store=getStore({name:'ec-tina-orders-v1',consistency:'strong'});
  if(req.method==='GET'){
   const secret=process.env.ORDER_ADMIN_TOKEN, supplied=req.headers.get('authorization')||'';
   if(!secret||secret.length<24||!timingSafeEqual(hash(supplied),hash(`Bearer ${secret}`)))return json({error:'Unauthorized'},401);
   const list=[];for await(const page of store.list({paginate:true})){for(const b of page.blobs){const o=await store.get(b.key,{type:'json'});if(o)list.push(o);}}
   list.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));return json({orders:list});
  }
  if(req.method!=='POST')return json({error:'Method not allowed'},405);
  const origin=req.headers.get('origin');if(origin&&origin!==new URL(req.url).origin)return json({error:'Invalid origin'},403);
  if(!(req.headers.get('content-type')||'').startsWith('application/json'))return json({error:'Invalid content type'},415);
  const raw=await req.text();if(raw.length>24000)return json({error:'Too large'},413);
  let d;try{d=JSON.parse(raw)}catch{return json({error:'Invalid JSON'},400)}
  const o=normalize(d);if(!o)return json({error:'Invalid order'},400);
  const fingerprint=hash(JSON.stringify(o)).toString('hex');
  const record={...o,fingerprint,createdAt:new Date().toISOString(),emailStatus:'pending'};
  const result=await store.setJSON(o.reference,record,{onlyIfNew:true});
  let saved=record;
  if(!result.modified){saved=await store.get(o.reference,{type:'json'});if(!saved||saved.fingerprint!==fingerprint)return json({error:'Reference conflict'},409);}
  if(saved.emailStatus!=='accepted'){
   const status=await notify(saved);
   try{await store.setJSON(o.reference,{...saved,emailStatus:status});}catch{/* order is already durable */}
  }
  return json({saved:true,reference:o.reference},result.modified?201:200);
 }catch(e){console.error('Order storage operation failed',e?.name);return json({error:'Unable to confirm storage'},503);}
}
