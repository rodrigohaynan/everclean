import {getJson,setJson} from './everclean-bling.mjs';

// Rotinas agendadas que só acordam o banco quando há trabalho.
//
// O plano gratuito do Neon tem limite mensal de tempo ligado e de dados
// transferidos. Uma rotina que consulta o banco a cada 5 minutos o mantém
// ligado 24 h por dia. Aqui cada rotina guarda no Netlify Blobs (que não usa o
// banco) quando deve rodar de novo; ela só consulta o banco se:
//   - chegou a hora marcada (next_at), ou
//   - algo "acordou" a rotina depois da última execução (wake), por exemplo
//     um pagamento confirmado ou um pedido enviado ao Bling.
// Se o Blobs falhar, a rotina roda (nunca deixa de processar por isso).

const ZONE='America/Campo_Grande';
const key=name=>'schedule/'+name;
const wakeKey=name=>'schedule/'+name+'/wake';

export const MINUTE=60000;

// Horário comercial em Campo Grande: segunda a sábado, das 6h às 21h.
export function businessHours(now=Date.now()){
  const parts=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:ZONE,
    hour:'2-digit',hourCycle:'h23',weekday:'short'}).formatToParts(new Date(now))
    .map(p=>[p.type,p.value]));
  const hour=Number(parts.hour);
  return parts.weekday!=='Sun'&&hour>=6&&hour<21;
}

// Intervalo até a próxima execução: `busy` em horário comercial, `quiet` fora.
export const pickDelay=({busy,quiet},now=Date.now())=>businessHours(now)?busy:quiet;

export async function wakeSchedule(name){
  try{await setJson(wakeKey(name),{at:new Date().toISOString()})}
  catch(error){console.warn('Ever Clean agenda: aviso não registrado',name,String(error?.message||'').slice(0,80))}
}

export async function shouldRunSchedule(name,{now=Date.now(),read=getJson}={}){
  let state=null,wake=null;
  try{[state,wake]=await Promise.all([read(key(name),null),read(wakeKey(name),null)])}
  catch{return {run:true,reason:'sem_agenda'}}
  if(!state?.started_at)return {run:true,reason:'primeira'};
  const woke=Date.parse(wake?.at||'')>Date.parse(state.started_at);
  if(woke)return {run:true,reason:'aviso'};
  const next=Date.parse(state.next_at||'');
  if(!Number.isFinite(next)||now>=next)return {run:true,reason:'horario'};
  return {run:false,reason:'aguardando',next_at:state.next_at};
}

// `startedAt` é o início da execução: um aviso que chegue durante a execução
// fica mais novo que ela e faz a próxima rodada consultar o banco.
export async function finishSchedule(name,{startedAt,delayMs,summary=null,write=setJson}){
  const record={started_at:new Date(startedAt).toISOString(),
    finished_at:new Date().toISOString(),
    // Um minuto de folga: o agendador dispara no minuto cheio e a execução
    // anterior começou alguns segundos depois dele.
    next_at:new Date(startedAt+Math.max(0,delayMs-MINUTE)).toISOString(),summary};
  try{await write(key(name),record)}
  catch(error){console.warn('Ever Clean agenda: próxima execução não registrada',name,String(error?.message||'').slice(0,80))}
  return record;
}
