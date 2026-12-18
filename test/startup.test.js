import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { FONT_FAMILY, FONT_SPEC, isFontLoaded, loadThreadComments, resolveRoute, watchFontLoad } from '../public/startup.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('resolveRoute starts /api/me and /api/tree concurrently on /', async () => {
  const calls = [];
  const meReq = deferred();
  const treeReq = deferred();
  const api = (path) => {
    calls.push(path);
    if (path === '/me') return meReq.promise;
    if (path === '/tree') return treeReq.promise;
    throw new Error(`Unexpected path: ${path}`);
  };

  const routePromise = resolveRoute({ pathname: '/', searchParams: new URLSearchParams(), api });
  // Both requests must be initiated before either resolves.
  assert.deepEqual(calls, ['/me', '/tree']);

  treeReq.resolve({ tree: { seq: 1 }, entities: [], comment_counts: {}, now: 1 });
  meReq.reject(Object.assign(new Error('Sign in first'), { status: 401 }));

  const result = await routePromise;
  assert.equal(result.screen, 'tree');
  assert.equal(result.me, null);
  assert.equal(result.data.tree.seq, 1);
});

test('resolveRoute preserves /signin without eager /api/tree calls', async () => {
  const calls = [];
  const api = async (path) => {
    calls.push(path);
    if (path === '/me') throw Object.assign(new Error('Unauthorized'), { status: 401 });
    throw new Error(`Unexpected path: ${path}`);
  };

  const result = await resolveRoute({ pathname: '/signin', searchParams: new URLSearchParams(), api });
  assert.deepEqual(calls, ['/me']);
  assert.deepEqual(result, { screen: 'login', me: null });
});

