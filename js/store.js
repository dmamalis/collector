// Data layer. Two interchangeable backends with the same interface:
//  - Supabase (shared database + photo storage) when configured
//  - local demo (IndexedDB in this browser) otherwise
//
// interface Store {
//   mode: 'supabase' | 'demo'
//   getName(): string; setName(name)
//   getUserId(): string        // this device's (anonymous) user id
//   isOperator(): boolean
//   signInOperator(email, password); signOutOperator()
//   isPasswordRecovery(); sendPasswordReset(email); setPassword(password)
//   createReport({ blob, username, lat, lng, accuracy_m, category, notes, location_adjusted })
//   listReports({ status?, after?: Date, before?: Date }) -> Report[] (newest first)
//   updateStatus(id, status)   // 'pending' | 'collected' | 'not_found'
//   photoUrl(report) -> string
// }

const NAME_KEY = 'collector.name';
const getName = () => localStorage.getItem(NAME_KEY) || '';
const setName = (v) => localStorage.setItem(NAME_KEY, String(v).trim().slice(0, 60));

export async function createStore(config) {
  if (config.supabaseUrl && config.supabaseAnonKey) return createSupabaseStore(config);
  return createLocalStore();
}

// ---------------------------------------------------------------- Supabase

async function createSupabaseStore(config) {
  const { createClient } = await import('https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm');
  // A password-reset email link lands here with "#access_token=…&type=recovery".
  // supabase-js turns that into a session; we then ask for a new password.
  let recovery = /[#&]type=recovery\b/.test(location.hash);
  const sb = createClient(config.supabaseUrl, config.supabaseAnonKey);
  sb.auth.onAuthStateChange((event) => { if (event === 'PASSWORD_RECOVERY') recovery = true; });
  const bucket = config.photoBucket || 'photos';
  let operator = false;
  let uid = null;

  async function ensureSession() {
    const { data: { session } } = await sb.auth.getSession();
    if (session) return (uid = session.user.id);
    const { data, error } = await sb.auth.signInAnonymously();
    if (error) {
      throw new Error('Could not start a session. Enable anonymous sign-ins in ' +
        'Supabase → Authentication → Sign In / Providers. (' + error.message + ')');
    }
    return (uid = data.user.id);
  }
  async function refreshOperator() {
    const { data, error } = await sb.rpc('is_operator');
    operator = !error && data === true;
  }

  await ensureSession();
  await refreshOperator();

  return {
    mode: 'supabase',
    getName, setName,
    getUserId: () => uid,
    isOperator: () => operator,

    async signInOperator(email, password) {
      const { error } = await sb.auth.signInWithPassword({ email, password });
      if (error) throw error;
      await ensureSession();
      await refreshOperator();
      if (!operator) {
        await this.signOutOperator();
        throw new Error('This account is not registered as an operator.');
      }
    },
    async signOutOperator() {
      await sb.auth.signOut();
      await ensureSession();
      await refreshOperator();
    },
    // True once after arriving from a password-reset email link.
    isPasswordRecovery: () => recovery,
    async sendPasswordReset(email) {
      const { error } = await sb.auth.resetPasswordForEmail(email, {
        redirectTo: location.origin + location.pathname,
      });
      if (error) throw error;
    },
    async setPassword(password) {
      const { error } = await sb.auth.updateUser({ password });
      if (error) throw error;
      recovery = false;
      await refreshOperator();
    },

    async createReport({ blob, ...fields }) {
      const path = `${uid}/${crypto.randomUUID()}.jpg`;
      const up = await sb.storage.from(bucket).upload(path, blob, { contentType: 'image/jpeg' });
      if (up.error) throw new Error('Photo upload failed: ' + up.error.message);
      const { data, error } = await sb.from('reports')
        .insert({ ...fields, user_id: uid, photo_path: path })
        .select().single();
      if (error) {
        await sb.storage.from(bucket).remove([path]);
        throw new Error('Saving the report failed: ' + error.message);
      }
      return data;
    },

    async listReports({ status, after, before } = {}) {
      let q = sb.from('reports').select('*').order('created_at', { ascending: false }).limit(2000);
      if (status) q = q.eq('status', status);
      if (after) q = q.gte('created_at', after.toISOString());
      if (before) q = q.lte('created_at', before.toISOString());
      const { data, error } = await q;
      if (error) throw new Error('Loading reports failed: ' + error.message);
      return data;
    },

    async updateStatus(id, status) {
      const { error } = await sb.from('reports').update({
        status,
        collected_at: status === 'pending' ? null : new Date().toISOString(),
        collected_by: status === 'pending' ? null : uid,
      }).eq('id', id);
      if (error) throw new Error('Update failed: ' + error.message);
    },

    photoUrl: (r) => sb.storage.from(bucket).getPublicUrl(r.photo_path).data.publicUrl,
  };
}

// ---------------------------------------------------------------- Local demo

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('collector', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('reports', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function run(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const t = db.transaction('reports', mode);
    const req = fn(t.objectStore('reports'));
    t.oncomplete = () => resolve(req?.result);
    t.onerror = () => reject(t.error);
  });
}

async function createLocalStore() {
  const db = await openDb();
  const urls = new Map();
  let uid = localStorage.getItem('collector.uid');
  if (!uid) localStorage.setItem('collector.uid', (uid = crypto.randomUUID()));

  return {
    mode: 'demo',
    getName, setName,
    getUserId: () => uid,
    isOperator: () => true,
    isPasswordRecovery: () => false,
    async signInOperator() {},
    async signOutOperator() {},

    async createReport({ blob, ...fields }) {
      const r = {
        ...fields, id: crypto.randomUUID(), user_id: uid, created_at: new Date().toISOString(),
        status: 'pending', collected_at: null, photo: blob,
      };
      await run(db, 'readwrite', (s) => s.put(r));
      return r;
    },

    async listReports({ status, after, before } = {}) {
      const all = await run(db, 'readonly', (s) => s.getAll());
      return all
        .filter((r) => !status || r.status === status)
        .filter((r) => !after || new Date(r.created_at) >= after)
        .filter((r) => !before || new Date(r.created_at) <= before)
        .sort((a, b) => b.created_at.localeCompare(a.created_at));
    },

    async updateStatus(id, status) {
      const r = await run(db, 'readonly', (s) => s.get(id));
      if (!r) throw new Error('Report not found');
      r.status = status;
      r.collected_at = status === 'pending' ? null : new Date().toISOString();
      await run(db, 'readwrite', (s) => s.put(r));
    },

    photoUrl(r) {
      if (!urls.has(r.id)) urls.set(r.id, URL.createObjectURL(r.photo));
      return urls.get(r.id);
    },
  };
}
