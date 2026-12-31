import test from 'node:test';
import assert from 'node:assert/strict';
import {businessHours,pickDelay,shouldRunSchedule,finishSchedule,wakeSchedule,MINUTE} from '../netlify/shared/schedule-gate.mjs';
import {externalizeProductImages,isInlineImage,decodeInlineImage} from '../netlify/shared/product-image-store.mjs';
import {__setCatalogTestDb,readCatalogByIds,readClientById,readCatalogRecent,updateProducts,readProducts} from '../netlify/shared/catalog-store.mjs';
import {strictSsl} from '../netlify/shared/everclean-transactional-checkout.mjs';
import {getProductImage} from '../netlify/shared/bling-product-media.mjs';

// Banco falso: só as consultas que o catalog-store usa.
function fakeDb(tables){
  const log=[];
  const run=async(sql,params=[])=>{
    log.push(sql);
    if(/FROM everclean_private.catalog_meta/.test(sql))return {rowCount:1,rows:[{}]};
    const table=(/everclean_private\.(catalog_\w+)/.exec(sql)||[])[1];
    if(/^SELECT data FROM/.test(sql)&&/id = ANY/.test(sql)){
      const ids=new Set(params[0]);
      const rows=(tables[table]||[]).filter(r=>ids.has(r.id));
      return {rowCount:rows.length,rows:rows.map(r=>({data:structuredClone(r.data)}))};
    }
    if(/^SELECT data FROM/.test(sql)){
      const rows=[...(tables[table]||[])].sort((a,b)=>a.position-b.position);
      return {rowCount:rows.length,rows:rows.map(r=>({data:structuredClone(r.data)}))};
    }
    if(/^INSERT INTO/.test(sql)){
      for(const row of JSON.parse(params[0])){
        const list=tables[table]||(tables[table]=[]);
        const i=list.findIndex(r=>r.id===row.id);
        const value={id:row.id,position:row.position,data:row.data};
        if(i>=0)list[i]=value;else list.push(value);
      }
      return {rowCount:1,rows:[]};
    }
    if(/^DELETE FROM/.test(sql)){
      const ids=new Set(params[0]);
      tables[table]=(tables[table]||[]).filter(r=>!ids.has(r.id));
      return {rowCount:1,rows:[]};
    }
    return {rowCount:0,rows:[]};
  };
  return {log,query:run,connect:async()=>({query:run,release(){}})};
}
const tiny='data:image/webp;base64,'+Buffer.from('foto-de-teste').toString('base64');

test('horário comercial de Campo Grande (UTC-4), segunda a sábado',()=>{
  assert.equal(businessHours(Date.parse('2027-01-04T13:00:00Z')),true);   // seg 9h
  assert.equal(businessHours(Date.parse('2027-01-04T09:30:00Z')),false);  // seg 5h30
  assert.equal(businessHours(Date.parse('2027-01-05T01:30:00Z')),false);  // seg 21h30
  assert.equal(businessHours(Date.parse('2027-01-03T15:00:00Z')),false);  // domingo
  assert.equal(pickDelay({busy:1,quiet:2},Date.parse('2027-01-04T13:00:00Z')),1);
});

test('rotina só volta ao banco na hora marcada ou quando é acordada',async()=>{
  const name='teste-'+Math.random();
  assert.equal((await shouldRunSchedule(name)).run,true,'primeira vez roda');
  const started=Date.now();
  await finishSchedule(name,{startedAt:started,delayMs:30*MINUTE});
  assert.equal((await shouldRunSchedule(name,{now:started+10*MINUTE})).run,false);
  assert.equal((await shouldRunSchedule(name,{now:started+30*MINUTE})).run,true,'intervalo vencido');
  await new Promise(r=>setTimeout(r,5));
  await wakeSchedule(name);
  const woke=await shouldRunSchedule(name,{now:started+MINUTE});
  assert.deepEqual([woke.run,woke.reason],[true,'aviso']);
});

test('aviso durante a execução não se perde',async()=>{
  const name='teste-'+Math.random();
  const started=Date.now();
  await new Promise(r=>setTimeout(r,5));
  await wakeSchedule(name);                // chegou enquanto rodava
  await finishSchedule(name,{startedAt:started,delayMs:30*MINUTE});
  assert.equal((await shouldRunSchedule(name,{now:started+MINUTE})).run,true);
});

