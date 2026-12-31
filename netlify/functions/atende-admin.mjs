import legacy from '../shared/admin-api/index.mjs';
import {json,requireSecureAdmin} from '../shared/everclean-bling.mjs';
import {readAtendeKey,saveAtendeKey,removeAtendeKey} from '../shared/atende-key.mjs';
import {describeTools} from '../shared/atende-tools.mjs';
import {readCalls} from '../shared/atende-log.mjs';
import {SITE_URL} from '../../src/lib/site.js';

// Tela /admin/atende: endereço do conector, chave e últimas chamadas.
export default async function handler(request,context){
  if(request.method!=='POST')return json({ok:false,message:'Método não permitido.'},405);
  const access=await requireSecureAdmin(request,legacy,context);
  if(!access.ok)return access.response;
  const body=await request.json().catch(()=>null);
  try{
    if(body?.action==='status'){
      const [key,calls]=await Promise.all([readAtendeKey().catch(()=>null),readCalls().catch(()=>[])]);
      return json({ok:true,url:SITE_URL+'/api/atende',configured:Boolean(key),source:key?.source||null,
        saved_at:key?.saved_at||null,calls,tools:describeTools().map(t=>({nome:t.nome,quem:t.quem,grava:t.grava,descricao:t.descricao}))});
    }
    if(body?.action==='save_key'){
      const saved=await saveAtendeKey(body.key);
      return json({ok:true,...saved,message:'Chave salva. Agora toque em "Testar ligação" no Cotidiana Atende.'});
    }
    if(body?.action==='remove_key'){
      await removeAtendeKey();
      return json({ok:true,message:'Ligação desligada. A assistente deixa de consultar a Ever Clean.'});
    }
    return json({ok:false,message:'Ação não permitida.'},403);
  }catch(error){
    const status=Number(error?.status);
    return json({ok:false,message:status>=400&&status<600?String(error.message).slice(0,200):'Não foi possível concluir.'},
      status>=400&&status<600?status:502);
  }
}
