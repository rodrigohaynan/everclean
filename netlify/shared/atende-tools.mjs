import crypto from 'node:crypto';
import {checkoutDb} from './everclean-transactional-checkout.mjs';
import {readProducts,readCatalogRecent,readClientById,readClientsByPhone,phoneKeys} from './catalog-store.mjs';
import {boletoTerms,generalProductionCatalog,generalProductionQuote,getGeneralProductionContext,
  createGeneralProductionPix,changeGeneralProductionPayment,getGeneralProductionPix,
  getGeneralProductionBoleto,getGeneralProductionInvoice,
  DELIVERY_MINIMUM_CENTS,ORDER_MINIMUM_CENTS} from './everclean-general-production-checkout.mjs';
import {submitPortalRequest,prepareApprovedPayment,adminReviewRequest} from '../functions/customer-portal.mjs';
import {purchaseHistory,catalogIndex,suggest} from './atende-history.mjs';
import {FULFILLMENT_STAGES,normalizeStage,fulfillmentEventsFor} from './fulfillment.mjs';
import {invoicesFor,publicInvoice} from './invoices.mjs';
import {isOperational,operationalSql} from './order-release.mjs';
import {paymentLabel} from './payment-methods.mjs';
import {SITE_URL} from '../../src/lib/site.js';

// O que a assistente do Cotidiana Atende (WhatsApp) pode fazer na Ever Clean.
// Contrato: https://github.com/rodrigohaynan/Coti/blob/main/docs/conector.md
//
// Quem é o cliente vem SEMPRE do telefone confirmado pela Meta. O que a IA
// escreve em `dados` nunca escolhe o cadastro de outra pessoa. Preço, estoque,
// limite de crédito e cobrança passam pelas mesmas travas do portal.

const say=(message,status=400)=>Object.assign(new Error(message),{status,friendly:true});
const text=(v,max=200)=>String(v??'').replace(/\s+/g,' ').trim().slice(0,max);
const money=v=>'R$ '+Number(v||0).toLocaleString('pt-BR',{minimumFractionDigits:2,maximumFractionDigits:2});
const cents=v=>money(Number(v||0)/100);
const day=v=>{
  const raw=String(v||'');
  if(/^\d{4}-\d{2}-\d{2}$/.test(raw))return raw.split('-').reverse().join('/');
  return Number.isFinite(Date.parse(raw))?new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',
    timeZone:'America/Campo_Grande'}).format(new Date(raw)):null;
};
const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Campo_Grande'}).format(new Date());
const daysBetween=(a,b)=>Math.round((Date.parse(b+'T12:00:00Z')-Date.parse(a+'T12:00:00Z'))/86400000);
const plain=v=>String(v??'').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
const nameOf=c=>text(c?.trade_name||c?.legal_name||c?.name||'Cliente',120);
const pageUrl=token=>SITE_URL+'/pedido-producao/'+token;
const pdfUrl=token=>SITE_URL+'/pdf-pedido/'+token;
// O Atende baixa e manda como documento na conversa; se não der, a IA usa o link.
const pdfFile=(token,number)=>({arquivos:[{url:pdfUrl(token),nome:'Pedido EC-'+number+' - Ever Clean.pdf'}]});
const invoiceUrl=token=>SITE_URL+'/.netlify/functions/order-invoice?format=pdf&view=1&token='+token;
const orderNumber=v=>text(v,20).toUpperCase().replace(/^EC-?/,'').replace(/^0+(?=\d)/,'');

const STR=description=>({type:'string',description});
const CLIENTE=STR('id do cadastro. Só preencha quando quem fala é da equipe (id de buscar_clientes) ou quando o sistema listar mais de um cadastro para este telefone.');
const ITENS={type:'array',minItems:1,maxItems:50,description:'Produtos do pedido completo',
  items:{type:'object',additionalProperties:false,required:['codigo','quantidade'],properties:{
    codigo:STR('Código do produto, exatamente como veio do sistema'),
    quantidade:{type:'integer',minimum:1,maximum:10000,description:'Quantidade na unidade do produto'}}}};
const PEDIDO=STR('Número do pedido, como EC-1000000025. Sem número, usa o mais recente.');
const obj=(properties={},required=[])=>({type:'object',properties,...(required.length?{required}:{})});

// ---------------------------------------------------------------- cadastro
async function identify(call){
  const id=text(call.dados?.cliente,150);
  if(call.quem==='equipe'){
    if(!id)throw say('Diga de qual cliente é. Procure com buscar_clientes e informe o id em "cliente".');
    const customer=await readClientById(id);
    if(!customer)throw say('Cliente não encontrado. Procure de novo com buscar_clientes.');
    return {id:String(customer.id),customer};
  }
  const mine=await findMine(call);
  if(!mine.length)throw say('Este telefone não está no cadastro da Ever Clean. Para comprar, a pessoa se cadastra em '+
    SITE_URL+'/cadastro (a equipe aprova) ou, se já é cliente, a equipe atualiza o WhatsApp dela. Chame a equipe se ela disser que já é cliente.');
  if(mine.length===1)return {id:String(mine[0].id),customer:mine[0]};
  // Um telefone com várias empresas: só aceita escolha dentro das dele.
  const chosen=mine.find(c=>String(c.id)===id);
  if(chosen)return {id:String(chosen.id),customer:chosen};
  throw Object.assign(say('Este telefone atende mais de uma empresa. Pergunte para qual é e informe o id em "cliente".'),
    {extra:{cadastros:mine.map(c=>({id:String(c.id),nome:nameOf(c),cidade:text(c.city,60)}))}});
}
const findMine=async call=>call.telefone?(await readClientsByPhone(call.telefone)).slice(0,10):[];

