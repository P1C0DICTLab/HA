// Supabase 登录与云存档服务：仅在用户打开「登录 / 云存档」时按需加载 SDK。
// 旧项目复用的 Supabase 项目；云存档表 ha_cloud_saves 需要先在服务端执行 supabase/ha_cloud_saves.sql。
export const CLOUD_TABLE = 'ha_cloud_saves';
export const CLOUD_MAX_BYTES = 100 * 1024;

const SUPABASE_URL = 'https://lnhhvuemhbwrcelsgcof.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_0NnWdTE_DwnYfd53RwpyUw_Xpffzj4Z';
const SUPABASE_SDK_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

const encoder = new TextEncoder();

const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());

export function friendlyAuthError(err) {
  const msg = String(err?.message || err || '');
  const code = String(err?.code || err?.error_code || err?.status || '').toLowerCase();
  const low = msg.toLowerCase();
  if (code.includes('email_not_confirmed') || low.includes('email not confirmed')) return '邮箱尚未验证，请先点击确认邮件中的链接';
  if (code.includes('invalid_credentials') || low.includes('invalid login credentials')) return '邮箱或密码错误';
  if (code.includes('user_already_exists') || low.includes('user already registered')) return '该邮箱已注册，请直接登录';
  if (code.includes('weak_password') || low.includes('password should be at least')) return '密码至少需要 6 位';
  if (code.includes('email_address_invalid') || low.includes('unable to validate email') || low.includes('invalid email')) return '邮箱格式无效';
  if (code.includes('rate_limit') || code === '429' || low.includes('rate limit')) return '操作过于频繁，请稍后再试';
  if (low.includes('signup is disabled') || low.includes('signups not allowed')) return '服务端暂未开放注册';
  if (low.includes('failed to fetch') || low.includes('network')) return '无法连接云服务，请检查网络';
  return msg || '云服务请求失败';
}

export function friendlyDbError(err) {
  const msg = String(err?.message || err || '');
  const code = String(err?.code || '');
  const low = msg.toLowerCase();
  if (code === '42P01' || (low.includes(CLOUD_TABLE) && low.includes('does not exist'))) {
    return '云存档表尚未创建，请先在服务端执行 SQL 配置';
  }
  if (code === '42501' || low.includes('row-level security')) return '云存档权限不足，请检查服务端 RLS 配置';
  if (code === '23514' || low.includes('check constraint')) return '云存档超过 100 KB 限额或数据无效';
  if (low.includes('jwt') || low.includes('not authenticated') || low.includes('token is expired')) return '登录已过期，请重新登录';
  if (low.includes('failed to fetch') || low.includes('network')) return '无法连接云服务，请检查网络';
  return msg || '云存档请求失败';
}

export class CloudService {
  constructor() {
    this.client = null;
    this.session = null;
    this.user = null;
    this._initPromise = null;
    this._authSub = null;
  }

  get loggedIn() {
    return !!this.user;
  }

  async init() {
    if (this.client) {
      await this.refreshUser();
      return this;
    }
    if (this._initPromise) return this._initPromise;
    this._initPromise = (async () => {
      let mod;
      try {
        mod = await import(SUPABASE_SDK_URL);
      } catch {
        throw new Error('云服务组件加载失败，请检查网络连接');
      }
      this.client = mod.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: {
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true
        }
      });
      this._authSub = this.client.auth.onAuthStateChange((_event, session) => {
        this.session = session || null;
        this.user = session?.user || null;
      });
      await this.refreshUser();
      return this;
    })();
    try {
      return await this._initPromise;
    } finally {
      this._initPromise = null;
    }
  }

  async refreshUser() {
    if (!this.client) return null;
    try {
      const { data, error } = await this.client.auth.getSession();
      if (error) throw error;
      this.session = data?.session || null;
      this.user = this.session?.user || null;
    } catch (e) {
      throw new Error(friendlyAuthError(e));
    }
    return this.user;
  }

  async signIn(email, password) {
    await this.init();
    const mail = String(email || '').trim();
    if (!isEmail(mail)) throw new Error('邮箱格式无效');
    if (!password) throw new Error('请输入密码');
    const { data, error } = await this.client.auth.signInWithPassword({ email: mail, password });
    if (error) throw new Error(friendlyAuthError(error));
    this.session = data?.session || null;
    this.user = data?.user || this.session?.user || null;
    return this.user;
  }

  async signUp(email, password) {
    await this.init();
    const mail = String(email || '').trim();
    if (!isEmail(mail)) throw new Error('邮箱格式无效');
    if (!password) throw new Error('请输入密码');
    if (String(password).length < 6) throw new Error('密码至少需要 6 位');
    const options = {};
    if (typeof location !== 'undefined' && /^https?:$/i.test(location.protocol)) {
      options.emailRedirectTo = `${location.origin}${location.pathname}`;
    }
    const { data, error } = await this.client.auth.signUp({ email: mail, password, options });
    if (error) throw new Error(friendlyAuthError(error));
    const user = data?.user || null;
    const alreadyExists = !!(user && Array.isArray(user.identities) && user.identities.length === 0);
    if (alreadyExists) throw new Error('该邮箱已注册，请直接登录');
    if (data?.session) {
      this.session = data.session;
      this.user = data.session.user || user;
      return { needConfirm: false, user: this.user };
    }
    this.session = null;
    this.user = null;
    return { needConfirm: true, user };
  }

  async signOut() {
    if (!this.client) return;
    const { error } = await this.client.auth.signOut();
    if (error) throw new Error(friendlyAuthError(error));
    this.session = null;
    this.user = null;
  }

  async getCloudSave() {
    await this.init();
    const user = this.user || await this.refreshUser();
    if (!user) throw new Error('尚未登录');
    const { data, error } = await this.client
      .from(CLOUD_TABLE)
      .select('payload,size_bytes,save_version,updated_at')
      .eq('user_id', user.id)
      .maybeSingle();
    if (error) throw new Error(friendlyDbError(error));
    return data || null;
  }

  buildPayload(campaign) {
    const state = campaign?.state || {};
    return {
      format: 'ha-irikuria-save',
      version: 2,
      exportedAt: new Date().toISOString(),
      keybinds: state.settings?.keybinds || {},
      state
    };
  }

  serializePayload(payload) {
    return JSON.stringify(payload);
  }

  byteLength(text) {
    return encoder.encode(String(text || '')).length;
  }

  async uploadSave(payload) {
    await this.init();
    const user = this.user || await this.refreshUser();
    if (!user) throw new Error('尚未登录');
    const text = this.serializePayload(payload);
    const bytes = this.byteLength(text);
    if (bytes > CLOUD_MAX_BYTES) {
      throw new Error(`当前存档 ${(bytes / 1024).toFixed(1)} KB，超过 100 KB 云端限额`);
    }
    const { data, error } = await this.client
      .from(CLOUD_TABLE)
      .upsert({
        user_id: user.id,
        payload: text,
        size_bytes: bytes,
        save_version: Number(payload?.version) || 2
      }, { onConflict: 'user_id' })
      .select('size_bytes,save_version,updated_at')
      .maybeSingle();
    if (error) throw new Error(friendlyDbError(error));
    return data || { size_bytes: bytes, save_version: Number(payload?.version) || 2, updated_at: new Date().toISOString() };
  }
}