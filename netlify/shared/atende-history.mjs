import {checkoutDb} from './everclean-transactional-checkout.mjs';
import {operationalSql} from './order-release.mjs';
import {blingAccessToken,getJson,setJson} from './everclean-bling.mjs';
import {mappedContactId} from './everclean-bling-payload.mjs';

// Histórico de compras de UM cliente: pedidos do catálogo (banco) e vendas do
// Bling (balcão, vendedor, WhatsApp). O do Bling fica guardado 12 h no Blobs.

const BLING='https://api.bling.com.br/Api/v3';
const CACHE_MS=12*3600e3,ERROR_MS=10*60e3,MAX_SALES=6,BUDGET_MS=5500,CANCELED=12;
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const text=v=>String(v??'').trim();

async function blingGet(path,token,deadline,fetchImpl){
  const left=deadline-Date.now();
  if(left<400)throw Error('tempo esgotado');
  const response=await fetchImpl(BLING+path,{headers:{Accept:'application/json',Authorization:'Bearer '+token},
    signal:AbortSignal.timeout(Math.min(left,5000))});
  if(!response.ok)throw Error('HTTP '+response.status);
  return response.json();
}
export async function blingSalesHistory(customer,{fetchImpl=fetch,now=Date.now()}={}){
  const contact=text(mappedContactId(customer));
  if(!contact)return [];
  const key='atende/historico/'+contact;
  const cached=await getJson(key,null).catch(()=>null);
  const age=now-Date.parse(cached?.at||'');
  if(cached&&age<(cached.partial?ERROR_MS:CACHE_MS))return cached.orders||[];
  const deadline=Date.now()+BUDGET_MS;
  const orders=[];let partial=false;
  try{
    const token=await blingAccessToken({waitMs:2000});
    if(!token)return cached?.orders||[];
    const list=await blingGet('/pedidos/vendas?pagina=1&limite=20&idContato='+contact,token,deadline,fetchImpl);
    const sales=(Array.isArray(list?.data)?list.data:[])
      .filter(s=>/^\d{1,20}$/.test(text(s?.id))&&Number(s?.situacao?.id)!==CANCELED&&
        // Vendas do catálogo já vêm do banco.
        !text(s?.numeroLoja).startsWith('EC-'))
      .sort((a,b)=>text(b.data).localeCompare(text(a.data))).slice(0,MAX_SALES);
    for(const sale of sales){
      await pause(340); // o Bling aceita 3 consultas por segundo
      const detail=(await blingGet('/pedidos/vendas/'+sale.id,token,deadline,fetchImpl))?.data;
      // Confere o dono: nunca misturar compras de outro cliente.
      if(text(detail?.contato?.id)!==contact)continue;
      const items=(Array.isArray(detail.itens)?detail.itens:[]).map(i=>({
        product_id:/^\d{1,20}$/.test(text(i?.produto?.id))?'bling-product-'+i.produto.id:'',
        sku:text(i?.codigo).slice(0,50),name:text(i?.descricao).slice(0,150),
        quantity:Math.round(Number(i?.quantidade)||0)})).filter(i=>i.quantity>0);
      if(items.length)orders.push({date:text(detail.data).slice(0,10),number:'Bling '+text(detail.numero),
        amount:Number(detail.total)||0,items});
    }
  }catch(error){
    partial=true;
    console.warn('Atende: histórico do Bling incompleto',String(error?.message||'').slice(0,80));
  }
  const result=orders.length||!partial?orders:(cached?.orders||[]);
  await setJson(key,{at:new Date(now).toISOString(),partial,orders:result}).catch(()=>{});
  return result;
}

const localDate=value=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Campo_Grande'}).format(new Date(value));
export async function catalogHistory(customerId){
  const {rows}=await checkoutDb().query(
    'SELECT request_number,amount_cents,created_at,items FROM everclean_private.checkout_orders o '+
    'WHERE customer_id=$1 AND '+operationalSql('o')+' ORDER BY created_at DESC LIMIT 15',[String(customerId)]);
  return rows.map(o=>({date:localDate(o.created_at),number:'EC-'+o.request_number,amount:Number(o.amount_cents)/100,
    items:(Array.isArray(o.items)?o.items:[]).map(i=>({product_id:text(i.product_id),sku:text(i.product_sku||i.sku),
      name:text(i.product_name||i.name).slice(0,150),quantity:Number(i.quantity)||0})).filter(i=>i.quantity>0)}));
}
export async function purchaseHistory(customer,options){
  const [catalog,bling]=await Promise.all([catalogHistory(customer.id),blingSalesHistory(customer,options)]);
  return [...catalog,...bling].filter(o=>o.items.length).sort((a,b)=>b.date.localeCompare(a.date));
}

// Produto do histórico no catálogo de hoje: pelo ID e, se mudou, pelo código.
export function catalogIndex(products){
  const byId=new Map(products.map(p=>[String(p.id),p]));
  const bySku=new Map(products.map(p=>[text(p.sku).toUpperCase(),p]));
  return item=>byId.get(item.product_id)||(item.sku?bySku.get(item.sku.toUpperCase()):null)||null;
}

const days=(a,b)=>Math.round((Date.parse(b+'T12:00:00Z')-Date.parse(a+'T12:00:00Z'))/86400000);
// Sugestões, da mais útil para a menos: hora de repor, compra sempre e ainda
// não está no pedido, mais vendidos das categorias que ele já compra.
export function suggest(orders,products,{cart=[],today=localDate(Date.now()),limit=6}={}){
  const find=catalogIndex(products),inCart=new Set(cart.map(String)),stats=new Map(),categories=new Set();
  for(const order of orders)for(const item of order.items){
    const product=find(item);if(!product)continue;
    if(product.category)categories.add(product.category);
    const s=stats.get(String(product.id))||{product,dates:[],quantity:item.quantity};
    if(!s.dates.includes(order.date))s.dates.push(order.date);
    stats.set(String(product.id),s);
  }
  const out=[],taken=new Set(inCart);
  const add=(product,reason,quantity)=>{
    if(out.length>=limit||taken.has(String(product.id))||product.can_order===false)return;
    taken.add(String(product.id));out.push({product,reason,quantity});
  };
  const repeated=[...stats.values()].filter(s=>s.dates.length>1).map(s=>{
    const span=days(s.dates[s.dates.length-1],s.dates[0]);
    return {...s,every:Math.max(1,Math.round(span/(s.dates.length-1))),since:days(s.dates[0],today)};
  });
  for(const s of repeated.filter(s=>s.since>=s.every*0.8).sort((a,b)=>b.since/b.every-a.since/a.every))
    add(s.product,'Costuma comprar a cada '+s.every+' dias; a última vez foi há '+s.since+' dias.',s.quantity);
  if(inCart.size)for(const s of [...stats.values()].sort((a,b)=>b.dates.length-a.dates.length))
    if(s.dates.length>1)add(s.product,'Compra sempre ('+s.dates.length+' vezes) e não está neste pedido.',s.quantity);
  for(const p of products.filter(p=>categories.has(p.category)&&!stats.has(String(p.id))&&p.availability==='pronta_entrega')
    .sort((a,b)=>(b.sales_orders_count||0)-(a.sales_orders_count||0)))
    if((p.sales_orders_count||0)>0)add(p,'Um dos mais vendidos em '+p.category+'.',null);
  return out;
}