const catalogFor=(customer,products)=>generalProductionCatalog({customer,products,
  link:{status:'prepared',payment_authorized:false}}).products;
const paymentWays=customer=>{
  const terms=boletoTerms(customer);
  return ['PIX','cartão de crédito',...(terms.enabled?['boleto com '+terms.days+' dias']:[])];
};
const available=p=>p.can_order===false?'em falta':p.availability==='pronta_entrega'?'pronta entrega':'sob encomenda (a equipe confirma o prazo)';
const productView=p=>({codigo:p.sku,nome:p.name,...(p.brand?{marca:p.brand}:{}),unidade:p.unit,preco:money(p.price),disponibilidade:available(p)});

async function meuCadastro(call){
  const loja={pedido_minimo:cents(ORDER_MINIMUM_CENTS),
    entrega:'A partir de '+cents(DELIVERY_MINIMUM_CENTS)+' pode pedir entrega, com prazo confirmado pela equipe. Abaixo disso, retirada na empresa ou a combinar.'};
  if(call.quem==='equipe'){
    const {customer}=await identify(call);
    return {cliente:clientView(customer),loja};
  }
  const mine=await findMine(call);
  if(!mine.length)return {cadastrado:false,cadastro:SITE_URL+'/cadastro',loja,
    orientacao:'Telefone sem cadastro. Preço e pedido só para cadastrados. Se a pessoa disser que já é cliente, chame a equipe para atualizar o WhatsApp dela.'};
  return {cadastrado:true,cadastros:mine.map(clientView),portal:SITE_URL+'/cliente',loja};
}
const clientView=c=>({id:String(c.id),nome:nameOf(c),cidade:text(c.city||c.address?.city,60)||null,
  formas_de_pagamento:paymentWays(c)});

// ---------------------------------------------------------------- catálogo
const stem=word=>word.length>4?word.replace(/(oes|aes)$/,'ao').replace(/s$/,''):word;
export function searchProducts(products,query,limit=12){
  const words=plain(query).split(/[^a-z0-9%]+/).filter(w=>w.length>1&&!['de','da','do','para','com','em','um','uma'].includes(w)).map(stem);
  if(!words.length)return products.slice().sort((a,b)=>(b.sales_orders_count||0)-(a.sales_orders_count||0)).slice(0,limit);
  const scored=products.map(p=>{
    const name=plain(p.name),all=plain([p.name,p.brand,p.category,p.sku].join(' '));
    const compact=all.replace(/[^a-z0-9]+/g,'');
    let hits=0,score=0;
    for(const w of words){
      if(!all.includes(w)&&!compact.includes(w))continue;
      hits++;score+=name.includes(w)?3:1;
    }
    if(plain(p.sku)===plain(query).trim())score+=50;
    return {p,hits,score};
  }).filter(x=>x.hits);
  const best=Math.max(0,...scored.map(x=>x.hits));
  return scored.filter(x=>x.hits===best).sort((a,b)=>b.score-a.score||
    (b.p.sales_orders_count||0)-(a.p.sales_orders_count||0)).slice(0,limit).map(x=>x.p);
}
async function buscarProdutos(call){
  const raw=await readCatalogRecent('products',60000);
  let customer=null;
  if(call.quem==='cliente')customer=(await findMine(call))[0]||null;
  const list=searchProducts(catalogFor(customer||{},raw),text(call.dados?.busca,120));
  if(!list.length)return {itens:[],aviso:'Nada encontrado no catálogo. Tente outra palavra ou pergunte à equipe.'};
  // Quem não é cliente vê só o que existe: preço é para cadastrados.
  if(call.quem==='cliente'&&!customer)return {itens:list.map(p=>({nome:p.name,...(p.brand?{marca:p.brand}:{}),unidade:p.unit})),
    aviso:'Pessoa sem cadastro: não informe preço nem estoque. Convide a se cadastrar em '+SITE_URL+'/cadastro ou chame a equipe.'};
  return {itens:list.map(productView)};
}

