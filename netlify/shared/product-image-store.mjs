import crypto from 'node:crypto';
import {getStore} from '@netlify/blobs';

// Fotos enviadas pelo admin chegam como texto (data:image/webp;base64,…) e
// eram gravadas DENTRO do cadastro do produto. Cada leitura da lista de
// produtos transferia todas as fotos do banco, o que estourou a cota mensal
// do plano gratuito. Agora a foto vai para o Netlify Blobs (mesmo lugar das
// fotos do Bling) e o produto guarda só o endereço curto.

const STORE='everclean-product-images';
const MAX_BYTES=3*1024*1024;
const DATA_URL=/^data:(image\/(?:png|jpeg|webp|gif));base64,([a-zA-Z0-9+/=]+)$/i;

export const isInlineImage=value=>DATA_URL.test(String(value||''));
export const uploadedImagePath=key=>'/.netlify/functions/product-image?id='+key+'&v='+key.slice(1,11);

export function decodeInlineImage(value){
  const match=DATA_URL.exec(String(value||''));
  if(!match)return null;
  const bytes=Buffer.from(match[2],'base64');
  if(!bytes.length||bytes.length>MAX_BYTES)return null;
  const digest=crypto.createHash('sha256').update(bytes).digest('hex');
  // Mesmo conteúdo => mesma chave: reenviar a mesma foto não duplica arquivos.
  return {bytes,type:match[1].toLowerCase(),key:'u'+digest.slice(0,24)};
}

// Devolve a lista com as fotos em texto trocadas pelo endereço da cópia.
// Se o Blobs falhar, o produto mantém a foto como estava (nunca perde a foto).
export async function externalizeProductImages(list,{store=null}={}){
  if(!Array.isArray(list)||!list.some(p=>isInlineImage(p?.image_url)))return list;
  const target=store||getStore({name:STORE,consistency:'strong'});
  const saved=new Map();
  const out=[];
  for(const product of list){
    if(!product||!isInlineImage(product.image_url)){out.push(product);continue;}
    const image=decodeInlineImage(product.image_url);
    if(!image){out.push(product);continue;}
    try{
      if(!saved.has(image.key)){
        await target.set('p/'+image.key,image.bytes,{metadata:{type:image.type,
          source:'admin',sku:String(product.sku||''),saved_at:new Date().toISOString()}});
        saved.set(image.key,true);
      }
      out.push({...product,image_url:uploadedImagePath(image.key),image_source:'admin'});
    }catch(error){
      console.warn('Ever Clean: foto do produto mantida no cadastro',String(product.id||''),
        String(error?.message||'').slice(0,80));
      out.push(product);
    }
  }
  return out;
}
