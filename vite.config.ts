import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { defineConfig, type Connect, type Plugin } from 'vite';

const ISOLATION_HEADERS = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

// A second wall around the VM: even code that escaped the emulator could not
// use its worker to talk to the network.
const VM_WORKER_CSP =
  "default-src 'none'; script-src 'self' blob: 'wasm-unsafe-eval'; worker-src blob:";

const setHeaders: Connect.NextHandleFunction = (request, response, next) => {
  for (const [name, value] of Object.entries(ISOLATION_HEADERS)) response.setHeader(name, value);
  if (/assets\/vm\.worker/.test(request.url ?? '')) {
    response.setHeader('Content-Security-Policy', VM_WORKER_CSP);
  }
  next();
};

/** Sends the headers from the dev and preview servers, and writes dist/sw.js. */
function offline(): Plugin {
  return {
    name: 'offline',
    configureServer: (server) => void server.middlewares.use(setHeaders),
    configurePreviewServer: (server) => void server.middlewares.use(setHeaders),
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const manifest = 'public/vm/manifest.json';
        if (!existsSync(manifest)) this.warn('public/vm is empty. Run "npm run build:vm" first.');
        const hash = createHash('sha256').update(existsSync(manifest) ? readFileSync(manifest) : '');
        const files = ['./', 'vm/manifest.json'];
        const icons = readdirSync('public/icons').map((name) => `icons/${name}`);
        for (const name of ['manifest.webmanifest', ...icons]) {
          hash.update(name).update(readFileSync(`public/${name}`));
          files.push(name);
        }
        for (const [name, item] of Object.entries(bundle)) {
          hash.update(name).update(item.type === 'chunk' ? item.code : item.source);
          if (name !== 'index.html') files.push(name);
        }
        const source = readFileSync('src/sw.js', 'utf8');
        hash.update(source);
        this.emitFile({
          type: 'asset',
          fileName: 'sw.js',
          source: source
            .replace('__VERSION__', hash.digest('hex').slice(0, 16))
            .replace('__FILES__', JSON.stringify(files))
            .replace('__HEADERS__', JSON.stringify(ISOLATION_HEADERS))
            .replace('__VM_WORKER_CSP__', JSON.stringify(VM_WORKER_CSP)),
        });
      },
    },
  };
}

export default defineConfig({
  base: './',
  plugins: [offline()],
  worker: { format: 'es' },
  build: { target: 'es2023', chunkSizeWarningLimit: 2000 },
});