async function ultimoPedido(call){
  const {customer}=await identify(call);
  const [orders,raw]=await Promise.all([purchaseHistory(customer),readCatalogRecent('products',60000)]);
  if(!orders.length)return {pedido:null,aviso:'Nenhuma compra anterior encontrada.'};
  const last=orders[0],find=catalogIndex(catalogFor(customer,raw));
  let total=0;const itens=[],fora=[];
  for(const item of last.items){
    const p=find(item);
    if(!p||p.can_order===false){fora.push(item.name||item.sku);continue;}
    const same=itens.find(i=>i.codigo===p.sku);
    total+=Math.round(p.price*100)*item.quantity;
    if(same)same.quantidade+=item.quantity;
    else itens.push({codigo:p.sku,nome:p.name,quantidade:item.quantity,unidade:p.unit,preco_hoje:money(p.price),disponibilidade:available(p)});
  }
  return {pedido:last.number,data:day(last.date),ha_dias:daysBetween(last.date,today()),itens,
    total_hoje:cents(total),...(fora.length?{fora_do_catalogo:fora.slice(0,15)}:{}),
    outros_pedidos:orders.slice(1,4).map(o=>({pedido:o.number,data:day(o.date),valor:money(o.amount),
      itens:o.items.slice(0,12).map(i=>i.quantity+' × '+i.name)}))};
}
async function sugestoes(call){
  const {customer}=await identify(call);
  const [orders,raw]=await Promise.all([purchaseHistory(customer),readCatalogRecent('products',60000)]);
  const products=catalogFor(customer,raw);
  const codes=new Set((Array.isArray(call.dados?.codigos_no_pedido)?call.dados.codigos_no_pedido:[]).map(c=>text(c,50).toUpperCase()));
  const cart=products.filter(p=>codes.has(p.sku.toUpperCase())).map(p=>p.id);
  const found=suggest(orders,products,{cart,today:today()});
  return found.length?{sugestoes:found.map(s=>({...productView(s.product),motivo:s.reason,
    ...(s.quantity?{quantidade_da_ultima_vez:s.quantity}:{})}))}:
    {sugestoes:[],aviso:'Sem histórico suficiente para sugerir. Não invente sugestão.'};
}

// ------------------------------------------------------------------ pedido
function resolveLines(items,products){
  if(!Array.isArray(items)||!items.length)throw say('Informe os produtos e as quantidades.');
  if(items.length>50)throw say('O pedido aceita no máximo 50 produtos diferentes.');
  const bySku=new Map(products.map(p=>[p.sku.toUpperCase(),p]));
  const lines=new Map(),unknown=[];
  for(const item of items){
    const code=text(item?.codigo,50),quantity=Number(item?.quantidade);
    const product=bySku.get(code.toUpperCase());
    if(!product){unknown.push(code||'(sem código)');continue;}
    if(!Number.isSafeInteger(quantity)||quantity<1||quantity>10000)throw say('Quantidade inválida para '+product.name+'.');
    if(product.can_order===false)throw say(product.name+' está em falta e não aceita encomenda.');
    const id=String(product.id);
    lines.set(id,{product_id:id,quantity:(lines.get(id)?.quantity||0)+quantity});
  }
  if(unknown.length)throw say('Código não encontrado: '+unknown.slice(0,10).join(', ')+'. Use buscar_produtos e copie o código.');
  return [...lines.values()];
}
const quoteView=quote=>({itens:quote.items.map(i=>({codigo:i.product_sku,nome:i.product_name,quantidade:i.quantity,
  preco:cents(i.unit_price_cents),subtotal:cents(i.subtotal_cents),
  ...(i.fulfillment_status==='sob_encomenda'?{sob_encomenda:true}:{})})),total:money(quote.amount)});
// Preço e estoque lidos na hora: é o valor que vai para a cobrança.
async function quoteFor(customer,items){
  const products=await readProducts();
  const lines=resolveLines(items,catalogFor(customer,products));
  return {lines,quote:generalProductionQuote({customer,products,link:{request_number:'CONSULTA'}},lines)};
}
async function montarPedido(call){
  const {customer}=await identify(call);
  const {quote}=await quoteFor(customer,call.dados?.itens);
  return {cliente:nameOf(customer),...quoteView(quote),
    ...(quote.meets_order_minimum?{}:{falta_para_o_minimo:money(quote.missing_for_minimum)}),
    entrega:quote.delivery.message,formas_de_pagamento:paymentWays(customer),
    ...(quote.requires_stock_review?{aviso:'Tem item sob encomenda: depois de enviado, a equipe confirma antes do pagamento.'}:{}),
    proximo_passo:'Mostre itens e total e peça a confirmação. Só depois use enviar_pedido. Nada foi registrado ainda.'};
}
// Mesma conversa, mesmo cliente, mesmos itens e mesmo dia = o mesmo pedido.
export function requestKey(conversation,customerId,lines,notes,date){
  const h=crypto.createHash('sha256').update(JSON.stringify(['atende-v1',conversation,customerId,
    lines.map(l=>[l.product_id,l.quantity]).sort((a,b)=>a[0].localeCompare(b[0])),notes,date])).digest('hex');
  return [h.slice(0,8),h.slice(8,12),'4'+h.slice(13,16),'a'+h.slice(17,20),h.slice(20,32)].join('-');
}
async function enviarPedido(call){
  if(call.dados?.confirmado!==true)
    throw say('Mostre os itens e o total e só envie depois que a pessoa confirmar.');
  const identity=await identify(call);
  const {lines,quote}=await quoteFor(identity.customer,call.dados?.itens);
  const notes=text(call.dados?.observacoes,600);
  const answer=await (await submitPortalRequest(identity,{
    idempotency_key:requestKey(call.conversa||call.telefone||'',identity.id,lines,notes,today()),
    items:lines,notes})).json();
  if(!answer?.ok)throw say(answer?.message||'O pedido não foi registrado.');
  let request=answer.request;
  // Item sob encomenda pedido pela equipe: quem manda é a própria equipe.
  if(call.quem==='equipe'&&request.status==='received'&&call.dados?.autorizar_encomenda===true){
    const review=await (await adminReviewRequest({id:request.id,status:'quoted',expected_status:'received',
      stock_checked:true,prices_checked:true,approve_confirm:true,
      review_note:'Autorizado pela equipe no WhatsApp.'})).json();
    if(review?.ok)request=review.request;
  }
  const base={cliente:nameOf(identity.customer),...quoteView(quote),
    ...(answer.created?{}:{ja_registrado:'Este mesmo pedido já tinha sido enviado hoje nesta conversa. Nada foi duplicado.'})};
  if(request.status==='rejected')return {...base,situacao:'Recusado pela equipe'+(request.review_note?': '+request.review_note:'.')};
  if(request.status!=='quoted')return {...base,solicitacao:request.request_number,situacao:'Enviado para a equipe confirmar',
    proximo_passo:call.quem==='equipe'?'Tem item sob encomenda ou valor acima do limite. Para liberar agora, repita com autorizar_encomenda=true.':
      'A equipe confirma disponibilidade e prazo e depois libera o pagamento. Avise com chamar_equipe.'};
  const link=await (await prepareApprovedPayment(identity,{request_id:request.id})).json();
  if(!link?.ok)throw say(link?.message||'O pedido foi registrado, mas o pagamento não abriu. Chame a equipe.');
  const token=String(link.url).split('/').pop();
  return {...base,pedido:'EC-'+link.checkout_number,situacao:'Registrado, falta escolher o pagamento',
    pdf_do_pedido:pdfUrl(token),pagina_do_pedido:pageUrl(token),formas_de_pagamento:paymentWays(identity.customer),
    // Repetição do mesmo pedido não manda o PDF de novo.
    ...(answer.created?pdfFile(token,link.checkout_number):{}),
    proximo_passo:'Avise que o PDF do pedido está na conversa (ou mande o link, se ele não foi anexado), pergunte a forma de pagamento e use gerar_pagamento. O pedido vale 7 dias.'};
}

