// Multi-pass build for the Chrome extension.
//
// Chrome content scripts and service workers are NOT ES modules, so they
// cannot contain `import` statements. If Vite/Rollup code-splits a shared
// module (e.g. storage.ts is imported by both the content script and the
// dashboard), the content script ships with `import ... from "./chunk.js"`
// at the top, which throws `SyntaxError: Cannot use import statement outside
// a module` and the entire script fails to run.
//
// To avoid that, we build in separate passes:
//   1. dashboard  -> ES module (loaded via <script type="module"> in
//                    dashboard.html), code-splitting is fine here.
//   2. content    -> single-entry IIFE bundle, everything inlined, no imports.
//   3. background -> single-entry IIFE bundle, everything inlined, no imports.
//
// Each IIFE pass is a single entry point, so Rollup inlines all static
// imports (storage.ts, etc.) directly into the output — no shared chunks.

import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve, dirname } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readFileSync, writeFileSync, unlinkSync, mkdirSync, watch as watchDir } from 'fs';
import { execSync, execFileSync } from 'child_process';
import { bumpAllowed } from '../../scripts/version-policy.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const r = (p) => resolve(__dirname, p);

// Stamp the build with the source revision it came from. dist/ is gitignored,
// so a machine that pulls source without rebuilding keeps running an old
// bundle; Settings → About shows these values so that mismatch is visible
// instead of looking like a broken feature. See src/buildInfo.ts.
function git(args) {
  try {
    return execSync(`git ${args}`, { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return ''; // no git available (e.g. building from a source archive)
  }
}

/**
 * Bump the revision once per build, before anything reads the manifest, so the
 * bundle, dist/manifest.json and the zip all carry the new number. Skipped for
 * --watch rebuilds (writing public/manifest.json would retrigger the watcher)
 * and when SKIP_VERSION_BUMP is set (the post-merge hook's rebuild after a
 * pull, which only catches dist/ up with source and isn't a new build).
 * BUMP=minor|major passes through to scripts/bump-version.js.
 *
 * Only on main: a branch or worktree build keeps the current version, and the
 * bump happens when the work is built on main (scripts/version-policy.mjs,
 * design system REL-1). npm run deploy never bumps.
 */
function bumpVersion() {
  const allowed = bumpAllowed(r('../..'));
  if (!allowed.ok) {
    if (!process.env.SKIP_VERSION_BUMP) console.log(`  Version not bumped: ${allowed.why}.`);
    return;
  }
  execFileSync(process.execPath, [r('../../scripts/bump-version.js')], { stdio: 'inherit' });
}

function buildInfo() {
  const manifest = JSON.parse(readFileSync(r('public/manifest.json'), 'utf8'));
  return {
    version: manifest.version || '0.0.0',
    commit: git('rev-parse --short HEAD') || 'unknown',
    commitDate: git('log -1 --format=%cI'),
    dirty: git('status --porcelain') !== '',
    builtAt: Date.now(),
  };
}

/**
 * Bundle src/ui/stylesheet.ts, run it, and write the result to dist/ui.css.
 *
 * Bundled to a temporary file and imported rather than parsed, because the
 * stylesheet is *computed* — the `:root` block is generated from the token
 * objects, so there is nothing to read statically.
 */
async function emitUiStylesheet() {
  const esbuild = await import('esbuild');
  const tmp = r('dist/.ui-stylesheet.mjs');

  await esbuild.build({
    entryPoints: [r('src/ui/stylesheet.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: tmp,
    logLevel: 'warning',
    // The contrast audit is dev-only and would otherwise be a bare
    // `import.meta.env` reference in a plain node import.
    define: { 'import.meta.env.DEV': 'false' },
  });

  try {
    // Cache-busted, or a watch rebuild would re-run the first version forever.
    const mod = await import(pathToFileURL(tmp).href + `?t=${Date.now()}`);
    writeFileSync(r('dist/ui.css'), mod.uiStylesheet({ pageReset: true }), 'utf8');
  } finally {
    try { unlinkSync(tmp); } catch { /* already gone */ }
  }
}

/**
 * Render the user-facing guides in docs/ into dist/help/<slug>.html, via
 * src/helpPages.ts — bundled and run here like the stylesheet above, so
 * `marked` stays a build-time dependency and never reaches the extension.
 */
async function emitHelpPages(version) {
  const esbuild = await import('esbuild');
  const tmp = r('dist/.help-pages.mjs');
  await esbuild.build({
    entryPoints: [r('src/helpPages.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: tmp,
    logLevel: 'warning',
  });
  try {
    const mod = await import(pathToFileURL(tmp).href + `?t=${Date.now()}`);
    mkdirSync(r('dist/help'), { recursive: true });
    for (const page of mod.HELP_PAGES) {
      const md = readFileSync(r(`../../docs/${page.source}`), 'utf8');
      writeFileSync(r(`dist/help/${page.slug}.html`), mod.renderHelpPage(page, md, { version }), 'utf8');
    }
  } finally {
    try { unlinkSync(tmp); } catch { /* already gone */ }
  }
}

let rebuilding = false; // true after the first run: later --watch rebuilds don't bump

async function run() {
  // Restamped on every run, not once at module load: under --watch the process
  // outlives commits, so a stamp captured at startup would report the SHA the
  // watcher started at rather than the one the bundle was built from.
  if (!rebuilding) bumpVersion();
  rebuilding = true;
  const BUILD_INFO = buildInfo();
  // Vite splices `define` values in as raw source text, so the replacement has
  // to be a JS string *literal* — hence the double stringify.
  const define = { __BUILD_INFO__: JSON.stringify(JSON.stringify(BUILD_INFO)) };

  // 1. Dashboard — ES module. This pass clears dist and copies public/ assets.
  await build({
    configFile: false,
    // Vite resolves outDir and publicDir against `root`, which defaults to
    // process.cwd(). Pinning it to this file's directory means the build lands
    // in packages/extension/dist no matter where it was invoked from — the git
    // hooks and the watcher shouldn't depend on the caller's cwd.
    root: r('.'),
    plugins: [react()],
    define,
    build: {
      outDir: 'dist',
      emptyOutDir: true,
      rollupOptions: {
        input: { dashboard: r('src/dashboard/main.tsx') },
        output: {
          format: 'es',
          entryFileNames: '[name].js',
          chunkFileNames: '[name]-chunk.js',
          assetFileNames: '[name].[ext]',
        },
      },
    },
  });

  // 2 & 3. Content and background — self-contained IIFE bundles, no imports.
  for (const name of ['content', 'background']) {
    await build({
      configFile: false,
      root: r('.'),
      define,
      build: {
        outDir: 'dist',
        emptyOutDir: false, // keep dashboard + public assets from pass 1
        rollupOptions: {
          input: r(`src/${name}.ts`),
          output: {
            format: 'iife',
            entryFileNames: `${name}.js`,
            assetFileNames: '[name].[ext]',
            inlineDynamicImports: true,
          },
        },
      },
    });
  }

  // 4. ui.css — the design tokens and component rules, emitted from
  //    src/ui/stylesheet.ts.
  //
  //    The dashboard injects the same stylesheet at runtime (it can import the
  //    module), but the popup is a plain script that cannot. Generating the
  //    file means the popup never holds a hand-copied second set of token
  //    values — which is precisely the drift that left this extension with 100
  //    distinct hex colours and four greys for "muted text".
  await emitUiStylesheet();

  // 5. help/*.html — the webhook guides from docs/, readable inside the
  //    extension (Settings links to them) without access to this repository.
  await emitHelpPages(BUILD_INFO.version);

  console.log('\n✓ Extension build complete (dashboard=ESM, content/background=IIFE)');
  console.log(
    `  v${BUILD_INFO.version} · ${BUILD_INFO.commit}${BUILD_INFO.dirty ? '+local changes' : ''}` +
    `  →  reload the extension at chrome://extensions to pick this up`,
  );
}

// Rebuild on every source change, so dist/ (and therefore Settings → About)
// tracks the working tree instead of whenever someone last remembered to build.
// Chrome still needs a manual reload to pick up the new dist.
function watch() {
  let building = false;
  let pending = false;
  let timer = null;

  const rebuild = async () => {
    if (building) { pending = true; return; }
    building = true;
    try {
      await run();
    } catch (e) {
      // Keep watching — a syntax error mid-edit shouldn't end the session.
      console.error('\n✗ Build failed — dist/ still holds the previous build.\n', e);
    } finally {
      building = false;
      if (pending) { pending = false; rebuild(); }
    }
  };

  const onChange = (_event, file) => {
    // dist/ isn't watched, but editors drop temp files next to the originals.
    if (file && /(^|[\\/])(dist|node_modules)[\\/]/.test(file)) return;
    clearTimeout(timer);
    timer = setTimeout(rebuild, 150); // coalesce the burst a single save emits
  };

  for (const dir of ['src', 'public', '../../docs']) {
    watchDir(r(dir), { recursive: true }, onChange);
  }
  console.log('\n  Watching src/, public/ and docs/ — every save rebuilds dist/. Ctrl+C to stop.');
}

const watching = process.argv.includes('--watch');

run()
  .then(() => { if (watching) watch(); })
  .catch((e) => {
    console.error(e);
    // Under --watch the first build failing is recoverable: start the watcher
    // anyway so saving the fix rebuilds instead of requiring a restart.
    if (!watching) process.exit(1);
    watch();
  });
