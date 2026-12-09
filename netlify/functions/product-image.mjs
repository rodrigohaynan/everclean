import {getProductImage} from '../shared/bling-product-media.mjs';

// Foto de produto guardada pelo catálogo (cópia da foto do Bling).
// Pública como as fotos do catálogo; o parâmetro v muda quando a foto muda.
export default async function handler(request){
  if(request.method!=='GET'&&request.method!=='HEAD')return new Response('Método não permitido.',{status:405});
  const id=new URL(request.url).searchParams.get('id')||'';
  if(!/^[a-zA-Z0-9_-]{1,80}$/.test(id))return new Response('Foto não encontrada.',{status:404});
  try{
    const image=await getProductImage(id);
    if(!image)return new Response('Foto não encontrada.',{status:404});
    return new Response(request.method==='HEAD'?null:image.bytes,{status:200,headers:{
      'Content-Type':image.type,
      'Cache-Control':'public, max-age=86400, immutable',
      'X-Content-Type-Options':'nosniff'}});
  }catch(error){
    console.error('Ever Clean product image:',String(error?.message||'erro').slice(0,120));
    return new Response('Foto indisponível.',{status:500});
  }
}