// --------------------------------------------------------------- pagamento
async function findLink(identity,number){
  const wanted=orderNumber(number);
  const {rows}=await checkoutDb().query(
    'SELECT l.token,l.request_number,l.source_request_id,o.id::text AS order_id,o.state,o.payment_state,'+
    'o.released_at,o.paid_at,o.payment_method,r.items,r.amount_cents,r.notes '+
    'FROM everclean_private.production_catalog_links l '+
    'LEFT JOIN everclean_private.checkout_orders o ON o.link_digest=l.token_digest '+
    'LEFT JOIN everclean_private.customer_portal_order_requests r ON r.id=l.source_request_id '+
    'WHERE l.customer_id=$1 AND (o.id IS NOT NULL OR r.id IS NOT NULL) '+
    (wanted?'AND l.request_number=$2 ':'')+'ORDER BY l.created_at DESC LIMIT 1',
    wanted?[identity.id,wanted]:[identity.id]);
  if(!rows.length)throw say(wanted?'Não achei o pedido EC-'+wanted+' neste cadastro.':'Não há pedido em aberto neste cadastro.');
  return rows[0];
}
const WAYS={pix:'pix',boleto:'boleto',cartao:'cartao'};
async function gerarPagamento(call){
  const method=WAYS[text(call.dados?.forma,20).toLowerCase()];
  if(!method)throw say('Escolha a forma: pix, cartao ou boleto.');
  if(call.dados?.confirmado!==true)throw say('Confirme a forma de pagamento e o valor com a pessoa antes de gerar.');
  const identity=await identify(call),row=await findLink(identity,call.dados?.pedido);
  if(method==='boleto'&&!boletoTerms(identity.customer).enabled)
    throw say('Boleto não está liberado para este cliente. Ofereça PIX ou cartão, ou chame a equipe.',403);
  if(row.state==='paid')return {pedido:'EC-'+row.request_number,situacao:'Já está pago. Não gere outra cobrança.'};
  if(['canceled','refunded','chargeback'].includes(row.state))throw say('Este pedido foi cancelado ou estornado. Monte um novo.');
  if(row.order_id&&row.state!=='payment_pending')throw say('A cobrança deste pedido está em conferência. Chame a equipe; não gere outra.');
  const context=await getGeneralProductionContext(row.token,{withProducts:!row.order_id});
  if(!context)throw say('Pedido não encontrado.');
  if(!row.order_id){
    const invoice=call.dados?.nota_fiscal===true&&call.telefone;
    const created=await createGeneralProductionPix(context,
      row.items.map(i=>({product_id:String(i.product_id),quantity:Number(i.quantity)})),{
        payment_method:method,notes:row.notes||'',expected_amount_cents:Number(row.amount_cents),
        invoice_requested:Boolean(invoice),...(invoice?{invoice_channel:'whatsapp',invoice_contact:call.telefone}:{})});
    if(created.blocked)throw say('Já existe uma cobrança em andamento para este pedido. Consulte com acompanhar_pedido.');
  }else if(String(row.payment_method||'pix')!==method)await changeGeneralProductionPayment(context,method);
  const out={pedido:'EC-'+row.request_number,forma:paymentLabel(method),pagina_do_pedido:pageUrl(row.token),pdf_do_pedido:pdfUrl(row.token)};
  if(method==='pix'){
    const pix=await getGeneralProductionPix(context);
    if(pix.paid)return {...out,situacao:'Pagamento já confirmado.'};
    return {...out,...(pix.available?{valor:money(pix.amount),pix_copia_e_cola:pix.copy_paste}:{}),
      proximo_passo:'Mande a página do pedido, que tem o QR Code e o botão de copiar. Se enviar o código aqui, copie-o inteiro, sem mudar nada, sozinho em uma linha. A confirmação é automática.'};
  }
  if(method==='boleto'){
    const slip=await getGeneralProductionBoleto(context);
    return {...out,vencimento:day(slip.due_date),boleto:slip.boleto_url||slip.invoice_url,
      situacao:'Pedido confirmado no boleto a prazo. Já segue para separação.'};
  }
  const card=await getGeneralProductionInvoice(context);
  return {...out,pagar_em:card.invoice_url,proximo_passo:'A pessoa paga com cartão na página segura do Asaas. Nunca peça dados do cartão na conversa.'};
}

