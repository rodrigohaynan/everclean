import crypto from 'node:crypto';
import {getStore} from '@netlify/blobs';
import {checkoutDb, databaseConfigured} from './everclean-transactional-checkout.mjs';
import {updateJson} from './blob-update.mjs';
import {externalizeProductImages,isInlineImage} from './product-image-store.mjs';

// Produtos e clientes no PostgreSQL (schema everclean_private).
//
// Cada registro é uma linha com o objeto completo em JSONB, no mesmo formato
// que o código sempre usou; a ordem da lista é guardada em `position`.
// Gravações são transacionais e serializadas por coleção (advisory lock), então
// duas operações simultâneas nunca apagam uma à outra.
//
// Carga inicial: no primeiro acesso a coleção é copiada do Netlify Blobs uma
// única vez (registrado em catalog_meta). Depois de cada gravação a lista
// completa também é copiada para o Blobs, para que a versão anterior do site
// continue funcionando se for preciso voltar.
//
// Sem EVERCLEAN_DATABASE_URL (desenvolvimento local), usa o Blobs como antes.

const COLLECTIONS = {
  products: {table: 'everclean_private.catalog_products', blobKey: 'data/products', lock: 7311001},
  clients: {table: 'everclean_private.catalog_clients', blobKey: 'data/clients', lock: 7311002},
};
const STORE_NAME = 'everclean-test';
const blobs = () => getStore({name: STORE_NAME, consistency: 'strong'});

let testDb = null;
// Somente para testes automatizados.
export function __setCatalogTestDb(db) { testDb = db; }

const db = () => testDb || checkoutDb();
const usingDatabase = () => Boolean(testDb) || databaseConfigured();

function spec(name) {
  const value = COLLECTIONS[name];
  if (!value) throw Error('Coleção inválida: ' + name);
  return value;
}

// Garante ID único e texto em cada registro antes de gravar no banco.
export function normalizeRecords(list, name = 'registro') {
  if (!Array.isArray(list)) throw Error(`Lista de ${name} inválida.`);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    let id = String(item.id ?? '').trim();
    if (!id) {
      id = 'sem-id-' + crypto.createHash('sha256').update(JSON.stringify(item)).digest('hex').slice(0, 16);
      console.warn(`Catálogo: ${name} sem ID recebeu ${id}.`);
    }
    if (id.length > 300) throw Error(`ID de ${name} muito longo.`);
    let unique = id, n = 2;
    while (seen.has(unique)) unique = `${id}~dup-${n++}`;
    if (unique !== id) console.warn(`Catálogo: ${name} com ID repetido (${id}) gravado como ${unique}.`);
    seen.add(unique);
    out.push(unique === item.id ? item : {...item, id: unique});
  }
  return out;
}

async function seedIfNeeded(client, name) {
  const {table, blobKey, lock} = spec(name);
  const seeded = await client.query('SELECT 1 FROM everclean_private.catalog_meta WHERE collection=$1', [name]);
  if (seeded.rowCount) return false;
  await client.query('SELECT pg_advisory_xact_lock($1)', [lock]);
  const again = await client.query('SELECT 1 FROM everclean_private.catalog_meta WHERE collection=$1', [name]);
  if (again.rowCount) return false;
  const source = await blobs().get(blobKey, {type: 'json', consistency: 'strong'});
  const items = normalizeRecords(Array.isArray(source) ? source : [], name);
  await writeRows(client, table, [], items);
  await client.query(
    'INSERT INTO everclean_private.catalog_meta (collection, seeded_from, seeded_count) VALUES ($1,$2,$3)',
    [name, source === null ? 'vazio' : 'netlify-blobs', items.length]);
  console.log(`Catálogo: ${items.length} ${name} copiados do Blobs para o PostgreSQL.`);
  return true;
}

async function readRows(client, table) {
  const result = await client.query(`SELECT data FROM ${table} ORDER BY position, id`);
  return result.rows.map(row => row.data);
}

// Grava só o que mudou: remove os que saíram, insere/atualiza o resto.
async function writeRows(client, table, previous, next) {
  const before = new Map(previous.map((item, index) => [String(item.id), {json: JSON.stringify(item), index}]));
  const nextIds = new Set(next.map(item => String(item.id)));
  const removed = [...before.keys()].filter(id => !nextIds.has(id));
  if (removed.length) await client.query(`DELETE FROM ${table} WHERE id = ANY($1::text[])`, [removed]);
  const changed = [];
  next.forEach((item, index) => {
    const old = before.get(String(item.id));
    const json = JSON.stringify(item);
    if (!old || old.json !== json || old.index !== index) changed.push({id: String(item.id), index, json});
  });
  for (let i = 0; i < changed.length; i += 200) {
    const chunk = changed.slice(i, i + 200);
    await client.query(
      `INSERT INTO ${table} (id, position, data, updated_at)
       SELECT x.id, x.position, x.data, now()
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, position integer, data jsonb)
       ON CONFLICT (id) DO UPDATE SET position = EXCLUDED.position, data = EXCLUDED.data, updated_at = now()`,
      [JSON.stringify(chunk.map(c => ({id: c.id, position: c.index, data: JSON.parse(c.json)})))]);
  }
  return {removed: removed.length, written: changed.length};
}

async function mirrorToBlobs(name, items) {
  try {
    await blobs().setJSON(spec(name).blobKey, items);
  } catch (error) {
    console.warn(`Catálogo: cópia de ${name} para o Blobs falhou`, String(error?.message || '').slice(0, 120));
  }
}

