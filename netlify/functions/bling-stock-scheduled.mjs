import {runBlingStockSync} from '../shared/bling-stock-sync.mjs';
import {syncBlingImages} from '../shared/bling-product-media.mjs';

// Executa somente pelo agendador do Netlify, nunca via URL pública.
// Cron em UTC: de hora em hora, das 7h às 19h de Campo Grande (UTC-4), de
// segunda a sábado. Antes rodava a cada 30 min, 24 h por dia, e mantinha o
// banco ligado de madrugada sem necessidade.
export const config={schedule:'7 11-23 * * 1-6'};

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
