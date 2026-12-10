import test, {mock} from 'node:test';
import assert from 'node:assert/strict';

const json = new Map();
mock.module('../netlify/shared/everclean-bling.mjs', {namedExports: {
  blingAccessToken: async () => 'tok',
  getJson: async (k, d) => json.has(k) ? structuredClone(json.get(k)) : d,
  setJson: async (k, v) => { json.set(k, structuredClone(v)); },
}});
const {firstBlingImage, downloadImage, syncBlingImages, getProductImage} = await import('../netlify/shared/bling-product-media.mjs');
const {applyBlingPrices, runBlingStockSync} = await import('../netlify/shared/bling-stock-sync.mjs');
const {readProducts, replaceCatalog} = await import('../netlify/shared/catalog-store.mjs');
const writeProducts = items => replaceCatalog('products', items);

const png = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
const respond = (status, body, headers = {}) => new Response(body, {status, headers});

test('primeira foto: externa antes da interna; sem foto, vazio', () => {
  assert.equal(firstBlingImage({midia: {imagens: {externas: [{link: 'https://x/a.jpg'}], internas: [{link: 'https://s3/b.jpg'}]}}}), 'https://x/a.jpg');
  assert.equal(firstBlingImage({midia: {imagens: {internas: [{link: 'https://s3/b.jpg'}]}}}), 'https://s3/b.jpg');
  assert.equal(firstBlingImage({imagemURL: 'http://inseguro/a.jpg'}), '');
  assert.equal(firstBlingImage({}), '');
});

test('download recusa o que não é foto', async () => {
  await assert.rejects(downloadImage('https://x', async () => respond(200, 'oi', {'content-type': 'text/html'})), /não é uma foto/);
  const ok = await downloadImage('https://x', async () => respond(200, png, {'content-type': 'image/png'}));
  assert.equal(ok.type, 'image/png');
});

test('fotos do Bling só entram em produto sem foto, e preços só mudam quando o admin confirma', async () => {
  await writeProducts([
    {id: 'p1', sku: 'A1', name: 'Com foto', bling_product_id: '11', image_url: 'https://i.postimg.cc/x.png', base_price: 10, stock_quantity: 1},
    {id: 'p2', sku: 'B2', name: 'Sem foto', bling_product_id: '22', image_url: '', base_price: 20, stock_quantity: 1},
    {id: 'p3', sku: 'C3', name: 'Sem foto no Bling', bling_product_id: '33', image_url: '', base_price: 5, stock_quantity: 1},
  ]);
  const calls = [];
  globalThis.fetch = async (url) => {
    url = String(url); calls.push(url);
    if (url.endsWith('/produtos/22')) return respond(200, JSON.stringify({data: {midia: {imagens: {internas: [{link: 'https://s3.bling/foto.png?sig=1'}]}}}}), {'content-type': 'application/json'});
    if (url.endsWith('/produtos/33')) return respond(200, JSON.stringify({data: {midia: {imagens: {}}}}), {'content-type': 'application/json'});
    if (url.startsWith('https://s3.bling/')) return respond(200, png, {'content-type': 'image/png'});
    if (url.includes('/produtos?pagina=1')) return respond(200, JSON.stringify({data: [
      {id: 11, codigo: 'A1', preco: 12.5}, {id: 22, codigo: 'B2', preco: 20}, {id: 33, codigo: 'C3', preco: 6}]}), {'content-type': 'application/json'});
    if (url.includes('/estoques/saldos')) return respond(200, JSON.stringify({data: [
      {produto: {id: 11}, saldoVirtualTotal: 3}, {produto: {id: 22}, saldoVirtualTotal: 4}, {produto: {id: 33}, saldoVirtualTotal: 0}]}), {'content-type': 'application/json'});
    return respond(404, '');
  };
  const media = await syncBlingImages({limit: 10, budgetMs: 20000});
  assert.equal(media.saved, 1); assert.equal(media.none, 1);
  assert.ok(!calls.some(u => u.endsWith('/produtos/11')), 'produto com foto não é consultado');
  let list = await readProducts();
  assert.equal(list.find(p => p.id === 'p1').image_url, 'https://i.postimg.cc/x.png');
  assert.match(list.find(p => p.id === 'p2').image_url, /^\/\.netlify\/functions\/product-image\?id=p2&v=[0-9a-f]{10}$/);
  assert.equal(list.find(p => p.id === 'p3').image_url, '');
  assert.equal((await getProductImage('p2')).type, 'image/png');
  // Sem foto no Bling: não consulta de novo na próxima rodada.
  calls.length = 0;
  await syncBlingImages({limit: 10, budgetMs: 20000});
  assert.ok(!calls.some(u => u.endsWith('/produtos/33')));

  const sync = await runBlingStockSync({source: 'manual'});
  assert.equal(sync.ok, true, sync.message);
  assert.equal(sync.price_diff_count, 2);
  list = await readProducts();
  assert.equal(list.find(p => p.id === 'p1').base_price, 10, 'sincronização não muda preço');
  // Editado no admin depois da conferência: mantém.
  await writeProducts(list.map(p => p.id === 'p3' ? {...p, base_price: 7} : p));
  const applied = await applyBlingPrices(['p1', 'p3']);
  assert.equal(applied.applied, 1); assert.equal(applied.kept, 1);
  list = await readProducts();
  assert.equal(list.find(p => p.id === 'p1').base_price, 12.5);
  assert.equal(list.find(p => p.id === 'p3').base_price, 7);
});
