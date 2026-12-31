import crypto from 'node:crypto';
import {checkoutDb} from '../shared/everclean-transactional-checkout.mjs';
import {isOperational} from '../shared/order-release.mjs';
import paidOrderPdf,{generateCustomerOrderSummary,pdfResponse} from './bling-customer-order-pdf.mjs';

// PDF do pedido para mandar no WhatsApp: https://everclean.com.br/pdf-pedido/<link>
//   - pago (ou boleto a prazo liberado): o mesmo documento da página do pedido;
//   - enviado e ainda não pago: resumo com a situação "aguardando pagamento".
// Só abre com o token sigiloso do link. Somente leitura.
export const config={path:'/pdf-pedido/:token'};

const fail=(message,status)=>Object.assign(new Error(message),{status});
const text=(message,status)=>new Response(message,{status,headers:{
  'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});
const CLOSED=new Set(['canceled','refunded','chargeback']);

const line=item=>{
  const quantity=Number(item?.quantity),unit=Number(item?.unit_price_cents);
  return {product_id:String(item?.product_id||''),
    product_sku:String(item?.product_sku||item?.sku||'').trim(),
    product_name:String(item?.product_name||item?.name||'').trim(),
    quantity,unit_price_cents:unit,subtotal_cents:quantity*unit};
};

export async function loadOrderForPdf(token){
  if(!/^[a-f0-9]{64}$/.test(String(token||'')))throw fail('Link do pedido inválido.',404);
  const digest=crypto.createHash('sha256').update(token).digest('hex');
  const {rows}=await checkoutDb().query(
    'SELECT l.request_number,l.customer_id,l.customer_name,l.status AS link_status,l.expires_at,'+
    'o.id AS order_id,o.state,o.released_at,o.items AS order_items,o.amount_cents AS order_cents,'+
    'o.payment_method,o.customer_notes,o.requires_stock_review AS order_review,o.created_at AS order_at,'+
    'r.items AS request_items,r.amount_cents AS request_cents,r.notes,'+
    'r.requires_stock_review AS request_review,r.created_at AS request_at '+
    'FROM everclean_private.production_catalog_links l '+
    'LEFT JOIN everclean_private.checkout_orders o ON o.link_digest=l.token_digest '+
    'LEFT JOIN everclean_private.customer_portal_order_requests r ON r.id=l.source_request_id '+
    'WHERE l.token_digest=$1 AND l.token=$2 LIMIT 2',[digest,token]);
  if(rows.length!==1)throw fail('Pedido não encontrado para este link.',404);
  const row=rows[0];
  if(row.order_id&&isOperational(row))return {paid:true};
  if(CLOSED.has(String(row.state||'')))throw fail('Este pedido foi cancelado ou estornado.',410);
  if(!row.order_id&&(row.link_status!=='prepared'||Date.parse(row.expires_at)<=Date.now()))
    throw fail('O link deste pedido venceu. Peça um novo à Ever Clean.',410);
  const source=row.order_id?row.order_items:row.request_items;
  if(!Array.isArray(source)||!source.length)
    throw fail('O pedido ainda não tem itens escolhidos.',409);
  return {paid:false,order:{
    request_number:String(row.request_number),customer_id:String(row.customer_id),
    customer_name:row.customer_name,items:source.map(line),
    amount_cents:Number(row.order_id?row.order_cents:row.request_cents),
    payment_method:row.payment_method||'',
    customer_notes:row.order_id?row.customer_notes:row.notes,
    requires_stock_review:row.order_id?row.order_review:row.request_review,
    base_date:row.order_at||row.request_at,awaiting_payment:true}};
}

export default async function handler(request,context){
  if(request.method!=='GET')return text('Método não permitido.',405);
  const url=new URL(request.url);
  const token=String(context?.params?.token||url.pathname.split('/').pop()||'').replace(/\.pdf$/i,'');
  try{
    const found=await loadOrderForPdf(token);
    if(found.paid)
      return await paidOrderPdf(new Request(url.origin+'/pdf?view=1&token='+token));
    const bytes=await generateCustomerOrderSummary(found.order);
    return pdfResponse(bytes,'EverClean-Pedido-'+found.order.request_number+'.pdf',true);
  }catch(error){
    const status=Number(error?.status);
    console.warn('PDF do pedido indisponível:',String(error?.message||'').slice(0,100));
    return status>=400&&status<500?text(String(error.message),status):
      text('Não foi possível gerar o PDF agora. Tente de novo em instantes.',502);
  }
}