export async function readCatalog(name) {
  const {table, blobKey} = spec(name);
  if (!usingDatabase()) {
    const value = await blobs().get(blobKey, {type: 'json', consistency: 'strong'});
    return Array.isArray(value) ? value : [];
  }
  const client = await db().connect();
  try {
    const meta = await client.query('SELECT 1 FROM everclean_private.catalog_meta WHERE collection=$1', [name]);
    if (!meta.rowCount) {
      await client.query('BEGIN');
      try {
        await seedIfNeeded(client, name);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
    }
    return await readRows(client, table);
  } finally {
    client.release();
  }
}

export const readProducts = () => readCatalog('products');
export const readClients = () => readCatalog('clients');

// Lê só os registros pedidos (economia do banco: ler a lista inteira de
// clientes para achar um só transfere todos os cadastros a cada acesso).
export async function readCatalogByIds(name, ids) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : [ids])
    .map(id => String(id ?? '').trim()).filter(Boolean))];
  if (!wanted.length) return [];
  if (!usingDatabase()) {
    const set = new Set(wanted);
    return (await readCatalog(name)).filter(item => set.has(String(item?.id)));
  }
  const {table} = spec(name);
  const meta = await db().query('SELECT 1 FROM everclean_private.catalog_meta WHERE collection=$1', [name]);
  // Coleção ainda não copiada do Blobs: a leitura completa faz a carga inicial.
  if (!meta.rowCount) {
    const set = new Set(wanted);
    return (await readCatalog(name)).filter(item => set.has(String(item?.id)));
  }
  const result = await db().query(`SELECT data FROM ${table} WHERE id = ANY($1::text[]) ORDER BY position, id`, [wanted]);
  return result.rows.map(row => row.data);
}
export const readClientById = async id => (await readCatalogByIds('clients', [id]))[0] || null;

// Telefones de um texto livre ("(67) 99999-1000 / 3333-4444"), no formato
// DDD + 8 últimos dígitos: o WhatsApp pode entregar o celular sem o nono dígito.
// Sem DDD não dá para confirmar de quem é: fica de fora.
export function phoneKeys(text) {
  return [...new Set(String(text ?? '').split(/[,;/|\n]|\s+(?:ou|e)\s+/i).map(part => {
    let digits = part.replace(/\D/g, '').replace(/^0+/, '');
    if (digits.length >= 12 && digits.startsWith('55')) digits = digits.slice(2);
    return digits.length === 10 || digits.length === 11 ? digits.slice(0, 2) + digits.slice(-8) : '';
  }).filter(Boolean))];
}
// Clientes cadastrados com este telefone (principal ou "outros WhatsApps").
export async function readClientsByPhone(phone) {
  const [wanted] = phoneKeys(phone);
  if (!wanted) return [];
  const matches = client => client && client.active !== false &&
    [...phoneKeys(client.phone), ...phoneKeys(client.extra_phones)].includes(wanted);
  if (!usingDatabase()) return (await readCatalog('clients')).filter(matches);
  const {table} = spec('clients');
  // O banco faz a peneira pelos 8 últimos dígitos; o DDD é conferido aqui.
  const result = await db().query(
    `SELECT data FROM ${table} WHERE position($1 in regexp_replace(` +
    `coalesce(data->>'phone','') || '|' || coalesce(data->>'extra_phones',''), '[^0-9|,;/]', '', 'g')) > 0 ` +
    'ORDER BY position, id LIMIT 40', [wanted.slice(-8)]);
  return result.rows.map(row => row.data).filter(matches);
}

// Leitura completa reaproveitada por alguns segundos dentro da mesma execução
// (rotinas agendadas que conferem vários pedidos seguidos). Nunca usada em
// telas: preço e estoque mostrados ao cliente são sempre lidos na hora.
const recent = new Map();
export async function readCatalogRecent(name, maxAgeMs = 60000) {
  const hit = recent.get(name);
  if (hit && Date.now() - hit.at < maxAgeMs) return structuredClone(hit.value);
  const value = await readCatalog(name);
  recent.set(name, {at: Date.now(), value});
  return structuredClone(value);
}

// Altera a coleção numa transação. `mutate` recebe a lista atual e devolve a
// nova lista, ou `undefined` para não gravar. Retorna {written, value}.
export async function updateCatalog(name, mutate) {
  const {table, blobKey, lock} = spec(name);
  if (!usingDatabase()) return updateJson(blobKey, [], mutate);
  const client = await db().connect();
  let result;
  try {
    await client.query('BEGIN');
    await seedIfNeeded(client, name);
    await client.query('SELECT pg_advisory_xact_lock($1)', [lock]);
    const current = await readRows(client, table);
    let next = await mutate(structuredClone(current));
    // Fotos antigas ainda gravadas em texto: a primeira gravação de produtos
    // (de qualquer origem, inclusive a rotina de estoque) as move para o Blobs.
    if (next === undefined && name === 'products' && current.some(p => isInlineImage(p?.image_url))) next = current;
    if (next === undefined) {
      await client.query('COMMIT');
      return {written: false, value: current};
    }
    // Fotos em texto vão para o Blobs: o cadastro guarda só o endereço.
    const items = normalizeRecords(name === 'products' ? await externalizeProductImages(next) : next, name);
    await writeRows(client, table, current, items);
    await client.query('UPDATE everclean_private.catalog_meta SET updated_at=now() WHERE collection=$1', [name]);
    await client.query('COMMIT');
    result = {written: true, value: items};
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  recent.delete(name);
  await mirrorToBlobs(name, result.value);
  return result;
}

export const updateProducts = mutate => updateCatalog('products', mutate);
export const updateClients = mutate => updateCatalog('clients', mutate);

// Substitui a coleção inteira (usado apenas na criação de dados de exemplo).
export const replaceCatalog = (name, items) => updateCatalog(name, () => items);
