// Supabase 登录与多槽位云存档服务：仅在用户打开「登录 / 云存档」时按需加载 SDK。
// 旧项目复用的 Supabase 项目；服务器需要执行 supabase/ha_cloud_saves.sql。
// 云存档数据缓存到 localStorage：首次进入读取一次，之后直接使用缓存，用户手动刷新时才重新同步。
import { encodeSavePayload, decodeSavePayload, CODEC_LABELS } from './SaveCodec.js';

export const CLOUD_TABLE = 'ha_cloud_saves';
export const PROFILE_TABLE = 'ha_cloud_profiles';
export const CLOUD_MAX_BYTES = 100 * 1024;
export const CLOUD_HINT_KEY = 'ha_cloud_profile_hint';

const SUPABASE_URL = 'https://lnhhvuemhbwrcelsgcof.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_0NnWdTE_DwnYfd53RwpyUw_Xpffzj4Z';
const SUPABASE_SDK_URL = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
const CODEC_LABEL_MAP = CODEC_LABELS;

const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || '').trim());
const lsGet = (key) => {
  try { return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null; } catch { return null; }
};
const lsSet = (key, val) => {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(key, val); } catch {}
};
const lsRemove = (key) => {
  try { if (typeof localStorage !== 'undefined') localStorage.removeItem(key); } catch {}
};
const pad2 = (n) => String(n).padStart(2, '0');
const fmtSlotTime = (d = new Date()) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
const fmtKb = (bytes) => `${(Math.max(0, Number(bytes) || 0) / 1024).toFixed(1)} KB`;
const makeUuid = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3 | 0x8);
    return v.toString(16);
  });
};

export function codecLabel(encoding) {
  return CODEC_LABEL_MAP[encoding] || encoding || 'JSON';
}

