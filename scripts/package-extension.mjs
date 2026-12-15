#!/usr/bin/env node
// Release step: build the extension, produce the Chrome Web Store upload zip at
// <repo>/dist/<name>-<version>.zip, then upload it and submit it for review
// (scripts/publish-extension.mjs). `npm run deploy`. On a successful submit it
// commits the zip and tags that commit v<version> (scripts/release-tag.mjs) —
// locally only, nothing is pushed.
//
// It ships the COMMITTED version and never bumps it: `npm run build` on main
// does that, and the bump is committed with the change. It refuses a side
// branch, uncommitted changes in what ships, and a version already released
// from another commit (scripts/version-policy.mjs, design system REL-1).
//
//   --no-publish   build and zip only (what `npm run package` used to do)
//   --staged       after approval, hold the release until you click Publish
//   --skip-tests   don't run the full test suite first (emergency only)
//
// Run it deliberately before a submission — NOT from a git hook. It builds
// here, on demand, so the zip always holds the current source and its
// filename reflects the manifest that actually went into the archive.
//
// Two things this script exists to get right, both of which are easy to botch
// by hand and invisible until the Web Store rejects the upload:
//
//   1. manifest.json must sit at the ARCHIVE ROOT. Zipping the dist folder
//      itself nests everything one level down and CWS reports the manifest as
//      missing or unreadable.
//   2. The `key` field must not ship. See PROD_EXTENSION_ID below.
//   3. oauth2.client_id must be the client registered against the PRODUCTION
//      item id, not the development one. See PROD_OAUTH_CLIENT_ID below.

import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from 'fs';
import { join, dirname, resolve, relative } from 'path';
import { fileURLToPath } from 'url';
import { createZip } from './zip.mjs';
import { commitAndTag } from './release-tag.mjs';
import { releaseBlockers } from './version-policy.mjs';
import {
  PROD_EXTENSION_ID, loadCredentials, publish, printSetupHelp, PublishError,
} from './publish-extension.mjs';

const args = new Set(process.argv.slice(2));
const shouldPublish = !args.has('--no-publish');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const extDir = join(root, 'packages', 'extension');
const distDir = join(extDir, 'dist');
const outDir = join(root, 'dist');

// PROD_EXTENSION_ID (imported) is the Web Store item this package is destined
// for. The archive itself carries no identity, because `key` is stripped below.

// The "Chrome Extension" OAuth client registered against PROD_EXTENSION_ID.
//
// WHY IT IS SWAPPED HERE. A Chrome Extension OAuth client is bound to one Item
// ID. public/manifest.json carries the client for the DEVELOPMENT item (the one
// `key` pins), because that is the id an unpacked build actually runs under —
// swapping it at source would break Drive sync for every local build in
// exchange for fixing it once at release. So dist/ keeps the dev client and
// only the packaged copy gets the production one, exactly like `key`.
//
// The failure this prevents is silent and late: an upload with the dev client
// installs fine, and Drive sync then fails at first connect for every customer
// with bad_client_id, days after the release went out.
//
// NOT covered here: drive.ts's WEB_APP_CLIENT_ID (the launchWebAuthFlow
// fallback for Edge and Chrome profiles that aren't signed in). That client is
// a "Web application" type and is not bound to an Item ID, so the constant is
// correct as-is — but it authorises by redirect URI, so the production item's
// https://<id>.chromiumapp.org/ has to be listed under its Authorized redirect
// URIs in the Cloud Console. That is a console change, not a code one; the
// reminder is printed at the end of a successful package.
const PROD_OAUTH_CLIENT_ID = '280559630109-tssahm5j80tb7730vh1v73sfebu04pal.apps.googleusercontent.com';

/** Every file under `dir`, as forward-slash paths relative to it, sorted. */
function walk(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const abs = join(dir, entry);
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (statSync(abs).isDirectory()) out.push(...walk(abs, rel));
    else out.push(rel);
  }
  return out.sort();
}

/** Collect every asset path the manifest points at, wherever it is nested. */
function referencedPaths(node, found = new Set()) {
  if (typeof node === 'string') {
    if (/\.(js|css|html|png|json)$/.test(node)) found.add(node);
  } else if (node && typeof node === 'object') {
    for (const value of Object.values(node)) referencedPaths(value, found);
  }
  return found;
}

function fail(message) {
  console.error(`\n  x ${message}\n`);
  process.exit(1);
}

// Before anything else, when this will publish: the committed version may go
// out only from main, with what ships committed, and only if it hasn't been
// released from another commit (scripts/version-policy.mjs). The deploy no
// longer bumps, so a change committed without its bump stops here instead of
// reaching the store under an old number. --no-publish (zip only) skips this.
const SHIPPED = ['packages/extension', 'packages/shared', 'scripts'];
if (shouldPublish) {
  const committed = JSON.parse(readFileSync(join(extDir, 'public', 'manifest.json'), 'utf8')).version;
  const reasons = releaseBlockers(root, committed, { paths: SHIPPED });
  if (reasons.length) fail(`Not deploying v${committed}:\n    - ${reasons.join('\n    - ')}`);
}