test('sem Blobs a rotina roda (nunca deixa de processar)',async()=>{
  const r=await shouldRunSchedule('x',{read:async()=>{throw Error('fora')}});
  assert.equal(r.run,true);
});

test('foto em texto vai para o Blobs e o produto guarda só o endereço',async()=>{
  assert.equal(isInlineImage(tiny),true);
  assert.equal(isInlineImage('https://x/a.png'),false);
  const out=await externalizeProductImages([
    {id:'a',image_url:tiny},{id:'b',image_url:'https://x/a.png'},{id:'c',image_url:tiny}]);
  const {key}=decodeInlineImage(tiny);
  assert.match(out[0].image_url,/^\/\.netlify\/functions\/product-image\?id=u[0-9a-f]{24}&v=/);
  assert.equal(out[0].image_url,out[2].image_url,'mesma foto, mesmo arquivo');
  assert.equal(out[0].image_source,'admin');
  assert.equal(out[1].image_url,'https://x/a.png');
  const saved=await getProductImage(key);
  assert.equal(Buffer.from(saved.bytes).toString(),'foto-de-teste');
  assert.equal(saved.type,'image/webp');
});

test('se o Blobs falhar, a foto continua no cadastro',async()=>{
  const failing={set:async()=>{throw Error('fora')}};
  const out=await externalizeProductImages([{id:'a',image_url:tiny}],{store:failing});
  assert.equal(out[0].image_url,tiny);
});

test('lê só o cliente pedido, sem transferir a lista inteira',async()=>{
  const db=fakeDb({catalog_clients:[{id:'1',position:0,data:{id:'1',name:'A'}},{id:'2',position:1,data:{id:'2',name:'B'}}]});
  __setCatalogTestDb(db);
  try{
    assert.deepEqual(await readClientById('2'),{id:'2',name:'B'});
    assert.equal(await readClientById('9'),null);
    assert.deepEqual((await readCatalogByIds('clients',['1','2','1'])).map(c=>c.id),['1','2']);
    assert.ok(db.log.every(sql=>!/^SELECT data FROM everclean_private.catalog_clients ORDER BY/.test(sql)));
  }finally{__setCatalogTestDb(null)}
});

test('fotos antigas em texto migram na primeira gravação de produtos',async()=>{
  const tables={catalog_products:[
    {id:'p1',position:0,data:{id:'p1',name:'Com foto em texto',image_url:tiny}},
    {id:'p2',position:1,data:{id:'p2',name:'Sem foto',image_url:''}}]};
  __setCatalogTestDb(fakeDb(tables));
  try{
    // A rotina não mudou nada (devolve undefined), mas a foto migra mesmo assim.
    await updateProducts(()=>undefined);
    const list=await readProducts();
    assert.match(list[0].image_url,/product-image\?id=u/);
    assert.equal(list[1].image_url,'');
    assert.ok(!JSON.stringify(tables).includes('base64'),'nada de foto em texto no banco');
  }finally{__setCatalogTestDb(null)}
});

test('leitura reaproveitada some depois de uma gravação',async()=>{
  const tables={catalog_products:[{id:'p1',position:0,data:{id:'p1',base_price:10}}]};
  __setCatalogTestDb(fakeDb(tables));
  try{
    assert.equal((await readCatalogRecent('products'))[0].base_price,10);
    await updateProducts(list=>list.map(p=>({...p,base_price:12})));
    assert.equal((await readCatalogRecent('products'))[0].base_price,12);
  }finally{__setCatalogTestDb(null)}
});

test('SSL: mesma verificação completa, sem o aviso do pg',()=>{
  assert.equal(strictSsl('postgresql://u:p@h/db?sslmode=require&channel_binding=require'),
    'postgresql://u:p@h/db?sslmode=verify-full&channel_binding=require');
  assert.equal(strictSsl('postgresql://u:p@h/db?x=1&sslmode=prefer'),'postgresql://u:p@h/db?x=1&sslmode=verify-full');
  assert.equal(strictSsl('postgresql://u:p@h/db'),'postgresql://u:p@h/db');
});