// ----------------------------------------------------------- acompanhamento
const ORDER_STATE={reserved:'Em preparo da cobrança',creating_payment:'Em preparo da cobrança',manual_review:'Pagamento em conferência pela equipe',
  payment_pending:'Aguardando pagamento',paid:'Pago',refunded:'Estornado',chargeback:'Contestado',canceled:'Cancelado'};
const orderStatus=o=>o.state==='paid'?'Pago':isOperational(o)?
  (o.payment_due_date&&o.payment_due_date<today()?'Boleto vencido em '+day(o.payment_due_date)+', ainda sem pagamento':
    'Confirmado no boleto, vence em '+day(o.payment_due_date)):ORDER_STATE[o.state]||'Em conferência';
const loadOrders=async(id,number,limit)=>(await checkoutDb().query(
  'SELECT o.id::text AS id,o.request_number,o.state,o.payment_state,o.released_at,o.paid_at,o.created_at,o.amount_cents,'+
  'o.items,o.payment_method,o.payment_due_date::text AS payment_due_date,f.stage,f.public_note,l.token,l.expires_at '+
  'FROM everclean_private.checkout_orders o '+
  'LEFT JOIN everclean_private.order_fulfillment f ON f.checkout_order_id=o.id '+
  'LEFT JOIN everclean_private.production_catalog_links l ON l.token_digest=o.link_digest AND l.customer_id=o.customer_id '+
  'WHERE o.customer_id=$1 '+(number?'AND o.request_number=$3 ':'')+'ORDER BY o.created_at DESC LIMIT $2',
  number?[id,limit,number]:[id,limit])).rows;
const loadRequests=async id=>(await checkoutDb().query(
  'SELECT r.request_number,r.status,r.amount_cents,r.created_at,r.review_note,l.request_number AS checkout_number,l.token,l.expires_at '+
  'FROM everclean_private.customer_portal_order_requests r '+
  'LEFT JOIN everclean_private.production_catalog_links l ON l.source_request_id=r.id '+
  'LEFT JOIN everclean_private.checkout_orders o ON o.link_digest=l.token_digest '+
  "WHERE r.customer_id=$1 AND o.id IS NULL AND r.created_at>now()-interval '30 days' "+
  'ORDER BY r.created_at DESC LIMIT 5',[id])).rows;
const requestView=(r,sendPdf=false)=>{
  const open=r.token&&Date.parse(r.expires_at)>Date.now();
  return {pedido:r.checkout_number?'EC-'+r.checkout_number:r.request_number,data:day(r.created_at),valor:cents(r.amount_cents),
    situacao:r.status==='rejected'?'Recusado'+(r.review_note?': '+text(r.review_note,200):''):
      r.status!=='quoted'?'Com a equipe, para confirmar':r.token&&!open?'Venceu sem pagamento. Monte de novo.':'Falta escolher o pagamento',
    ...(open?{pdf_do_pedido:pdfUrl(r.token),pagina_do_pedido:pageUrl(r.token),...(sendPdf?pdfFile(r.token,r.checkout_number):{})}:{})};
};
async function verPedidos(call){
  const {id}=await identify(call);
  const [orders,requests]=await Promise.all([loadOrders(id,null,8),loadRequests(id)]);
  return {pedidos:orders.map(o=>({pedido:'EC-'+o.request_number,data:day(o.created_at),valor:cents(o.amount_cents),
    situacao:orderStatus(o),...(isOperational(o)?{entrega:FULFILLMENT_STAGES[normalizeStage(o.stage)]}:{})})),
    ...(requests.length?{ainda_sem_cobranca:requests.map(r=>requestView(r))}:{}),
    ...(!orders.length&&!requests.length?{aviso:'Nenhum pedido pela plataforma neste cadastro.'}:{})};
}
async function acompanharPedido(call){
  const sendPdf=call.dados?.enviar_pdf===true;
  const {id}=await identify(call),raw=text(call.dados?.pedido,20),number=orderNumber(raw);
  if(number&&!/^\d{1,10}$/.test(number)&&!/^SOL-\d+$/.test(number))throw say('Número de pedido inválido.');
  const [order]=/^SOL-/.test(number)?[]:await loadOrders(id,number||null,1);
  if(!order){
    const requests=await loadRequests(id);
    const found=number?requests.find(r=>[r.checkout_number,r.request_number].includes(number)):requests[0];
    if(!found)throw say(number?'Não achei esse pedido neste cadastro.':'Nenhum pedido neste cadastro.');
    return requestView(found,sendPdf);
  }
  const operational=isOperational(order);
  const [events,invoices]=operational?await Promise.all([fulfillmentEventsFor(checkoutDb(),[order.id],6),
    invoicesFor(checkoutDb(),[order.id])]):[new Map(),new Map()];
  const invoice=publicInvoice(invoices.get(order.id));
  const alive=order.token&&(operational||Date.parse(order.expires_at)>Date.now());
  return {pedido:'EC-'+order.request_number,data:day(order.created_at),valor:cents(order.amount_cents),
    pagamento:paymentLabel(order.payment_method),situacao:orderStatus(order),
    itens:(Array.isArray(order.items)?order.items:[]).slice(0,30).map(i=>i.quantity+' × '+text(i.product_name,100)),
    ...(operational?{entrega:FULFILLMENT_STAGES[normalizeStage(order.stage)],
      ...(order.public_note?{recado:text(order.public_note,240)}:{}),
      andamento:(events.get(order.id)||[]).map(e=>day(e.at)+' · '+e.label+(e.note?': '+e.note:'')),
      nota_fiscal:invoice?{numero:invoice.number,...(order.token?{pdf:invoiceUrl(order.token)}:{})}:'Ainda não emitida'}:{}),
    ...(alive?{pdf_do_pedido:pdfUrl(order.token),pagina_do_pedido:pageUrl(order.token),
      // Cancelado ou estornado não tem documento.
      ...(sendPdf&&!['canceled','refunded','chargeback'].includes(order.state)?pdfFile(order.token,order.request_number):{})}:{})};
}

