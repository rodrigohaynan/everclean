import {runBlingStockSync} from '../shared/bling-stock-sync.mjs';
import {syncBlingImages} from '../shared/bling-product-media.mjs';

// Executa somente pelo agendador do Netlify, nunca via URL pública.
// Cron em UTC: a cada meia hora, inclusive fora do horário comercial.
export const config={schedule:'*/30 * * * *'};

export default async function handler(){
  const result=await runBlingStockSync({source:'scheduled'});
  if(!result.ok)console.error('Ever Clean: sincronização automática falhou:',result.message);
  // Fotos: alguns produtos sem imagem por ciclo, no tempo que sobrar.
  if(result.ok&&!result.skipped){
    try{
      const media=await syncBlingImages({limit:8,budgetMs:12000});
      console.info('Ever Clean Bling images',{saved:media.saved,none:media.none,remaining:media.remaining,error:media.last_error});
    }catch(error){console.error('Ever Clean Bling images:',String(error?.message||'erro').slice(0,150));}
  }
  return Response.json({ok:result.ok,result:result.last_result||null,
    checked:result.updated_count||0,changed:result.changed_count||0,
    message:result.message});
}
