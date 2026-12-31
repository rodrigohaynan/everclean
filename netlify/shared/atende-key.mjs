import crypto from 'node:crypto';
import {getJson,setJson} from './everclean-bling.mjs';

// Chave da ligação com o Cotidiana Atende (WhatsApp). O Atende assina cada
// chamada com ela; aqui só conferimos. A chave é colada pelo admin em
// /admin/atende e guardada cifrada no Netlify Blobs, como as do Bling.
// A variável privada ATENDE_CHAVE, se existir, tem preferência.

const RECORD='integrations/atende/chave';
const MAX_AGE_SECONDS=300;
export const validAtendeKey=value=>/^[a-f0-9]{64}$/i.test(String(value||'').trim());

function sealKey(){
  const secret=String(process.env.BLING_CLIENT_SECRET||'');
  if(!secret)throw Object.assign(Error('Configuração privada ausente para guardar a chave.'),{status:503});
  return crypto.createHash('sha256').update('everclean-atende-chave-v1:').update(secret).digest();
}
export async function saveAtendeKey(value){
  const text=String(value||'').trim();
  if(!validAtendeKey(text))
    throw Object.assign(Error('Chave inválida. Copie a chave inteira no Cotidiana Atende (64 letras e números).'),{status:400});
  const iv=crypto.randomBytes(12);
  const cipher=crypto.createCipheriv('aes-256-gcm',sealKey(),iv);
  const data=Buffer.concat([cipher.update(text,'utf8'),cipher.final()]);
  const saved_at=new Date().toISOString();
  await setJson(RECORD,{version:1,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),
    data:data.toString('base64'),saved_at,active:true});
  return {saved_at};
}
export const removeAtendeKey=()=>setJson(RECORD,{version:1,active:false,removed_at:new Date().toISOString()});

export async function readAtendeKey(){
  const fromEnv=String(process.env.ATENDE_CHAVE||'').trim();
  if(fromEnv)return {key:fromEnv,source:'variavel',saved_at:null};
  const record=await getJson(RECORD,null);
  if(!record?.active||!record.iv||!record.tag||!record.data)return null;
  const decipher=crypto.createDecipheriv('aes-256-gcm',sealKey(),Buffer.from(record.iv,'base64'));
  decipher.setAuthTag(Buffer.from(record.tag,'base64'));
  const key=Buffer.concat([decipher.update(Buffer.from(record.data,'base64')),decipher.final()]).toString('utf8');
  return {key,source:'painel',saved_at:record.saved_at||null};
}

export const signAtende=(key,moment,body)=>
  'sha256='+crypto.createHmac('sha256',key).update(moment+'.'+body).digest('hex');

// Assinatura obrigatória: HMAC de "momento.corpo", com no máximo 5 minutos.
export function verifyAtende(key,headers,body,now=Date.now()){
  const moment=String(headers.get('x-atende-momento')||'');
  if(!/^\d{9,11}$/.test(moment)||Math.abs(now/1000-Number(moment))>MAX_AGE_SECONDS)return false;
  const expected=Buffer.from(signAtende(key,moment,body));
  const received=Buffer.from(String(headers.get('x-atende-assinatura')||''));
  return expected.length===received.length&&crypto.timingSafeEqual(expected,received);
}
