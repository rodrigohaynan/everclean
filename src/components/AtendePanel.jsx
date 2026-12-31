import React from 'react';
import {Copy,RefreshCw,Save,ShieldCheck,XCircle} from 'lucide-react';
import {toast} from 'sonner';
import {getTestToken} from '../lib/testApi.js';

// /admin/atende: liga a assistente do WhatsApp (Cotidiana Atende) à loja.
const LABELS={meu_cadastro:'Reconhecer o cliente',buscar_produtos:'Consultar produtos e preços',ultimo_pedido:'Repetir o último pedido',
  sugestoes:'Sugerir produtos',montar_pedido:'Montar orçamento',enviar_pedido:'Enviar pedido e PDF',gerar_pagamento:'Gerar PIX, boleto ou cartão',
  ver_pedidos:'Listar pedidos',acompanhar_pedido:'Acompanhar entrega e nota fiscal',buscar_clientes:'Achar um cliente',
  boletos_vencidos:'Boletos vencidos',clientes_para_recompra:'Clientes para recompra',resumo_do_dia:'Resumo do dia',apresentar:'Teste da ligação'};
const when=v=>v?new Intl.DateTimeFormat('pt-BR',{dateStyle:'short',timeStyle:'short',timeZone:'America/Campo_Grande'}).format(new Date(v)):'—';

async function api(action,extra={}){
  const response=await fetch('/.netlify/functions/atende-admin',{method:'POST',
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+getTestToken()},body:JSON.stringify({action,...extra})});
  const data=await response.json().catch(()=>null);
  if(!response.ok||!data?.ok)throw Error(data?.message||'Não foi possível concluir.');
  return data;
}

export default function AtendePanel(){
  const [data,setData]=React.useState(null);
  const [error,setError]=React.useState('');
  const [key,setKey]=React.useState('');
  const [busy,setBusy]=React.useState('');
  const [confirmOff,setConfirmOff]=React.useState(false);
  const load=React.useCallback(async()=>{
    setBusy('load');setError('');
    try{setData(await api('status'));}catch(e){setError(e.message);}finally{setBusy('');}
  },[]);
  React.useEffect(()=>{void load();},[load]);
  async function run(name,action,extra){
    setBusy(name);setError('');
    try{const r=await api(action,extra);toast.success(r.message);setKey('');setConfirmOff(false);await load();}
    catch(e){setError(e.message);setBusy('');}
  }
  const calls=data?.calls||[],tested=calls.find(c=>c.ferramenta==='apresentar');
  const status=!data?null:!data.configured?['orange','Falta a chave']:tested||calls.length?['green','Ligado']:['orange','Falta testar no Atende'];
  const group=(title,who)=><div><strong>{title}</strong><ul>{(data?.tools||[]).filter(t=>who==='equipe'?t.quem==='equipe':t.quem!=='equipe')
    .map(t=><li key={t.nome}>{LABELS[t.nome]||t.nome}</li>)}</ul></div>;
  return <>
    <section className="hero"><div><span className="eyebrow">WhatsApp</span><h1>Assistente no WhatsApp</h1>
      <p>Liga o Cotidiana Atende à loja: o cliente pede, paga e acompanha pela conversa.</p></div>
      <button className="btn btn-white" onClick={load} disabled={!!busy}><RefreshCw size={16}/>Atualizar</button></section>
    {error&&<p className="form-error" role="alert">{error}</p>}
    {!data&&!error&&<div className="panel"><div className="empty">Carregando…</div></div>}
    {data&&<>
      <section className="panel"><div className="panel-head"><h2>Ligação com o Cotidiana Atende</h2><span className={'badge '+status[0]}>{status[1]}</span></div>
        <ol className="atende-steps">
          <li><strong>No Cotidiana Atende</strong>, abra <b>Assistente › Sistema</b> e cole este endereço:
            <div className="atende-copy"><code>{data.url}</code><button type="button" className="btn btn-soft btn-sm" onClick={async()=>{
              try{await navigator.clipboard.writeText(data.url);toast.success('Endereço copiado');}catch{toast.error('Selecione e copie o endereço.');}}}><Copy size={14}/>Copiar</button></div></li>
          <li>Ele mostra uma <strong>chave, uma vez só</strong>. Copie e cole aqui:
            {data.source==='variavel'?<p className="muted">A chave está definida nas variáveis privadas do Netlify (ATENDE_CHAVE).</p>:
            <form className="atende-copy" onSubmit={e=>{e.preventDefault();void run('save','save_key',{key:key.trim()});}}>
              <input type="password" autoComplete="off" aria-label="Chave do Cotidiana Atende" value={key} onChange={e=>setKey(e.target.value)}
                placeholder={data.configured?'Chave salva. Cole outra para trocar':'Cole a chave'}/>
              <button className="btn btn-primary btn-sm" disabled={!key.trim()||!!busy}><Save size={14}/>{busy==='save'?'Salvando…':'Salvar'}</button></form>}
            {data.configured&&data.saved_at&&<p className="muted">Salva em {when(data.saved_at)}.</p>}</li>
          <li>De volta ao Atende, toque em <strong>Testar ligação</strong>.{tested&&<p className="muted"><ShieldCheck size={13}/> Último teste recebido em {when(tested.at)}.</p>}</li>
        </ol>
        {data.configured&&data.source==='painel'&&<div className="atende-off">{confirmOff?<>
          <span>A assistente deixa de consultar a loja. Desligar?</span>
          <button className="btn btn-danger btn-sm" disabled={!!busy} onClick={()=>run('off','remove_key')}>Sim, desligar</button>
          <button className="btn btn-white btn-sm" onClick={()=>setConfirmOff(false)}>Cancelar</button></>:
          <button className="btn btn-white btn-sm" onClick={()=>setConfirmOff(true)}><XCircle size={14}/>Desligar ligação</button>}</div>}
      </section>
      <section className="panel"><div className="panel-head"><h2>O que a assistente faz</h2></div>
        <div className="atende-tools">{group('Com o cliente','todos')}{group('Só com você e a equipe','equipe')}</div>
        <p className="muted atende-note">O cliente é reconhecido pelo WhatsApp do cadastro e só vê os próprios pedidos. Quem compra por outro número entra em
          Clientes › Editar › Outros WhatsApps. Quem é da equipe é definido no Cotidiana Atende.</p></section>
      <section className="panel"><div className="panel-head"><h2>Últimas consultas</h2></div>
        {calls.length?<div className="dash-list">{calls.slice(0,20).map((c,i)=><div className="dash-row" key={c.at+i}>
          <div className="dash-row-main"><strong>{LABELS[c.ferramenta]||c.ferramenta}</strong>
            <span className="muted">{when(c.at)}{c.quem?' · '+(c.quem==='equipe'?'Equipe':'Cliente'):''}{c.final?' · final '+c.final:''}{c.teste?' · teste':''}</span></div>
          <span className={'badge '+(c.falhou?'red':c.ok?'green':'orange')}>{c.falhou?'Falhou':c.ok?'Respondida':'Não atendida'}</span></div>)}</div>:
          <div className="empty dash-empty">Nenhuma consulta ainda.</div>}</section>
    </>}
  </>;
}
