import crypto from 'node:crypto';
import {getStore} from '@netlify/blobs';
import {blingAccessToken,getJson,setJson} from './everclean-bling.mjs';
import {readProducts,updateProducts} from './catalog-store.mjs';

// Fotos dos produtos vindas do Bling.
//
// Para cada produto do catálogo vinculado ao Bling e SEM imagem, lê o cadastro
// do produto no Bling (GET /produtos/{id}), baixa a primeira foto e guarda uma
// cópia própria (o link das fotos internas do Bling expira). O catálogo passa a
// usar /.netlify/functions/product-image?id=…; uma foto escolhida no admin
// nunca é substituída.

const API='https://api.bling.com.br/Api/v3';
const STORE='everclean-product-images';
const ATTEMPTS='integrations/bling/image-attempts';
const STATUS='integrations/bling/image-sync-status';
const MAX_BYTES=3*1024*1024;
const PAUSE=380;
const RETRY_DAYS=7;
const TYPES={'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif'};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const images=()=>getStore({name:STORE,consistency:'strong'});
export const productImagePath=(id,version)=>
  '/.netlify/functions/product-image?id='+encodeURIComponent(id)+'&v='+version;

// Primeira foto do cadastro: externa (link fixo) ou interna (link temporário).
export function firstBlingImage(product){
  const media=product?.midia?.imagens||{};
  const list=[...(Array.isArray(media.externas)?media.externas:[]),
    ...(Array.isArray(media.internas)?media.internas:[])];
  for(const item of list){
    const link=String(item?.link||'').trim();
    if(/^https:\/\/[^\s]+$/i.test(link))return link;
  }
  const direct=String(product?.imagemURL||'').trim();
  return /^https:\/\/[^\s]+$/i.test(direct)?direct:'';
}

async function blingProduct(id,token){
  const response=await fetch(API+'/produtos/'+id,{
    headers:{Authorization:'Bearer '+token,Accept:'application/json','enable-jwt':'1'},
    signal:AbortSignal.timeout(10000)
  });
  if(response.status===429)throw Object.assign(Error('Limite de requisições do Bling.'),{stop:true});
  if(response.status===401||response.status===403)
    throw Object.assign(Error('Bling sem permissão para ler o cadastro dos produtos (HTTP '+response.status+').'),{stop:true});
  if(response.status===404)return null;
  if(!response.ok)throw Error('Bling HTTP '+response.status);
  const json=await response.json().catch(()=>null);
  return json?.data||null;
}

export async function downloadImage(link,fetchImpl=fetch){
  const response=await fetchImpl(link,{redirect:'follow',signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw Error('Foto indisponível (HTTP '+response.status+').');
  const type=String(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
  if(!TYPES[type])throw Error('Arquivo não é uma foto ('+(type||'sem tipo')+').');
  const declared=Number(response.headers.get('content-length')||0);
  if(declared>MAX_BYTES)throw Error('Foto maior que 3 MB.');
  const bytes=new Uint8Array(await response.arrayBuffer());
  if(!bytes.length||bytes.length>MAX_BYTES)throw Error('Foto vazia ou maior que 3 MB.');
  return {bytes,type};
}

export async function getProductImage(id){
  const key='p/'+String(id||'').replace(/[^a-zA-Z0-9_-]/g,'');
  if(key==='p/')return null;
  const found=await images().getWithMetadata(key,{type:'arrayBuffer'});
  if(!found?.data)return null;
  return {bytes:found.data,type:found.metadata?.type||'image/jpeg'};
}

export async function getImageSyncStatus(){
  const [status,products]=await Promise.all([getJson(STATUS,null),readProducts()]);
  const list=Array.isArray(products)?products:[];
  return {...(status||{}),
    without_image:list.filter(p=>!String(p?.image_url||'').trim()).length,
    linked_without_image:list.filter(p=>!String(p?.image_url||'').trim()&&
      /^\d+$/.test(String(p?.bling_product_id||''))).length,
    from_bling:list.filter(p=>p?.image_source==='bling').length};
}

// Processa até `limit` produtos por vez (a rotina agendada e o botão do admin
// chamam de novo até acabar). Um produto sem foto no Bling só é consultado de
// novo depois de 7 dias.
export async function syncBlingImages({limit=10,budgetMs=18000,force=false}={}){
  const start=Date.now();
  const token=await blingAccessToken();
  if(!token)return {ok:false,message:'Bling não conectado.'};
  const attempts=(await getJson(ATTEMPTS,{}))||{};
  const retryAfter=Date.now()-RETRY_DAYS*86400000;
  const products=(await readProducts())||[];
  const candidates=products.filter(p=>!String(p?.image_url||'').trim()&&
    /^\d+$/.test(String(p?.bling_product_id||''))&&
    (force||!attempts[p.id]||Date.parse(attempts[p.id].at)<retryAfter));
  let saved=0,none=0,failed=0,checked=0,stopReason='';
  const found=new Map();
  for(const product of candidates.slice(0,limit)){
    if(Date.now()-start>budgetMs)break;
    checked++;
    await sleep(PAUSE);
    try{
      const detail=await blingProduct(product.bling_product_id,token);
      const link=firstBlingImage(detail);
      if(!link){none++;attempts[product.id]={at:new Date().toISOString(),result:'sem_foto'};continue;}
      const {bytes,type}=await downloadImage(link);
      const version=crypto.createHash('sha256').update(bytes).digest('hex').slice(0,10);
      await images().set('p/'+product.id,bytes,{metadata:{type,sku:String(product.sku||''),version,
        bling_product_id:String(product.bling_product_id),saved_at:new Date().toISOString()}});
      found.set(String(product.id),productImagePath(product.id,version));
      attempts[product.id]={at:new Date().toISOString(),result:'ok'};
      saved++;
    }catch(error){
      if(error?.stop){stopReason=error.message;break;}
      failed++;
      attempts[product.id]={at:new Date().toISOString(),result:'erro',
        message:String(error?.message||'erro').slice(0,120)};
    }
  }
  let applied=0;
  if(found.size){
    // Só grava onde a foto continua vazia: uma escolhida no admin enquanto
    // isto rodava é preservada.
    await updateProducts(latest=>{
      if(!Array.isArray(latest))return undefined;
      applied=0;
      const now=new Date().toISOString();
      const next=latest.map(p=>{
        const url=found.get(String(p.id));
        if(!url||String(p.image_url||'').trim())return p;
        applied++;
        return {...p,image_url:url,image_source:'bling',updated_at:now};
      });
      return applied?next:undefined;
    });
  }
  await setJson(ATTEMPTS,attempts);
  const remaining=Math.max(0,candidates.length-checked);
  const record={last_run_at:new Date().toISOString(),checked,saved:applied,none,failed,
    remaining,last_error:stopReason||null};
  await setJson(STATUS,record);
  return {ok:!stopReason,...record,
    message:stopReason||(applied+' fotos trazidas do Bling; '+none+' produtos sem foto no Bling'+
      (failed?'; '+failed+' com erro':'')+(remaining?'; faltam '+remaining+' para conferir':'')+'.')};
}
