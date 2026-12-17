// test/helpers/mockSupabase.js
// Small in-memory stand-in for the parts of supabase-js the payment/paywall
// code uses. Not a full PostgREST implementation.

export function createMockSupabase({
  tables = {},
  users = [],                     // auth users: { id, email, identities?, user_metadata?, token? }
  missingTables = [],             // e.g. ['whop_webhook_events'] to simulate "migration not run"
  allowedTiers = ['free', 'member', 'pro', 'sharp'],
  uniqueKeys = { whop_webhook_events: 'webhook_id' },
} = {}) {
  const db = {};
  for (const [k, v] of Object.entries(tables)) db[k] = v.map(r => ({ ...r }));
  const calls = [];

  function err(code, message) { return { code, message }; }

  function matches(row, filters) {
    return filters.every(f => {
      const v = row[f.col];
      if (f.op === 'eq') return String(v) === String(f.val);
      if (f.op === 'is') return f.val === null ? v == null : v === f.val;
      if (f.op === 'ilike') return v != null && String(v).toLowerCase() === String(f.val).toLowerCase();
      if (f.op === 'or') return f.val.some(g => matches(row, [g]));
      return true;
    });
  }

  function builder(table) {
    const st = { table, op: 'select', filters: [], payload: null, limit: null, order: null };
    const b = {
      select() { if (st.op !== 'insert' && st.op !== 'update') st.op = 'select'; return b; },
      insert(p) { st.op = 'insert'; st.payload = p; return exec(); },
      update(p) { st.op = 'update'; st.payload = p; return b; },
      upsert(p) { st.op = 'upsert'; st.payload = p; return exec(); },
      eq(col, val) { st.filters.push({ op: 'eq', col, val }); return b; },
      is(col, val) { st.filters.push({ op: 'is', col, val }); return b; },
      ilike(col, val) { st.filters.push({ op: 'ilike', col, val }); return b; },
      or(expr) {
        const parts = expr.split(',').map(p => {
          const [col, op, ...rest] = p.split('.');
          return { op, col, val: rest.join('.').replace(/^"|"$/g, '') };
        });
        st.filters.push({ op: 'or', val: parts });
        return b;
      },
      order(col, { ascending = true } = {}) { st.order = { col, ascending }; return b; },
      limit(n) { st.limit = n; return b; },
      maybeSingle() { return exec('maybe'); },
      single() { return exec('single'); },
      then(res, rej) { return exec().then(res, rej); },
    };
    function exec(mode) {
      calls.push({ table, op: st.op, filters: st.filters.slice(), payload: st.payload });
      if (missingTables.includes(table)) return Promise.resolve({ data: null, error: err('42P01', 'relation "' + table + '" does not exist') });
      const rows = db[table] || (db[table] = []);
      if (st.op === 'insert') {
        const list = Array.isArray(st.payload) ? st.payload : [st.payload];
        const key = uniqueKeys[table];
        for (const r of list) {
          if (key && rows.some(x => x[key] === r[key])) return Promise.resolve({ data: null, error: err('23505', 'duplicate key') });
        }
        for (const r of list) rows.push({ id: rows.length + 1, received_at: new Date().toISOString(), created_at: new Date().toISOString(), ...r });
        return Promise.resolve({ data: null, error: null });
      }
      if (st.op === 'update') {
        if (table === 'profiles' && st.payload.tier && !allowedTiers.includes(st.payload.tier)) {
          return Promise.resolve({ data: null, error: err('23514', 'violates check constraint "profiles_tier_check"') });
        }
        const hit = rows.filter(r => matches(r, st.filters));
        for (const r of hit) Object.assign(r, st.payload);
        return Promise.resolve({ data: null, error: null });
      }
      if (st.op === 'upsert') { rows.push({ ...st.payload }); return Promise.resolve({ data: null, error: null }); }
      let out = rows.filter(r => matches(r, st.filters));
      if (st.order) {
        const { col, ascending } = st.order;
        out = out.slice().sort((a, b) => (a[col] > b[col] ? 1 : a[col] < b[col] ? -1 : 0) * (ascending ? 1 : -1));
      }
      if (st.limit != null) out = out.slice(0, st.limit);
      if (mode === 'maybe') return Promise.resolve({ data: out[0] ? { ...out[0] } : null, error: null });
      if (mode === 'single') return Promise.resolve(out[0] ? { data: { ...out[0] }, error: null } : { data: null, error: err('PGRST116', 'no rows') });
      return Promise.resolve({ data: out.map(r => ({ ...r })), error: null });
    }
    return b;
  }

  return {
    db, calls,
    from: (t) => builder(t),
    rpc: async () => ({ data: null, error: err('42883', 'no rpc in mock') }),
    auth: {
      async getUser(token) {
        const u = users.find(x => x.token === token);
        return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: 'invalid' } };
      },
      admin: {
        async listUsers({ page = 1, perPage = 200 } = {}) {
          return { data: { users: users.slice((page - 1) * perPage, page * perPage) }, error: null };
        },
      },
    },
  };
}

export function makeRes() {
  return {
    statusCode: 200, headers: {}, body: null, headersSent: false,
    setHeader(k, v) { this.headers[String(k).toLowerCase()] = v; },
    getHeader(k) { return this.headers[String(k).toLowerCase()]; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; this.headersSent = true; return this; },
    end() { this.headersSent = true; return this; },
  };
}

export function harness() {
  const all = [];
  let passed = 0, failed = 0;
  return {
    test: (name, fn) => all.push({ name, fn }),
    suite: (name) => all.push({ name, isSuite: true }),
    async run() {
      for (const t of all) {
        if (t.isSuite) { console.log('\n' + t.name); continue; }
        try { await t.fn(); console.log('  PASS  ' + t.name); passed++; }
        catch (e) { console.log('  FAIL  ' + t.name + '\n        ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n        ') : e)); failed++; }
      }
      console.log('\n' + passed + ' passed, ' + failed + ' failed');
      process.exit(failed === 0 ? 0 : 1);
    },
  };
}