// 0. The FULL test suite must pass before anything is packaged or uploaded —
//    this is the one place it runs. Feature work runs only the tests it adds or
//    touches (to save time and tokens); the nightly deploy runs everything, so
//    anything those narrower runs missed is caught before it ships. The
//    security tests (every test named "security: …",
//    docs/SECURITY_REVIEW_2026-12-03.md) are part of the suite.
//    --skip-tests (or the older --skip-security-tests) is for an emergency only.
if (!args.has('--skip-tests') && !args.has('--skip-security-tests')) {
  console.log('  Running the full test suite ...\n');
  try {
    execFileSync(process.execPath, [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run'], { cwd: extDir, stdio: 'inherit' });
  } catch {
    fail('The test suite failed. Nothing was packaged or uploaded.');
  }
}

// 1. Build at the committed version. A deploy never bumps (scripts/version-
//    policy.mjs, design system REL-1): the bump was made by `npm run build` on
//    main and committed with the change. build.mjs pins its own root, so the
//    cwd here doesn't matter.
console.log('  Building extension ...\n');
execFileSync(process.execPath, [join(extDir, 'build.mjs')], {
  stdio: 'inherit',
  env: { ...process.env, SKIP_VERSION_BUMP: '1' },
});

if (!existsSync(join(distDir, 'manifest.json'))) {
  fail(`Build produced no manifest at ${relative(root, join(distDir, 'manifest.json'))}`);
}

// 2. Read the built manifest and strip `key` for the packaged copy only.
//
// WHY: `key` pins the extension ID for locally loaded unpacked builds, which is
// what keeps the dev ID stable across reloads. The Web Store assigns identity
// from the registered item instead, and rejects an upload whose key doesn't
// match that item — the key in public/manifest.json belongs to a different,
// development item. Stripping it here leaves packages/extension/dist untouched,
// so loading dist unpacked still gets its pinned dev ID.
const manifest = JSON.parse(readFileSync(join(distDir, 'manifest.json'), 'utf8'));
const version = manifest.version;
if (!version) fail('Built manifest has no version field.');

const hadKey = 'key' in manifest;
delete manifest.key;

// Swap the dev OAuth client for the production one. A build with no oauth2
// block at all would ship a package where Drive sync can never be configured,
// so that's a hard stop rather than something to paper over.
const devClientId = manifest.oauth2?.client_id;
if (!devClientId) fail('Built manifest has no oauth2.client_id to replace with the production client.');
manifest.oauth2 = { ...manifest.oauth2, client_id: PROD_OAUTH_CLIENT_ID };

const packagedManifest = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');

// 3. Gather entries, substituting the stripped manifest.
const names = walk(distDir);
const files = names.map((name) => ({
  name,
  data: name === 'manifest.json' ? packagedManifest : readFileSync(join(distDir, name)),
}));

// 4. Refuse to ship a broken package. Each of these has a matching failure mode
//    that only shows up after upload, or worse, after install.
if (!names.includes('manifest.json')) fail('manifest.json is not at the archive root.');

const missing = [...referencedPaths(manifest)].filter((p) => !names.includes(p));
if (missing.length) {
  fail(`Manifest references files that are not in the build:\n    ${missing.join('\n    ')}`);
}

// Assert against the bytes that actually go into the zip, not the object they
// were serialised from — this is the last point where a mistake is still cheap.
const roundTripped = JSON.parse(packagedManifest.toString('utf8'));
if ('key' in roundTripped) fail('`key` survived into the packaged manifest.');
if (roundTripped.oauth2?.client_id !== PROD_OAUTH_CLIENT_ID) {
  fail(`Packaged manifest carries OAuth client ${roundTripped.oauth2?.client_id || '(none)'}, not the production one.`);
}

// 5. Write the archive.
mkdirSync(outDir, { recursive: true });
const pkgName = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name;
const outFile = join(outDir, `${pkgName}-${version}.zip`);
const replaced = existsSync(outFile);
writeFileSync(outFile, createZip(files));

const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
console.log(`\n  Packaged ${files.length} files -> ${relative(root, outFile).replace(/\\/g, '/')}` +
            `  (${kb(statSync(outFile).size)})${replaced ? '  [replaced]' : ''}`);
console.log(`  v${version}` + (hadKey ? '  ·  `key` stripped for upload' : ''));
console.log(`  OAuth client  ${devClientId}`);
console.log(`             ->  ${PROD_OAUTH_CLIENT_ID}  (production item)`);
console.log(`\n  Web Store item ${PROD_EXTENSION_ID}`);
console.log(`  Cloud Console must also list https://${PROD_EXTENSION_ID}.chromiumapp.org/ under the`);
console.log('  "Web application" client\'s Authorized redirect URIs — that is the Edge fallback path.');
console.log('  Local dev is unaffected — load packages/extension/dist unpacked as before.\n');

// 6. Upload and submit. A machine with no credentials still gets its zip, with
//    a note on what's missing, but exits non-zero: `deploy` didn't deploy.
if (shouldPublish) {
  const outRel = relative(root, outFile).replace(/\\/g, '/');
  const loaded = loadCredentials();
  if (loaded.missing) {
    printSetupHelp(loaded.missing);
    console.log(`  The zip is ready to upload by hand: ${outRel}\n`);
    process.exit(1);
  }
  try {
    const r = await publish({
      creds: loaded.creds,
      itemId: PROD_EXTENSION_ID,
      zipPath: outFile,
      expectedVersion: version,
      staged: args.has('--staged'),
    });
    console.log(`  Submitted v${r.version} to the Chrome Web Store: ${r.state}`);
    for (const w of r.warnings) console.log(`  ! ${w.reason}: ${w.description}`);
    console.log('');
  } catch (e) {
    console.error(`\n  x Publish failed: ${e instanceof PublishError ? e.message : e.stack}`);
    console.error(`    The zip is still at ${outRel}\n`);
    process.exit(1);
  }

  // 7. Record what went out: commit the version bump + zip, tag it v<version>.
  commitAndTag({
    root,
    version,
    paths: [
      outFile,
      join(root, 'package.json'),
      join(extDir, 'package.json'),
      join(root, 'packages', 'dashboard', 'package.json'),
      join(extDir, 'public', 'manifest.json'),
    ],
  });
}
