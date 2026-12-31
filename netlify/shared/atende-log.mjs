import {getJson} from './everclean-bling.mjs';
import {updateJson} from './blob-update.mjs';

// Últimas chamadas da assistente, para o painel mostrar se a ligação funciona.
// Sem conteúdo de conversa e só com o final do telefone.
const KEY='atende/chamadas',KEEP=40;
export async function recordCall({ferramenta,quem,ok,falhou=false,teste=false,ms,telefone}){
  const digits=String(telefone||'').replace(/\D/g,'');
  const entry={at:new Date().toISOString(),ferramenta,quem,ok:Boolean(ok),falhou:Boolean(falhou),teste:Boolean(teste),
    ms:Math.round(Number(ms)||0),final:digits?digits.slice(-4):null};
  try{await updateJson(KEY,{items:[]},current=>({items:[entry,...(current?.items||[])].slice(0,KEEP)}));}
  catch(error){console.warn('Atende: registro não gravado',String(error?.message||'').slice(0,80));}
}
export const readCalls=async()=>(await getJson(KEY,{items:[]}))?.items||[];