export function normalizeAvatarUrl(input) {
  const raw = String(input || '').trim();
  if (!raw) return '';
  if (raw.length > 1024) throw new Error('头像链接过长（最多 1024 字符）');
  let url;
  try { url = new URL(raw); } catch { throw new Error('头像链接格式无效'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('头像链接必须以 http:// 或 https:// 开头');
  return url.href;
}

export function readCloudHint() {
  try {
    const raw = lsGet(CLOUD_HINT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      email: String(parsed.email || ''),
      avatar_url: String(parsed.avatar_url || '')
    };
  } catch { return null; }
}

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
  if (low.includes('cloud_quota_exceeded')) return '云存档总空间不足（每用户上限 100 KB），请删除或覆盖旧槽位';
  if (code === '42P01' || (low.includes('does not exist') && low.includes('relation'))) {
    return '云数据表尚未创建或未更新，请先执行最新 SQL 配置';
  }
  if (code === '42501' || low.includes('row-level security')) return '云存档权限不足，请检查服务端 RLS 配置';
  if (code === '23514' || low.includes('check constraint')) return '云存档数据无效或超过单槽 100 KB 限制';
  if (low.includes('jwt') || low.includes('not authenticated') || low.includes('token is expired')) return '登录已过期，请重新登录';
  if (low.includes('failed to fetch') || low.includes('network')) return '无法连接云服务，请检查网络';
  return msg || '云存档请求失败';
}

export class CloudService {
  constructor() {
    this.client = null;
    this.session = null;
    this.user = null;
    this.cache = null;
    this.cacheUserId = null;
    this._initPromise = null;
    this._authSub = null;
  }

  get loggedIn() {
    return !!this.user;
  }

  get cacheKey() {
    return this.user ? `ha_cloud_cache_v2_${this.user.id}` : null;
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
    if (this.user) {
      this.loadCacheFromStorage();
      this.writeHint();
    } else {
      this.cache = null;
      this.cacheUserId = null;
      lsRemove(CLOUD_HINT_KEY);
    }
    return this.user;
  }

  writeHint(avatarUrl = null) {
    if (!this.user) { lsRemove(CLOUD_HINT_KEY); return; }
    const avatar = avatarUrl !== null ? avatarUrl : (this.cache?.profile?.avatar_url || this.user.user_metadata?.avatar_url || '');
    lsSet(CLOUD_HINT_KEY, JSON.stringify({ email: this.user.email || '', avatar_url: avatar || '' }));
  }

  loadCacheFromStorage() {
    if (!this.user) return null;
    if (this.cache && this.cacheUserId === this.user.id) return this.cache;
    try {
      const raw = lsGet(this.cacheKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || !Array.isArray(parsed.slots)) return null;
      this.cache = {
        slots: parsed.slots,
        profile: parsed.profile && typeof parsed.profile === 'object' ? parsed.profile : { avatar_url: '' },
        fetchedAt: parsed.fetchedAt || null
      };
      this.cacheUserId = this.user.id;
      return this.cache;
    } catch { return null; }
  }

  persistCache() {
    if (!this.user || !this.cache) return;
    this.cacheUserId = this.user.id;
    try { lsSet(this.cacheKey, JSON.stringify(this.cache)); } catch {}
    this.writeHint();
  }

  getCachedData() {
    return this.loadCacheFromStorage();
  }

  async fetchCloudData() {
    await this.init();
    const user = this.user || await this.refreshUser();
    if (!user) throw new Error('尚未登录');
    const [slotsRes, profileRes] = await Promise.all([
      this.client.from(CLOUD_TABLE)
        .select('slot_id,name,payload,encoding,size_bytes,save_version,updated_at')
        .eq('user_id', user.id)
        .order('updated_at', { ascending: false }),
      this.client.from(PROFILE_TABLE)
        .select('avatar_url,updated_at')
        .eq('user_id', user.id)
        .maybeSingle()
    ]);
    if (slotsRes.error) throw new Error(friendlyDbError(slotsRes.error));
    if (profileRes.error) throw new Error(friendlyDbError(profileRes.error));
    const data = {
      slots: slotsRes.data || [],
      profile: profileRes.data || { avatar_url: '' },
      fetchedAt: new Date().toISOString()
    };
    this.cache = data;
    this.cacheUserId = user.id;
    this.persistCache();
    return data;
  }

  /** force=false 时有缓存直接返回缓存，不触发网络请求；首次无缓存才拉取云端。 */
  async loadCloudData({ force = false } = {}) {
    await this.init();
    if (!this.user) throw new Error('尚未登录');
    const cached = this.getCachedData();
    if (!force && cached) return { ...cached, fromCache: true };
    const fresh = await this.fetchCloudData();
    return { ...fresh, fromCache: false };
  }

  async refreshCloudData() {
    return this.loadCloudData({ force: true });
  }

  usedBytes(slots = this.cache?.slots || []) {
    return slots.reduce((sum, s) => sum + (Number(s?.size_bytes) || 0), 0);
  }

  defaultSlotName() {
    return `存档 ${fmtSlotTime()}`;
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
    this.cache = null;
    this.cacheUserId = null;
    this.loadCacheFromStorage();
    this.writeHint();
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
      this.cache = null;
      this.cacheUserId = null;
      this.loadCacheFromStorage();
      this.writeHint();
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
    if (this.cacheKey) lsRemove(this.cacheKey);
    this.cache = null;
    this.cacheUserId = null;
    this.session = null;
    this.user = null;
    lsRemove(CLOUD_HINT_KEY);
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

  async uploadSlot({ payload, slotId = null, name = '' }) {
    await this.init();
    const user = this.user || await this.refreshUser();
    if (!user) throw new Error('尚未登录');
    const slots = this.cache?.slots || [];
    const existing = slotId ? slots.find((s) => s.slot_id === slotId) : null;
    const encoded = await encodeSavePayload(payload);
    const usedOther = slots
      .filter((s) => s.slot_id !== (existing?.slot_id || slotId))
      .reduce((sum, s) => sum + (Number(s.size_bytes) || 0), 0);
    if (usedOther + encoded.bytes > CLOUD_MAX_BYTES) {
      const remain = Math.max(0, CLOUD_MAX_BYTES - usedOther);
      throw new Error(`云存档空间不足：本次需要 ${fmtKb(encoded.bytes)}，当前可用 ${fmtKb(remain)}，请删除或覆盖旧槽位`);
    }
    const sid = existing?.slot_id || slotId || makeUuid();
    const cleanName = String(name || existing?.name || this.defaultSlotName()).trim().slice(0, 40) || this.defaultSlotName();
    const row = {
      user_id: user.id,
      slot_id: sid,
      name: cleanName,
      payload: encoded.payload,
      encoding: encoded.encoding,
      size_bytes: encoded.bytes,
      save_version: Number(payload?.version) || 2
    };
    const { data, error } = await this.client
      .from(CLOUD_TABLE)
      .upsert(row, { onConflict: 'user_id,slot_id' })
      .select('slot_id,name,payload,encoding,size_bytes,save_version,updated_at')
      .maybeSingle();
    if (error) throw new Error(friendlyDbError(error));
    const saved = data || { ...row, updated_at: new Date().toISOString() };
    if (!this.cache) this.cache = { slots: [], profile: { avatar_url: '' }, fetchedAt: null };
    const rest = this.cache.slots.filter((s) => s.slot_id !== saved.slot_id);
    this.cache.slots = [saved, ...rest].sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
    this.persistCache();
    return {
      slot: saved,
      codec: {
        encoding: encoded.encoding,
        label: codecLabel(encoded.encoding),
        bytes: encoded.bytes,
        originalBytes: encoded.originalBytes,
        candidates: encoded.candidates
      }
    };
  }

  async deleteSlot(slotId) {
    await this.init();
    const user = this.user || await this.refreshUser();
    if (!user) throw new Error('尚未登录');
    const { error } = await this.client.from(CLOUD_TABLE).delete().eq('user_id', user.id).eq('slot_id', slotId);
    if (error) throw new Error(friendlyDbError(error));
    if (this.cache) {
      this.cache.slots = this.cache.slots.filter((s) => s.slot_id !== slotId);
      this.persistCache();
    }
  }

  async renameSlot(slotId, name) {
    await this.init();
    const user = this.user || await this.refreshUser();
    if (!user) throw new Error('尚未登录');
    const clean = String(name || '').trim().slice(0, 40);
    if (!clean) throw new Error('槽位名称不能为空');
    const { data, error } = await this.client
      .from(CLOUD_TABLE)
      .update({ name: clean })
      .eq('user_id', user.id)
      .eq('slot_id', slotId)
      .select('slot_id,name,updated_at')
      .maybeSingle();
    if (error) throw new Error(friendlyDbError(error));
    if (this.cache) {
      const item = this.cache.slots.find((s) => s.slot_id === slotId);
      if (item) {
        item.name = data?.name || clean;
        if (data?.updated_at) item.updated_at = data.updated_at;
        this.cache.slots.sort((a, b) => String(b.updated_at || '').localeCompare(String(a.updated_at || '')));
      }
      this.persistCache();
    }
    return data;
  }

  async saveAvatar(input) {
    await this.init();
    const user = this.user || await this.refreshUser();
    if (!user) throw new Error('尚未登录');
    const url = normalizeAvatarUrl(input);
    const { data, error } = await this.client
      .from(PROFILE_TABLE)
      .upsert({ user_id: user.id, avatar_url: url }, { onConflict: 'user_id' })
      .select('avatar_url,updated_at')
      .maybeSingle();
    if (error) throw new Error(friendlyDbError(error));
    const profile = { avatar_url: data?.avatar_url ?? url, updated_at: data?.updated_at || new Date().toISOString() };
    if (this.cache) {
      this.cache.profile = profile;
      this.persistCache();
    } else {
      this.cache = { slots: [], profile, fetchedAt: null };
    }
    this.writeHint(profile.avatar_url);
    return profile;
  }

  async decodeSlot(slot) {
    const payload = await decodeSavePayload(slot?.encoding, slot?.payload);
    if (!payload || typeof payload !== 'object' || !payload.state || typeof payload.state !== 'object') {
      throw new Error('云端存档内容无效');
    }
    return payload;
  }
}