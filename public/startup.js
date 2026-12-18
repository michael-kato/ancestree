// Startup helpers: parallel route data loading, non-blocking font re-measurement, and comment prefetch deduplication.

export const FONT_FAMILY = 'Atkinson Hyperlegible Next';
export const FONT_SPEC = `600 15px "${FONT_FAMILY}"`;

const normalizeFamily = (family) => String(family || '').replace(/['"]/g, '').trim();

export function isFontLoaded(fonts, family = FONT_FAMILY, spec = FONT_SPEC) {
  if (!fonts) return false;
  const loaded = [...fonts].some((f) => normalizeFamily(f.family) === family && f.status === 'loaded');
  if (!loaded) return false;
  return typeof fonts.check === 'function' ? fonts.check(spec) : true;
}

export function watchFontLoad(fonts, onLoaded, { family = FONT_FAMILY, spec = FONT_SPEC } = {}) {
  if (!fonts || typeof fonts.load !== 'function' || isFontLoaded(fonts, family, spec)) return null;
  return Promise.resolve(fonts.load(spec))
    .then((faces) => {
      if (faces?.length) onLoaded(faces);
    })
    .catch(() => {});
}

export async function resolveRoute({ pathname, searchParams, hash = '', api }) {
  if (pathname === '/auth') {
    const token = new URLSearchParams(String(hash || '').replace(/^#/, '')).get('token') || searchParams.get('token') || '';
    await api('/auth/verify', { method: 'POST', body: { token } });
    return { screen: 'redirect', to: '/' };
  }
  const getMe = () => api('/me').catch((e) => (e.status === 401 ? null : Promise.reject(e)));
  if (pathname === '/signin') {
    const me = await getMe();
    if (!me) return { screen: 'login', me: null };
    if (!me.user.name) return { screen: 'name', me };
    const [data, countsData] = await Promise.all([api('/tree'), api('/tree/comment-counts')]);
    return { screen: 'tree', me, data, countsData };
  }
  const meReq = getMe();
  const treeReq = api('/tree').then(
    (data) => ({ ok: true, data }),
    (error) => ({ ok: false, error }),
  );
  const countsReq = api('/tree/comment-counts').then(
    (data) => ({ ok: true, data }),
    (error) => ({ ok: false, error }),
  );
  const [me, treeResult, countsResult] = await Promise.all([meReq, treeReq, countsReq]);
  if (me && !me.user.name) return { screen: 'name', me };
  if (!treeResult.ok) throw treeResult.error;
  if (!countsResult.ok) throw countsResult.error;
  return { screen: 'tree', me, data: treeResult.data, countsData: countsResult.data };
}

export function loadThreadComments({ comments, pending, targetId, api, onLoaded, onError }) {
  const key = targetId || '';
  if (comments.has(key)) return null;
  const existing = pending.get(key);
  if (existing) return existing;
  const req = Promise.resolve(api(`/tree/comments${targetId ? `?target=${targetId}` : ''}`)).then(
    ({ comments: list }) => {
      pending.delete(key);
      comments.set(key, list);
      onLoaded?.(key, list);
      return list;
    },
    (error) => {
      pending.delete(key);
      onError?.(error);
    },
  );
  pending.set(key, req);
  return req;
}