test('resolveRoute keeps /auth token verification sequential', async () => {
  const calls = [];
  const verifyReq = deferred();
  const api = (path, opts) => {
    calls.push([path, opts]);
    return verifyReq.promise;
  };

  const routePromise = resolveRoute({
    pathname: '/auth',
    searchParams: new URLSearchParams(),
    hash: '#token=abc123',
    api,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/auth/verify');
  assert.deepEqual(calls[0][1], { method: 'POST', body: { token: 'abc123' } });

  verifyReq.resolve({ ok: true });
  const result = await routePromise;
  assert.deepEqual(result, { screen: 'redirect', to: '/' });
});

test('resolveRoute routes nameless authenticated users to nameScreen without flashing tree', async () => {
  const calls = [];
  const api = async (path) => {
    calls.push(path);
    if (path === '/me') return { user: { id: 'u1', name: '' } };
    if (path === '/tree') return { tree: { seq: 1 }, entities: [], comment_counts: {}, now: 1 };
    throw new Error(`Unexpected path: ${path}`);
  };

  const result = await resolveRoute({ pathname: '/', searchParams: new URLSearchParams(), api });
  assert.deepEqual(calls, ['/me', '/tree']);
  assert.equal(result.screen, 'name');
  assert.equal(result.me.user.id, 'u1');
});

test('resolveRoute rejects non-401 /api/me errors to the error sheet', async () => {
  const api = async (path) => {
    if (path === '/me') throw Object.assign(new Error('Server down'), { status: 503 });
    return { tree: { seq: 1 }, entities: [], comment_counts: {}, now: 1 };
  };

  await assert.rejects(
    resolveRoute({ pathname: '/', searchParams: new URLSearchParams(), api }),
    { message: 'Server down', status: 503 },
  );
});

test('loadThreadComments deduplicates in-flight startup prefetch and threadSection calls', async () => {
  const calls = [];
  const req = deferred();
  const api = (path) => {
    calls.push(path);
    return req.promise;
  };
  const comments = new Map();
  const pending = new Map();
  let loadedCount = 0;

  const first = loadThreadComments({
    comments, pending, targetId: 'p1', api,
    onLoaded: () => { loadedCount++; },
  });
  const second = loadThreadComments({
    comments, pending, targetId: 'p1', api,
    onLoaded: () => { loadedCount++; },
  });

  assert.equal(first, second);
  assert.deepEqual(calls, ['/tree/comments?target=p1']);

  req.resolve({ comments: [{ id: 'c1', body: 'Hi' }] });
  await first;

  assert.equal(loadedCount, 1);
  assert.equal(pending.size, 0);
  assert.equal(comments.get('p1').length, 1);

  // Subsequent calls reuse cached result without another request.
  const third = loadThreadComments({ comments, pending, targetId: 'p1', api });
  assert.equal(third, null);
  assert.deepEqual(calls, ['/tree/comments?target=p1']);
});

test('watchFontLoad triggers redraw only when font was not loaded at first draw', async () => {
  let redraws = 0;
  const loadedFaces = [{ family: `"${FONT_FAMILY}"`, weight: '400 700', status: 'loaded' }];
  const alreadyLoadedFonts = Object.assign(loadedFaces, {
    check: () => true,
    load: async () => loadedFaces,
  });
  assert.equal(isFontLoaded(alreadyLoadedFonts), true);
  assert.equal(watchFontLoad(alreadyLoadedFonts, () => { redraws++; }), null);
  assert.equal(redraws, 0);

  const fontPromise = deferred();
  const unloadedFonts = Object.assign([{ family: FONT_FAMILY, weight: '400 700', status: 'unloaded' }], {
    check: () => false,
    load: (spec) => {
      assert.equal(spec, FONT_SPEC);
      return fontPromise.promise;
    },
  });
  assert.equal(isFontLoaded(unloadedFonts), false);
  const watching = watchFontLoad(unloadedFonts, () => { redraws++; });
  assert.equal(redraws, 0);
  fontPromise.resolve([{ family: FONT_FAMILY, status: 'loaded' }]);
  await watching;
  assert.equal(redraws, 1);

  // Rejected or blocked font loads do not throw or trigger spurious redraws.
  const failingFonts = Object.assign([], {
    check: () => false,
    load: async () => { throw new Error('blocked'); },
  });
  await watchFontLoad(failingFonts, () => { redraws++; });
  assert.equal(redraws, 1);
});

test('HTML entry points preload /api/tree and core modules and JS files use vendored D3', () => {
  const homeHtml = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const mapHtml = fs.readFileSync(new URL('../public/family-map/index.html', import.meta.url), 'utf8');
  const appJs = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  const mapJs = fs.readFileSync(new URL('../public/family-map/map.js', import.meta.url), 'utf8');

  assert.ok(homeHtml.includes('<link rel="preload" as="fetch" href="/api/tree" crossorigin="anonymous">'), 'public/index.html should preload /api/tree');
  assert.ok(mapHtml.includes('<link rel="preload" as="fetch" href="/api/tree?view=map" crossorigin="anonymous">'), 'public/family-map/index.html should preload /api/tree?view=map');

  for (const href of ['/vendor/d3-custom-7.9.0.esm.min.js', '/tree.js', '/view.js', '/layout.js']) {
    assert.ok(homeHtml.includes(`<link rel="modulepreload" href="${href}">`), `public/index.html missing modulepreload for ${href}`);
  }
  for (const href of ['/vendor/d3-custom-7.9.0.esm.min.js', '/tree.js', './layout.js', './settings.js']) {
    assert.ok(mapHtml.includes(`<link rel="modulepreload" href="${href}">`), `public/family-map/index.html missing modulepreload for ${href}`);
  }
  assert.equal(homeHtml.includes('/vendor/d3-7.9.0.esm.min.js'), false, 'public/index.html must not preload monolithic D3 bundle');
  assert.equal(mapHtml.includes('/vendor/d3-7.9.0.esm.min.js'), false, 'public/family-map/index.html must not preload monolithic D3 bundle');

  assert.equal(appJs.includes('cdn.jsdelivr.net'), false, 'public/app.js must not import D3 from external CDN');
  assert.equal(mapJs.includes('cdn.jsdelivr.net'), false, 'public/family-map/map.js must not import D3 from external CDN');
  assert.ok(appJs.includes("'./vendor/d3-custom-7.9.0.esm.min.js'"), 'public/app.js should import local vendored D3 subset');
  assert.ok(mapJs.includes("'../vendor/d3-custom-7.9.0.esm.min.js'"), 'public/family-map/map.js should import local vendored D3 subset');
});