// ------------------------------------------------------------------ equipe
// Só as colunas usadas: a lista inteira de cadastros pesaria na cota do banco.
const CLIENT_COLUMNS="c.id,c.data->>'trade_name' AS trade_name,c.data->>'legal_name' AS legal_name,"+
  "c.data->>'document' AS document,c.data->>'phone' AS phone,c.data->>'city' AS city,"+
  "c.data->>'allow_boleto' AS allow_boleto,c.data->>'payment_terms' AS payment_terms,"+
  "c.data->>'last_order_at' AS last_order_at,c.data->>'order_count' AS order_count,"+
  "c.data->>'historical_revenue' AS revenue";
async function teamClients(){
  const {rows}=await checkoutDb().query('SELECT '+CLIENT_COLUMNS+',p.last_at,p.orders,p.cents '+
    'FROM everclean_private.catalog_clients c LEFT JOIN ('+
    'SELECT customer_id,max(coalesce(paid_at,released_at)) AS last_at,count(*)::int AS orders,sum(amount_cents)::bigint AS cents '+
    'FROM everclean_private.checkout_orders o WHERE '+operationalSql('o')+' GROUP BY customer_id) p ON p.customer_id=c.id');
  return rows.map(r=>{
    // Data sem hora (backup do Bling): meio-dia, para não cair no dia anterior.
    const imported=String(r.last_order_at||'');
    const last=Math.max(Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(imported)?imported+'T12:00:00Z':imported)||0,Date.parse(r.last_at||'')||0);
    return {id:String(r.id),nome:nameOf(r),documento:String(r.document||'').replace(/\D/g,''),telefone:r.phone||'',cidade:text(r.city,60),
      boleto:r.allow_boleto==='true'?boletoTerms({allow_boleto:true,payment_terms:r.payment_terms}).days:0,
      parado:last?Math.floor((Date.now()-last)/86400000):null,ultima:last?day(new Date(last).toISOString()):null,
      compras:Math.max(Number(r.order_count)||0,Number(r.orders)||0),total:Math.max(Number(r.revenue)||0,Number(r.cents||0)/100),
      busca:plain([r.trade_name,r.legal_name,r.city].join(' '))};
  });
}
async function buscarClientes(call){
  const query=text(call.dados?.busca,120),words=plain(query).split(/[^a-z0-9]+/).filter(w=>w.length>1);
  const digits=query.replace(/\D/g,''),phone=phoneKeys(query)[0];
  if(!words.length&&!digits)throw say('Informe o nome, CNPJ ou telefone do cliente.');
  const list=(await teamClients()).filter(c=>digits.length>=6&&(c.documento.includes(digits)||(phone&&phoneKeys(c.telefone).includes(phone)))||
    words.length&&words.every(w=>c.busca.includes(w)));
  if(!list.length)return {clientes:[],aviso:'Nenhum cliente com esse nome. Tente só uma parte.'};
  return {clientes:list.slice(0,10).map(c=>({id:c.id,nome:c.nome,cidade:c.cidade||null,
    pagamento:c.boleto?'Boleto '+c.boleto+' dias liberado':'À vista (boleto não liberado)',
    ultima_compra:c.ultima?c.ultima+' (há '+c.parado+' dias)':'sem registro'})),
    ...(list.length>10?{aviso:'Há '+list.length+' parecidos. Peça mais detalhe.'}:{})};
}
async function boletosVencidos(){
  const {rows}=await checkoutDb().query(
    "SELECT o.request_number,o.amount_cents,o.payment_due_date::text AS due,c.data->>'trade_name' AS trade_name,"+
    "c.data->>'legal_name' AS legal_name,c.data->>'phone' AS phone FROM everclean_private.checkout_orders o "+
    'LEFT JOIN everclean_private.catalog_clients c ON c.id=o.customer_id '+
    "WHERE o.payment_method='boleto' AND o.state='payment_pending' AND o.payment_due_date<$1::date "+
    'ORDER BY o.payment_due_date LIMIT 60',[today()]);
  return {quantidade:rows.length,total:cents(rows.reduce((t,r)=>t+Number(r.amount_cents),0)),
    boletos:rows.slice(0,30).map(r=>({cliente:nameOf(r),telefone:r.phone||null,pedido:'EC-'+r.request_number,valor:cents(r.amount_cents),
      venceu:day(r.due),dias_de_atraso:daysBetween(r.due,today())})),
    aviso:'Só boletos dos pedidos feitos pela plataforma. Os lançados direto no Bling não aparecem aqui.'};
}
async function clientesParaRecompra(call){
  const min=Math.min(365,Math.max(7,Math.round(Number(call.dados?.dias_sem_comprar))||30));
  const list=(await teamClients()).filter(c=>c.compras>=2&&c.parado!==null&&c.parado>=min&&c.parado<=Math.max(180,min+90))
    .sort((a,b)=>b.total-a.total);
  return {quantidade:list.length,clientes:list.slice(0,15).map(c=>({id:c.id,nome:c.nome,telefone:c.telefone||null,
    ultima_compra:c.ultima,ha_dias:c.parado,compras:c.compras,total_comprado:money(c.total)}))};
}
async function resumoDoDia(){
  const month=today().slice(0,7)+'-01',zone="AT TIME ZONE 'America/Campo_Grande'";
  const op=operationalSql('o'),when='(coalesce(o.paid_at,o.released_at) '+zone+')::date';
  const db=checkoutDb();
  const [orders,requests]=await Promise.all([
    db.query('SELECT count(*) FILTER (WHERE '+op+' AND '+when+'=$1::date)::int AS hoje,'+
      'coalesce(sum(o.amount_cents) FILTER (WHERE '+op+' AND '+when+'=$1::date),0)::bigint AS hoje_cents,'+
      'count(*) FILTER (WHERE '+op+' AND '+when+'>=$2::date)::int AS mes,'+
      'coalesce(sum(o.amount_cents) FILTER (WHERE '+op+' AND '+when+'>=$2::date),0)::bigint AS mes_cents,'+
      "count(*) FILTER (WHERE o.state='payment_pending' AND o.released_at IS NULL)::int AS aguardando,"+
      "coalesce(sum(o.amount_cents) FILTER (WHERE o.state='payment_pending' AND o.released_at IS NULL),0)::bigint AS aguardando_cents,"+
      'count(*) FILTER (WHERE '+op+" AND coalesce(f.stage,'received')<>'delivered')::int AS entregar,"+
      "count(*) FILTER (WHERE o.state='payment_pending' AND o.payment_method='boleto' AND o.payment_due_date<$1::date)::int AS vencidos "+
      'FROM everclean_private.checkout_orders o LEFT JOIN everclean_private.order_fulfillment f ON f.checkout_order_id=o.id',[today(),month]),
    db.query("SELECT request_number,customer_name,amount_cents,created_at FROM everclean_private.customer_portal_order_requests "+
      "WHERE status IN ('received','in_review') ORDER BY created_at DESC LIMIT 10")]);
  const o=orders.rows[0];
  return {data:day(today()),vendas_hoje:o.hoje+' ('+cents(o.hoje_cents)+')',vendas_do_mes:o.mes+' ('+cents(o.mes_cents)+')',
    aguardando_pagamento:o.aguardando+' ('+cents(o.aguardando_cents)+')',para_separar_ou_entregar:o.entregar,boletos_vencidos:o.vencidos,
    solicitacoes_para_analisar:requests.rows.map(r=>({solicitacao:r.request_number,cliente:text(r.customer_name,120),
      valor:cents(r.amount_cents),data:day(r.created_at)})),painel:SITE_URL+'/admin'};
}

