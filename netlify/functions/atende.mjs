import {readAtendeKey,verifyAtende} from '../shared/atende-key.mjs';
import {describeTools,useTool} from '../shared/atende-tools.mjs';
import {recordCall} from '../shared/atende-log.mjs';

// Conector do Cotidiana Atende: a assistente do WhatsApp consulta e registra
// pedidos por aqui. Toda chamada é assinada (HMAC) com a chave da ligação.
export const config={path:'/api/atende'};

const MAX_BODY=60000;
const reply=(data,status=200)=>Response.json(data,{status,headers:{
  'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'}});

export default async function handler(request,context){
  if(request.method!=='POST')return reply({erro:'Use POST.'},405);
  if(Number(request.headers.get('content-length')||0)>MAX_BODY)return reply({erro:'Pedido grande demais.'},413);
  const body=await request.text();
  if(body.length>MAX_BODY)return reply({erro:'Pedido grande demais.'},413);
  let saved=null;
  try{saved=await readAtendeKey();}
  catch(error){
    console.warn('Atende: chave indisponível',String(error?.message||'').slice(0,80));
    return reply({erro:'Ligação indisponível.'},503);
  }
  // Nada do corpo é lido antes de conferir a assinatura.
  if(!saved||!verifyAtende(saved.key,request.headers,body))return reply({erro:'Não autorizado.'},401);
  let input;
  try{input=JSON.parse(body);}catch{return reply({erro:'JSON inválido.'},400);}
  const started=Date.now();
  let answer,entry;
  if(input?.acao==='apresentar'){
    answer={nome:'Pedidos Ever Clean',ferramentas:describeTools()};
    entry={ferramenta:'apresentar',quem:null,ok:true};
  }else if(input?.acao==='usar'){
    answer=await useTool({...input,ferramenta:String(input.ferramenta||'')});
    entry={ferramenta:String(input.ferramenta||'').slice(0,40),quem:input.quem==='equipe'?'equipe':'cliente',
      teste:input.teste===true,ok:!answer?.erro,falhou:answer?.falhou===true};
  }else return reply({erro:'Ação desconhecida.'},400);
  if(answer?.falhou)delete answer.falhou;
  const work=recordCall({...entry,ms:Date.now()-started,telefone:input?.contato?.telefone});
  if(typeof context?.waitUntil==='function')context.waitUntil(work);else await work;
  return reply(answer);
}
