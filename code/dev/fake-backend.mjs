// 本地联调夹具：内存版 DB/Storage，跑真实 routes.mjs，无需云端凭据。
// 仅用于开发验证，不打包、不上线。查询 API 与平台注入 SDK 对齐。
const clone = v => JSON.parse(JSON.stringify(v));

class Query {
  constructor(store, table) {
    this.store = store; this.table = table; this.op = 'select';
    this.filters = []; this.orders = []; this.limitN = null;
    this.payload = null; this.onConflict = null; this.single = false;
  }
  select() { return this; }
  eq(k, v) { this.filters.push([k, v]); return this; }
  order(col, opt = {}) { this.orders.push([col, opt.ascending !== false]); return this; }
  limit(n) { this.limitN = n; return this; }
  insert(obj) { this.op = 'insert'; this.payload = obj; return this; }
  insertIfAbsent(obj, opt = {}) { this.op = 'insertIfAbsent'; this.payload = obj; this.onConflict = opt.onConflict; return this; }
  update(obj) { this.op = 'update'; this.payload = obj; return this; }
  delete() { this.op = 'delete'; return this; }
  maybeSingle() { this.single = true; return this; }
  match(row) { return this.filters.every(([k, v]) => row[k] === v); }
  rows() { return this.store.get(this.table) || []; }
  exec() {
    if (!this.store.has(this.table)) this.store.set(this.table, []);
    const all = this.store.get(this.table);
    if (this.op === 'insert' || this.op === 'insertIfAbsent') {
      const items = Array.isArray(this.payload) ? this.payload : [this.payload];
      if (this.op === 'insertIfAbsent' && this.onConflict) {
        const keys = this.onConflict.split(',');
        const exists = all.some(r => items.some(it => keys.every(k => r[k] === it[k] && it[k] != null)));
        if (exists) return { data: [], error: null };
      }
      const out = [];
      for (const it of items) {
        const row = clone(it);
        if (row.id === undefined && this.table !== 'pair_codes' && this.table !== 'app_config') row.id = crypto.randomUUID();
        if (row.created_at === undefined) row.created_at = new Date().toISOString();
        all.push(row); out.push(clone(row));
      }
      return { data: out, error: null };
    }
    if (this.op === 'update') {
      const out = [];
      for (const r of all) if (this.match(r)) { Object.assign(r, clone(this.payload)); out.push(clone(r)); }
      return { data: out, error: null };
    }
    if (this.op === 'delete') {
      const keep = [], removed = [];
      for (const r of all) (this.match(r) ? removed : keep).push(r);
      this.store.set(this.table, keep);
      return { data: removed.map(clone), error: null };
    }
    let data = all.filter(r => this.match(r)).map(clone);
    for (const [col, asc] of this.orders.reverse()) {
      data.sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0) * (asc ? 1 : -1));
    }
    if (this.limitN != null) data = data.slice(0, this.limitN);
    return { data: this.single ? (data[0] ?? null) : data, error: null };
  }
  then(resolve, reject) { try { resolve(this.exec()); } catch (e) { reject(e); } }
}

export function createFakeDatabase() {
  const store = new Map();
  return { from: table => new Query(store, table), _store: store };
}

export class BackendError extends Error {
  constructor(code, status = 400) { super(code); this.code = code; this.status = status; }
}

// 内存 Storage：签名 URL 指向本地 dev server 的 /dev-storage 端点。
export function createFakeStorage(origin) {
  const objects = new Map(); // path -> {bytes:Uint8Array, type}
  return {
    async createSignedUploadUrl(path) {
      const token = crypto.randomUUID();
      objects.set(`__token__${path}`, token);
      return { url: `${origin}/dev-storage/upload?path=${encodeURIComponent(path)}&token=${token}`, token, path };
    },
    async createSignedUrl(path, ttl) {
      return { url: `${origin}/dev-storage/file?path=${encodeURIComponent(path)}`, expiresIn: ttl };
    },
    async download(path) {
      const obj = objects.get(path);
      if (!obj) { const e = new Error('not found'); e.code = 'storage_object_not_found'; throw e; }
      return new Response(obj.bytes, { status: 200, headers: { 'content-type': obj.type } });
    },
    async remove(paths) {
      for (const p of paths) { objects.delete(p); objects.delete(`__token__${p}`); }
      return { data: paths, error: null };
    },
    _put(path, token, bytes, type) {
      if (objects.get(`__token__${path}`) !== token) return false;
      objects.set(path, { bytes, type }); return true;
    },
    _get(path) { return objects.get(path); },
  };
}

export function createSiteContext(request) {
  return { request, requestId: crypto.randomUUID() };
}
export function errorResponse(error, requestId) {
  const status = error instanceof BackendError ? error.status : 500;
  const code = error instanceof BackendError ? error.code : 'internal_error';
  return Response.json({ error: code, requestId }, { status });
}
export const requireUser = () => { throw new BackendError('unauthorized', 401); };