// ---------------------------------------------------------------- contrato
// `descricao` é o que a IA lê para decidir quando usar cada uma.
const TOOLS=[
  {nome:'meu_cadastro',quem:'todos',grava:false,run:meuCadastro,campos:obj({cliente:CLIENTE}),
    descricao:'Diz se este telefone é de um cliente da Ever Clean, para qual empresa, formas de pagamento liberadas, pedido mínimo e regra de entrega. Use no começo da conversa, antes de falar de preço, prazo ou pedido.'},
  {nome:'buscar_produtos',quem:'todos',grava:false,run:buscarProdutos,campos:obj({busca:STR('Nome, tipo, marca ou código. Exemplo: papel toalha. Vazio mostra os mais vendidos.')}),
    descricao:'Procura no catálogo e devolve código, preço e disponibilidade. Use para cada produto citado, inclusive os lidos em foto, lista ou áudio, e antes de falar de qualquer preço. O código daqui é o que vai no pedido.'},
  {nome:'ultimo_pedido',quem:'todos',grava:false,run:ultimoPedido,campos:obj({cliente:CLIENTE}),
    descricao:'Mostra a última compra do cliente com preços de hoje, pronta para repetir, e as três anteriores. Use quando ele falar em repor, "o de sempre", "igual ao último", ou para saber o que ele costuma comprar.'},
  {nome:'sugestoes',quem:'todos',grava:false,run:sugestoes,campos:obj({cliente:CLIENTE,codigos_no_pedido:{type:'array',maxItems:50,items:{type:'string'},description:'Códigos que já estão no pedido em montagem'}}),
    descricao:'Produtos que valem a pena oferecer: hora de repor, compra sempre e não está no pedido, mais vendidos do que ele já usa. Use uma vez, antes de fechar, e ofereça no máximo dois, dizendo o motivo.'},
  {nome:'montar_pedido',quem:'todos',grava:false,run:montarPedido,campos:obj({cliente:CLIENTE,itens:ITENS},['itens']),
    descricao:'Calcula o orçamento com itens, subtotais, total, entrega e formas de pagamento, sem registrar nada. Use sempre antes de enviar_pedido e a cada mudança de item ou quantidade. Nunca some valores por conta própria.'},
  {nome:'enviar_pedido',quem:'todos',grava:true,run:enviarPedido,campos:obj({cliente:CLIENTE,itens:ITENS,observacoes:STR('Observações da pessoa, como horário ou local de entrega'),
    confirmado:{type:'boolean',description:'true só se a pessoa viu itens e total e disse que pode fechar'},
    autorizar_encomenda:{type:'boolean',description:'Só para a equipe: libera item sob encomenda sem nova análise'}},['itens','confirmado']),
    descricao:'Registra o pedido na Ever Clean e manda o PDF dele na conversa. Devolve o número e a página do pedido. Só use depois que a pessoa aprovar os itens e o total de montar_pedido. Ainda não gera cobrança.'},
  {nome:'gerar_pagamento',quem:'todos',grava:true,run:gerarPagamento,campos:obj({cliente:CLIENTE,pedido:PEDIDO,
    forma:{type:'string',enum:['pix','cartao','boleto'],description:'Forma escolhida pela pessoa'},
    nota_fiscal:{type:'boolean',description:'true se ela pediu nota fiscal'},
    confirmado:{type:'boolean',description:'true só se a pessoa escolheu a forma e concordou com o valor'}},['forma','confirmado']),
    descricao:'Gera o PIX, o boleto ou o link de cartão de um pedido já enviado, ou troca a forma de pagamento de um pedido ainda não pago. Boleto só para cliente liberado. Não cria cobrança duplicada: pode chamar de novo para recuperar o pagamento.'},
  {nome:'ver_pedidos',quem:'todos',grava:false,run:verPedidos,campos:obj({cliente:CLIENTE}),
    descricao:'Lista os pedidos recentes do cliente, com valor, pagamento e entrega. Use quando ele perguntar dos pedidos sem dizer qual.'},
  {nome:'acompanhar_pedido',quem:'todos',grava:false,run:acompanharPedido,campos:obj({cliente:CLIENTE,pedido:PEDIDO,
    enviar_pdf:{type:'boolean',description:'true só quando a pessoa pedir o PDF do pedido agora. Ele vai como documento na conversa.'}}),
    descricao:'Situação completa de um pedido: pagamento, separação, entrega, recados da equipe, nota fiscal e PDF. Use para "cadê meu pedido", segunda via do PDF, nota fiscal ou confirmação de pagamento.'},
  {nome:'buscar_clientes',quem:'equipe',grava:false,run:buscarClientes,campos:obj({busca:STR('Parte do nome, CNPJ, CPF ou telefone')},['busca']),
    descricao:'Acha o cadastro de um cliente e devolve o id usado nas outras ferramentas. Use quando a equipe pedir orçamento, pedido, histórico ou situação de um cliente. Se houver mais de um parecido, pergunte qual.'},
  {nome:'boletos_vencidos',quem:'equipe',grava:false,run:boletosVencidos,campos:obj(),
    descricao:'Clientes inadimplentes: boletos vencidos e não pagos, com valor, dias de atraso e telefone. Use quando a equipe perguntar quem está devendo.'},
  {nome:'clientes_para_recompra',quem:'equipe',grava:false,run:clientesParaRecompra,campos:obj({dias_sem_comprar:{type:'integer',minimum:7,maximum:365,description:'Mínimo de dias sem comprar. Padrão 30.'}}),
    descricao:'Clientes que compravam e pararam, dos que mais gastaram para os que menos gastaram. Use quando a equipe quiser saber para quem ligar ou oferecer reposição.'},
  {nome:'resumo_do_dia',quem:'equipe',grava:false,run:resumoDoDia,campos:obj(),
    descricao:'Números da loja: vendas de hoje e do mês, pedidos aguardando pagamento, para entregar, boletos vencidos e solicitações para analisar.'},
];
export const describeTools=()=>TOOLS.map(({run,...tool})=>tool);

export async function useTool(input){
  const tool=TOOLS.find(t=>t.nome===input.ferramenta);
  if(!tool)return {erro:'Ferramenta desconhecida.'};
  if(!['cliente','equipe'].includes(input.quem)||(tool.quem!=='todos'&&tool.quem!==input.quem))
    return {erro:'Esta consulta não está disponível nesta conversa.'};
  if(input.teste&&tool.grava)return {ok:true,teste:'Teste: nada foi gravado.'};
  const digits=String(input.contato?.telefone||'').replace(/\D/g,'');
  const call={dados:input.dados&&typeof input.dados==='object'&&!Array.isArray(input.dados)?input.dados:{},quem:input.quem,
    telefone:/^\d{10,15}$/.test(digits)?digits:null,conversa:text(input.conversa,100)};
  try{return await tool.run(call);}
  catch(error){
    const status=Number(error?.status);
    if(error?.friendly||(status>=400&&status<500))return {erro:text(error.message,400),...(error.extra||{})};
    console.warn('Atende:',tool.nome,String(error?.message||'erro').slice(0,140));
    return {erro:'O sistema da Ever Clean não respondeu agora. Diga que não conseguiu consultar e chame a equipe.',falhou:true};
  }
}
