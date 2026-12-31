import {checkoutDb,databaseConfigured} from '../shared/everclean-transactional-checkout.mjs';
import {blingAccessToken} from '../shared/everclean-bling.mjs';
import {syncOrderInvoice} from '../shared/invoices.mjs';
import {operationalSql} from '../shared/order-release.mjs';
import {shouldRunSchedule,finishSchedule,pickDelay,MINUTE} from '../shared/schedule-gate.mjs';

// A cada 10 minutos: procura no Bling a nota fiscal dos pedidos já
// registrados lá e guarda número, série e chave para o cliente baixar.
// Somente leitura no Bling. Consulta poucos pedidos por vez, com intervalo:
//   - sem registro ainda ou nota pendente: a cada execução;
//   - sem nota: a cada 30 min nos 3 primeiros dias, depois a cada 3 h;
//   - com problema (rejeitada etc.): a cada 30 min;
//   - autorizada: revisa a cada 6 h nos 3 primeiros dias (cancelamento).
// Economia do banco: sem pedidos a conferir, só volta a consultar o banco em
// 30 min (3 h fora do horário comercial) ou quando um pedido é enviado ao Bling.
export const config={schedule:'*/10 * * * *'};
export const SCHEDULE='bling-invoice-sync';
const IDLE={busy:30*MINUTE,quiet:180*MINUTE};
const BUSY={busy:10*MINUTE,quiet:180*MINUTE};

const LIMIT=10;
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));

export const DUE_ORDERS_SQL=
  "SELECT o.id::text AS id,o.request_number,i.bling_order_id "+
  "FROM everclean_private.checkout_orders o "+
  "JOIN everclean_private.bling_export_intents i ON i.checkout_order_id=o.id "+
  "LEFT JOIN everclean_private.order_invoices v ON v.checkout_order_id=o.id "+
  "WHERE "+operationalSql('o')+" AND i.state IN ('sent','already_exists') "+
  "AND i.bling_order_id ~ '^[0-9]{1,20}$' AND coalesce(o.paid_at,o.released_at) > now()-interval '60 days' "+
  "AND (v.checkout_order_id IS NULL "+
  "OR (v.status='pending' AND v.checked_at < now()-interval '9 minutes') "+
  "OR (v.status='none' AND v.checked_at < now()-CASE WHEN coalesce(o.paid_at,o.released_at) > now()-interval '3 days' "+
  "THEN interval '29 minutes' ELSE interval '3 hours' END) "+
  "OR (v.status='problem' AND v.checked_at < now()-interval '30 minutes') "+
  "OR (v.status='authorized' AND v.issued_at > now()-interval '3 days' "+
  "AND v.checked_at < now()-interval '6 hours')) "+
  "ORDER BY v.checked_at NULLS FIRST, coalesce(o.paid_at,o.released_at) DESC LIMIT "+LIMIT;

export default async function handler(){
  if(!databaseConfigured())return Response.json({ok:true,checked:0,message:'Banco não configurado.'});
  const gate=await shouldRunSchedule(SCHEDULE);
  if(!gate.run)return Response.json({ok:true,checked:0,waiting_until:gate.next_at});
  const started=Date.now();
  const response=await run(started);
  const body=await response.clone().json().catch(()=>({}));
  const delay=pickDelay(Number(body?.checked)>0?BUSY:IDLE,started);
  await finishSchedule(SCHEDULE,{startedAt:started,delayMs:delay,
    summary:{checked:Number(body?.checked)||0,ok:body?.ok===true}});
  return response;
}

async function run(started){
  try{
    const {rows}=await checkoutDb().query(DUE_ORDERS_SQL);
    if(!rows.length)return Response.json({ok:true,checked:0});
    const token=await blingAccessToken();
    if(!token)return Response.json({ok:false,checked:0,message:'Bling desconectado.'},{status:503});
    const result={checked:0,authorized:[],failed:0};
    for(const order of rows){
      if(Date.now()-started>18000)break;
      try{
        const synced=await syncOrderInvoice(checkoutDb(),order,token);
        result.checked++;
        if(synced.status==='authorized'&&synced.changed)result.authorized.push(order.request_number);
      }catch(error){
        result.failed++;
        console.warn('Ever Clean NF-e: pedido',order.request_number,'não consultado:',
          String(error?.message||'erro').slice(0,100));
        if(Number(error?.status)===429)break;
      }
      await pause(450);
    }
    return Response.json({ok:true,...result});
  }catch(error){
    console.error('Ever Clean NF-e sync:',String(error?.message||'falha').slice(0,100));
    return Response.json({ok:false,message:'Consulta de notas indisponível.'},{status:500});
  }
}
