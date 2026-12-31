import test from 'node:test';
import assert from 'node:assert/strict';
import {signAtende,verifyAtende,validAtendeKey} from '../netlify/shared/atende-key.mjs';
import {describeTools,useTool,searchProducts,requestKey} from '../netlify/shared/atende-tools.mjs';
import {suggest} from '../netlify/shared/atende-history.mjs';
import {phoneKeys,__setCatalogTestDb} from '../netlify/shared/catalog-store.mjs';

const KEY='ab'.repeat(32),NOW=Date.parse('2027-01-04T13:00:00Z');
const headers=(moment,signature)=>new Headers({'x-atende-momento':String(moment),'x-atende-assinatura':signature});

test('assinatura: só passa com a chave certa, o corpo intacto e até 5 minutos',()=>{
  const m=NOW/1000,body='{"acao":"apresentar"}';
  assert.equal(verifyAtende(KEY,headers(m,signAtende(KEY,String(m),body)),body,NOW),true);
  assert.equal(verifyAtende(KEY,headers(m,signAtende(KEY,String(m),body)),body+' ',NOW),false);
  assert.equal(verifyAtende(KEY,headers(m,signAtende('cd'.repeat(32),String(m),body)),body,NOW),false);
  assert.equal(verifyAtende(KEY,headers(m-301,signAtende(KEY,String(m-301),body)),body,NOW),false);
  assert.equal(verifyAtende(KEY,new Headers(),body,NOW),false);
  assert.equal(validAtendeKey(KEY),true);assert.equal(validAtendeKey('abc'),false);
});

test('ferramentas seguem o contrato do Cotidiana Atende',()=>{
  const tools=describeTools();
  assert.ok(tools.length<=20);
  assert.equal(new Set(tools.map(t=>t.nome)).size,tools.length);
  for(const t of tools){
    assert.match(t.nome,/^[a-z][a-z0-9_]{2,40}$/);
    assert.ok(t.descricao.length>=10&&t.descricao.length<=1000,t.nome);
    assert.equal(t.campos.type,'object');
    assert.ok(JSON.stringify(t.campos).length<=6000);
    assert.equal(typeof t.grava,'boolean');assert.ok(['todos','cliente','equipe'].includes(t.quem));
    assert.equal('run' in t,false);
  }
  assert.deepEqual(tools.filter(t=>t.grava).map(t=>t.nome),['enviar_pedido','gerar_pagamento']);
});

test('cliente não usa ferramenta da equipe; teste não grava',async()=>{
  for(const nome of ['buscar_clientes','boletos_vencidos','clientes_para_recompra','resumo_do_dia'])
    assert.match((await useTool({ferramenta:nome,quem:'cliente',dados:{},contato:{telefone:'5567999991000'}})).erro,/não está disponível/);
  assert.ok((await useTool({ferramenta:'boletos_vencidos',quem:'dono',dados:{}})).erro);
  assert.equal((await useTool({ferramenta:'enviar_pedido',quem:'cliente',teste:true,dados:{}})).ok,true);
  assert.ok((await useTool({ferramenta:'nada',quem:'cliente'})).erro);
});

test('o cadastro vem do telefone, nunca do que a IA escreveu',async()=>{
  const clients=[{id:'1',trade_name:'Minha',phone:'(67) 99999-1000'},{id:'2',trade_name:'De outro',phone:'(67) 98888-2000'}];
  __setCatalogTestDb({query:async(sql,params)=>{
    const rows=/position\(/.test(sql)?clients.filter(c=>c.phone.replace(/\D/g,'').includes(params[0])):clients.filter(c=>params?.[0]?.includes?.(c.id));
    return {rowCount:rows.length,rows:rows.map(data=>({data}))};}});
  try{
    const seen=await useTool({ferramenta:'meu_cadastro',quem:'cliente',dados:{cliente:'2'},contato:{telefone:'556799991000'}});
    assert.deepEqual(seen.cadastros.map(c=>c.id),['1']);
    const unknown=await useTool({ferramenta:'meu_cadastro',quem:'cliente',dados:{cliente:'2'},contato:{telefone:null}});
    assert.equal(unknown.cadastrado,false);
  }finally{__setCatalogTestDb(null)}
});

test('telefone: com ou sem nono dígito, vários no mesmo campo, sem DDD não vale',()=>{
  assert.deepEqual(phoneKeys('5567999991000'),phoneKeys('556799991000'));
  assert.deepEqual(phoneKeys('(67) 99999-1000 / 67 3333-4444'),['6799991000','6733334444']);
  assert.deepEqual(phoneKeys('99999-1000'),[]);
  assert.notDeepEqual(phoneKeys('65999991000'),phoneKeys('67999991000'));
});

const P=[{id:'1',sku:'DET5',name:'Detergente Neutro 5L',category:'Químicos',availability:'pronta_entrega',sales_orders_count:1},
  {id:'2',sku:'PAP',name:'Papel Toalha Interfolha',category:'Descartáveis',availability:'pronta_entrega',sales_orders_count:9},
  {id:'3',sku:'ALC',name:'Álcool 70% 5L',category:'Químicos',availability:'pronta_entrega',sales_orders_count:5}];
test('busca ignora acento e plural e entende o código',()=>{
  assert.equal(searchProducts(P,'alcool')[0].sku,'ALC');
  assert.equal(searchProducts(P,'detergentes')[0].sku,'DET5');
  assert.equal(searchProducts(P,'pap')[0].sku,'PAP');
  assert.deepEqual(searchProducts(P,'cimento'),[]);
  assert.equal(searchProducts(P,'')[0].sku,'PAP');
});

test('sugestões: hora de repor primeiro, sem repetir o que já está no pedido',()=>{
  const orders=[{date:'2026-12-01',items:[{product_id:'1',sku:'DET5',quantity:4}]},{date:'2026-11-01',items:[{product_id:'',sku:'det5',quantity:2}]}];
  const found=suggest(orders,P,{today:'2026-12-31'});
  assert.equal(found[0].product.sku,'DET5');assert.equal(found[0].quantity,4);assert.match(found[0].reason,/30 dias/);
  assert.equal(found[1].product.sku,'ALC');
  assert.ok(!suggest(orders,P,{cart:['1'],today:'2026-12-31'}).some(s=>s.product.sku==='DET5'));
  assert.deepEqual(suggest([],P),[]);
});

test('mesmo pedido na mesma conversa gera a mesma identificação',()=>{
  const a=[{product_id:'1',quantity:2},{product_id:'2',quantity:1}];
  const key=requestKey('c','x',a,'','2026-12-31');
  assert.match(key,/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(key,requestKey('c','x',[...a].reverse(),'','2026-12-31'));
  assert.notEqual(key,requestKey('c','x',a,'','2027-01-01'));
  assert.notEqual(key,requestKey('outra','x',a,'','2026-12-31'));
});
