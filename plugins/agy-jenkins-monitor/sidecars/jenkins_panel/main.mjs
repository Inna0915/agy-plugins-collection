import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SidecarApp, Response } from 'sidecar_sdk';
import { createJenkinsStore } from './lib/jenkins-data.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_HTML_PATH = join(__dirname, 'index.html');
const STYLES_CSS_PATH = join(__dirname, 'styles.css');
const APP_JS_PATH = join(__dirname, 'app.js');

const NO_CACHE_HEADERS = {
  'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
  Pragma: 'no-cache',
  Expires: '0',
};

function currentAssetVersion() {
  try {
    const htmlM = Math.round(statSync(INDEX_HTML_PATH).mtimeMs);
    const cssM = Math.round(statSync(STYLES_CSS_PATH).mtimeMs);
    const jsM = Math.round(statSync(APP_JS_PATH).mtimeMs);
    return `${htmlM}-${cssM}-${jsM}`;
  } catch {
    return String(Date.now());
  }
}

const store = createJenkinsStore();
const app = new SidecarApp();

app.page('/', () => {
  const ver = currentAssetVersion();
  const rawHtml = readFileSync(INDEX_HTML_PATH, 'utf-8');
  const stampedHtml = rawHtml
    .replace(/\/styles\.css(?:\?[^"']*)?/g, `/styles.css?v=${ver}`)
    .replace(/\/app\.js(?:\?[^"']*)?/g, `/app.js?v=${ver}`);
  return new Response(stampedHtml, {
    contentType: 'text/html; charset=utf-8',
    headers: NO_CACHE_HEADERS,
  });
});

app.page('/styles.css', () =>
  new Response(readFileSync(STYLES_CSS_PATH, 'utf-8'), {
    contentType: 'text/css; charset=utf-8',
    headers: NO_CACHE_HEADERS,
  }),
);

app.page('/app.js', () =>
  new Response(readFileSync(APP_JS_PATH, 'utf-8'), {
    contentType: 'application/javascript; charset=utf-8',
    headers: NO_CACHE_HEADERS,
  }),
);

app.api('/api/snapshot', async (data) => {
  const snap = await store.poll({ force: Boolean(data?.force) });
  return {
    ...snap,
    assetVersion: currentAssetVersion(),
  };
});

app.api('/api/refresh', async () => {
  const snap = await store.poll({ force: true });
  return {
    ...snap,
    assetVersion: currentAssetVersion(),
  };
});

app.api('/api/pin', (data) => {
  try {
    const result = store.togglePin(data?.jobName);
    return {
      ...result,
      assetVersion: currentAssetVersion(),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

app.api('/api/settings/save', async (data) => {
  try {
    const result = await store.saveSettings({
      jenkinsUrl: data?.jenkinsUrl,
      jenkinsUser: data?.jenkinsUser,
      jenkinsSecret: data?.jenkinsSecret,
      clearSecret: Boolean(data?.clearSecret),
    });
    return {
      ...result,
      assetVersion: currentAssetVersion(),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

app.api('/api/settings/reset', async () => {
  try {
    const result = await store.resetToPackageTool();
    return {
      ...result,
      assetVersion: currentAssetVersion(),
    };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

app.api('/api/open-url', (data) => {
  try {
    return store.openUrl(data?.url);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
});

await app.run();
