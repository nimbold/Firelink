import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepoFile(relativePath) {
  return fs.readFileSync(path.join(repositoryRoot, relativePath), 'utf8');
}

/**
 * Extracts a brace-balanced `{ ... }` block starting at `openBraceIndex`,
 * skipping quoted strings and line or block comments.
 */
function extractBraceBlock(source, openBraceIndex) {
  assert.equal(source[openBraceIndex], '{', 'Expected opening brace at start index');
  let depth = 0;
  let i = openBraceIndex;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i + 2);
      i = nl === -1 ? source.length : nl + 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '\x60') {
      const quote = ch;
      i++;
      while (i < source.length) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(openBraceIndex, i + 1);
    }
    i++;
  }
  throw new Error('Unterminated brace block');
}

function findUnnegatedSigningClaims(text) {
  const forbiddenPositiveClaims = [
    /\bnotarized\b/gi,
    /\bGatekeeper[- ]approved\b/gi,
    /\bDeveloper ID signed\b/gi,
  ];
  const violations = [];
  for (const pattern of forbiddenPositiveClaims) {
    for (const match of text.matchAll(pattern)) {
      const idx = match.index ?? 0;
      const before = text.slice(Math.max(0, idx - 80), idx);
      const lastBoundary = Math.max(
        before.lastIndexOf('.'),
        before.lastIndexOf(';'),
        before.lastIndexOf('\n'),
      );
      const clausePrefix = lastBoundary >= 0 ? before.slice(lastBoundary + 1) : before;
      if (!/\b(not|no|without|never|unnotarized|must not|do not|cannot)\b/i.test(clausePrefix)) {
        const lineEnd = text.indexOf('\n', idx);
        const lineStart = text.lastIndexOf('\n', idx) + 1;
        const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd).trim();
        violations.push(line);
      }
    }
  }
  return violations;
}

test('CI cargo audit gate does not use --ignore or broad audit.toml ignores', () => {
  const ciWorkflow = readRepoFile('.github/workflows/ci.yml').replace(/\\\r?\n\s*/g, ' ');
  const auditInvocations = [...ciWorkflow.matchAll(/\bcargo\s+audit\b[^\n]*/g)].map((m) => m[0]);
  assert.ok(auditInvocations.length > 0, 'Expected `cargo audit` invocation in .github/workflows/ci.yml');
  for (const invocation of auditInvocations) {
    assert.equal(
      /(?:^|\s)(--ignore|-i|--config)(?:\s|=|$)/.test(invocation),
      false,
      `CI cargo audit must not bypass advisories with --ignore/-i/--config: ${invocation}`,
    );
  }

  for (const relAuditToml of [
    '.cargo/audit.toml',
    'audit.toml',
    'src-tauri/.cargo/audit.toml',
    'src-tauri/audit.toml',
  ]) {
    const auditTomlPath = path.join(repositoryRoot, relAuditToml);
    if (!fs.existsSync(auditTomlPath)) continue;
    const auditToml = fs.readFileSync(auditTomlPath, 'utf8');
    assert.equal(
      /(^|\.)\s*ignore\s*=/m.test(auditToml),
      false,
      `${relAuditToml} must not contain an ignore list`,
    );
  }
});

test('live download progress uses React/store state without imperative DOM mutation', () => {
  for (const relativePath of ['src/components/DownloadItem.tsx', 'src/store/downloadStore.ts']) {
    const source = readRepoFile(relativePath);
    assert.equal(
      /document\.(getElementById|querySelector|querySelectorAll)\s*\(/.test(source),
      false,
      `${relativePath} must not query DOM nodes directly for live progress updates`,
    );
    assert.equal(
      /\.style\.(width\s*=|setProperty\s*\()/.test(source),
      false,
      `${relativePath} must not mutate element.style directly`,
    );
    assert.equal(
      /\.(innerHTML|textContent)\s*=/.test(source),
      false,
      `${relativePath} must not assign innerHTML or textContent directly`,
    );
  }
});

test('browser extension captures strip media cookies and gate opt-in auto-start safely', () => {
  const storeSource = readRepoFile('src/store/useDownloadStore.ts');
  const sigMatch = storeSource.match(/handleExtensionDownload:\s*async\s*\([^)]*\)\s*=>\s*\{/);
  assert.ok(sigMatch, 'handleExtensionDownload must exist in src/store/useDownloadStore.ts');
  const openBrace = sigMatch.index + sigMatch[0].length - 1;
  const body = extractBraceBlock(storeSource, openBrace);
  assert.ok(
    body.includes('openAddModalWithUrls('),
    'handleExtensionDownload must route captures through openAddModalWithUrls',
  );
  assert.ok(
    body.includes('.media === true') && body.includes('stripSensitiveMediaHeaders'),
    'handleExtensionDownload must strip cookies/sensitive headers for media captures',
  );
  assert.ok(
    body.includes('isEligibleForAutoStart(') && body.includes('executeAutoStartExtensionDownload('),
    'handleExtensionDownload must gate any direct auto-start through isEligibleForAutoStart and executeAutoStartExtensionDownload',
  );

  const autoStartSource = readRepoFile('src/utils/autoStartDownload.ts');
  const eligibilityMatch = autoStartSource.match(/export const isEligibleForAutoStart\s*=\s*\([^)]*\)[^=]*=>\s*\{/);
  assert.ok(eligibilityMatch, 'isEligibleForAutoStart must exist in src/utils/autoStartDownload.ts');
  const eligibilityBody = extractBraceBlock(
    autoStartSource,
    eligibilityMatch.index + eligibilityMatch[0].length - 1,
  );
  assert.ok(
    eligibilityBody.includes('settings.autoStartDownloads')
      && eligibilityBody.includes('settings.askWhereToSaveEachFile'),
    'isEligibleForAutoStart must require autoStartDownloads and yield to askWhereToSaveEachFile',
  );
  assert.ok(
    eligibilityBody.includes('request.silent !== true')
      && eligibilityBody.includes('request.media === true')
      && eligibilityBody.includes('request.batch === true')
      && eligibilityBody.includes('isMediaUrl(')
      && eligibilityBody.includes('isDirectMediaManifestUrl('),
    'isEligibleForAutoStart must reject manual, media, manifest, and batch captures',
  );
});

test('release and README docs do not make false code-signing or notarization claims', () => {
  for (const relativePath of ['README.md', 'RELEASE.md']) {
    if (!fs.existsSync(path.join(repositoryRoot, relativePath))) continue;
    const violations = findUnnegatedSigningClaims(readRepoFile(relativePath));
    assert.deepEqual(
      violations,
      [],
      `${relativePath} contains unnegated signing claim(s): ${violations.join(' | ')}`,
    );
  }
  // Self-test: a second unnegated claim after a negated claim on an earlier line must be caught.
  const synthetic = 'macOS builds are not notarized.\nWindows builds are notarized and Gatekeeper-approved.';
  assert.equal(findUnnegatedSigningClaims(synthetic).length, 2);
});

test('release builds never resolve bundled engines from CWD or ambient PATH', () => {
  const enginesSource = readRepoFile('src-tauri/src/engines.rs');

  const resolveMatch = enginesSource.match(/pub fn resolve_bundled_binary_path\b[\s\S]*?\)\s*->[^{]*\{/);
  assert.ok(resolveMatch, 'resolve_bundled_binary_path must exist in src-tauri/src/engines.rs');
  const resolveBody = extractBraceBlock(enginesSource, resolveMatch.index + resolveMatch[0].length - 1);
  assert.equal(
    /\bvar(?:_os)?\s*\(\s*"PATH"\s*\)/.test(resolveBody),
    false,
    'resolve_bundled_binary_path must never read ambient PATH',
  );

  const devCandMatch = enginesSource.match(/fn development_candidates_for_runtime\b[\s\S]*?\)\s*->[^{]*\{/);
  assert.ok(devCandMatch, 'development_candidates_for_runtime must exist in src-tauri/src/engines.rs');
  const devCandBody = extractBraceBlock(enginesSource, devCandMatch.index + devCandMatch[0].length - 1);
  const nonDebugMatch = devCandBody.match(/#\[cfg\(not\(debug_assertions\)\)\]\s*\{/);
  assert.ok(nonDebugMatch, 'development_candidates_for_runtime must have #[cfg(not(debug_assertions))] block');
  const nonDebugBlock = extractBraceBlock(
    devCandBody,
    nonDebugMatch.index + nonDebugMatch[0].length - 1,
  );
  assert.ok(
    nonDebugBlock.includes('Vec::new()') && !nonDebugBlock.includes('development_candidates('),
    '#[cfg(not(debug_assertions))] branch must return Vec::new() without calling development_candidates',
  );
});

test('AGENTS.md does not contain stale hardcoded release version snapshots', () => {
  const agentsPath = path.join(repositoryRoot, 'AGENTS.md');
  if (!fs.existsSync(agentsPath)) return;
  const agentsText = fs.readFileSync(agentsPath, 'utf8');
  const pkgVersion = JSON.parse(readRepoFile('package.json')).version;
  for (const match of agentsText.matchAll(/\bFirelink\s+v?(\d+\.\d+\.\d+)\b/g)) {
    assert.equal(
      match[1],
      pkgVersion,
      `AGENTS.md hardcoded version ${match[1]} drifted from package.json (${pkgVersion})`,
    );
  }
});

test('ExtensionDownloadRequest remains an exact alias of generated ExtensionDownload binding', () => {
  const storeSource = readRepoFile('src/store/useDownloadStore.ts');
  assert.match(
    storeSource,
    /export\s+type\s+ExtensionDownloadRequest\s*=\s*ExtensionDownload\s*;/,
    'ExtensionDownloadRequest must remain an exact alias of generated ExtensionDownload binding',
  );
});

test('src-tauri/src/lib.rs top-level unit test module is not gated by target_os', () => {
  const libSource = readRepoFile('src-tauri/src/lib.rs');
  const modMatch = libSource.match(/\n((?:#\[[^\n]+\]\s*)*)mod\s+tests\s*\{/);
  assert.ok(modMatch, 'Expected top-level mod tests in src-tauri/src/lib.rs');
  const attrs = modMatch[1];
  assert.equal(
    /\btarget_os\b/.test(attrs),
    false,
    `src-tauri/src/lib.rs mod tests must not be gated by target_os (found: ${attrs.trim()})`,
  );
});

test('keychain IPC commands isolate blocking credential-store I/O onto spawn_blocking', () => {
  const libSource = readRepoFile('src-tauri/src/lib.rs');
  const commands = [
    'authorize_keychain_access',
    'set_keychain_password',
    'get_keychain_password',
    'delete_keychain_password',
    'save_site_login',
    'delete_site_login',
    'hydrate_extension_pairing_token',
    'regenerate_pairing_token',
    'grant_keychain_access',
  ];
  for (const name of commands) {
    const pattern = new RegExp(`#\\[tauri::command(\\(async\\))?\\]\\s*(async\\s+)?fn\\s+${name}\\b[\\s\\S]*?\\)\\s*->[^{]*\\{`);
    const match = libSource.match(pattern);
    assert.ok(match, `Expected Tauri command ${name} in src-tauri/src/lib.rs`);
    assert.equal(
      match[1],
      undefined,
      `${name} must not use #[tauri::command(async)] on a sync fn (which runs on Tokio async workers instead of spawn_blocking)`,
    );
    assert.ok(
      match[2],
      `${name} must be an async fn that offloads blocking credential-store work onto spawn_blocking`,
    );
    const openBrace = match.index + match[0].length - 1;
    const body = extractBraceBlock(libSource, openBrace);
    assert.ok(
      body.includes('spawn_blocking('),
      `${name} must isolate blocking DB/keychain I/O with spawn_blocking`,
    );
  }
});

test('grant_keychain_access_blocking does not hold SQLite DbState lock across OS Keychain calls', () => {
  const libSource = readRepoFile('src-tauri/src/lib.rs');
  const match = libSource.match(/fn\s+grant_keychain_access_blocking\b[\s\S]*?\)\s*->[^{]*\{/);
  assert.ok(match, 'Expected grant_keychain_access_blocking in src-tauri/src/lib.rs');
  const openBrace = match.index + match[0].length - 1;
  const body = extractBraceBlock(libSource, openBrace);
  assert.ok(
    body.includes('migrate_legacy_pairing_token_without_holding_db('),
    'grant_keychain_access_blocking must use migrate_legacy_pairing_token_without_holding_db',
  );
  assert.equal(
    /\bmigrate_legacy_pairing_token\s*\(/.test(body),
    false,
    'grant_keychain_access_blocking must not call migrate_legacy_pairing_token while holding DbState lock',
  );
});

test('bundled Fontsource v6 stylesheets stay compatible with Tauri font-src CSP and CSS stacks', () => {
  const tauriConf = JSON.parse(readRepoFile('src-tauri/tauri.conf.json'));
  const csp = String(tauriConf?.app?.security?.csp ?? '');
  const fontSrcMatch = csp.match(/\bfont-src\s+([^;]+)/i);
  assert.ok(fontSrcMatch, 'tauri.conf.json must declare a font-src CSP directive');

  if (!/\bdata:/i.test(fontSrcMatch[1])) {
    const viteConfig = readRepoFile('vite.config.ts');
    assert.match(
      viteConfig,
      /assetsInlineLimit\s*:\s*\([^)]*\)\s*=>[\s\S]*?woff2[\s\S]*?\?\s*false\s*:\s*undefined/,
      'vite.config.ts must disable data: URI inlining for webfont assets when Tauri font-src disallows data:',
    );
  }

  const indexCss = readRepoFile('src/index.css');
  const bundledFonts = [
    ['@fontsource-variable/inter', 'Inter Variable'],
    ['@fontsource-variable/outfit', 'Outfit Variable'],
    ['@fontsource-variable/roboto', 'Roboto Variable'],
    ['@fontsource-variable/vazirmatn', 'Vazirmatn Variable'],
    ['@fontsource-variable/noto-sans-hebrew', 'Noto Sans Hebrew Variable'],
  ];

  for (const [pkg, family] of bundledFonts) {
    assert.ok(
      indexCss.includes(`"${family}"`),
      `src/index.css must reference "${family}"`,
    );
    const pkgDir = path.join(repositoryRoot, 'node_modules', ...pkg.split('/'));
    const pkgJson = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
    assert.ok(
      pkgJson.exports?.['./wght.css'],
      `${pkg} must explicitly export ./wght.css`,
    );
    const wghtCss = fs.readFileSync(path.join(pkgDir, 'wght.css'), 'utf8');
    assert.match(
      wghtCss,
      new RegExp(`font-family:\\s*['"]${family}['"]`),
      `${pkg}/wght.css must declare font-family '${family}'`,
    );
    assert.doesNotMatch(
      wghtCss,
      /\.woff['")]/,
      `${pkg}/wght.css must only reference WOFF2 assets`,
    );
  }
});

test('UI CSS custom properties, theme tokens, and container queries stay defined across all themes', () => {
  const indexCss = readRepoFile('src/index.css');

  // 1. Every theme block must define core surface and accent tokens.
  const requiredThemeTokens = [
    '--bg-modal',
    '--bg-modal-accent',
    '--surface-overlay',
    '--accent-color',
    '--accent-text',
    '--accent-foreground',
  ];
  for (const selector of ['.theme-light', '.theme-dark', '.theme-dracula', '.theme-nord']) {
    const start = indexCss.indexOf(`${selector} {`);
    assert.notEqual(start, -1, `src/index.css must define ${selector}`);
    const block = extractBraceBlock(indexCss, indexCss.indexOf('{', start));
    for (const token of requiredThemeTokens) {
      assert.ok(
        block.includes(`${token}:`),
        `${selector} must define ${token}`,
      );
    }
  }

  // 2. No undefined var(--...) references in src/index.css (excluding runtime inline vars).
  const definedVars = new Set([...indexCss.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)].map(m => m[1]));
  const runtimeInlineVars = new Set([
    '--properties-window-control-rail-width',
    '--window-control-reveal-offset',
    '--column-justify',
  ]);
  const undefinedVars = [];
  for (const match of indexCss.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    const name = match[1];
    if (!definedVars.has(name) && !runtimeInlineVars.has(name)) {
      undefinedVars.push(name);
    }
  }
  assert.deepEqual(
    [...new Set(undefinedVars)],
    [],
    `Undefined CSS variables referenced in src/index.css: ${undefinedVars.join(', ')}`,
  );

  // 3. StatusBar must query ancestor app-workspace rather than self-querying.
  assert.doesNotMatch(
    indexCss,
    /@container\s+app-statusbar\b/,
    'StatusBar must query @container app-workspace instead of self-querying app-statusbar',
  );

  // 4. Theme color utility classes in src/**/*.tsx must correspond to @theme color tokens.
  const themeStart = indexCss.indexOf('@theme {');
  assert.notEqual(themeStart, -1, 'src/index.css must declare @theme');
  const themeBlock = extractBraceBlock(indexCss, indexCss.indexOf('{', themeStart));
  const themeColors = new Set(
    [...themeBlock.matchAll(/--color-([a-zA-Z0-9_-]+)\s*:/g)].map(m => m[1]),
  );

  const forbiddenLegacyUtilities = [
    'bg-modal-bg',
    'bg-bg-primary',
    'bg-bg-secondary',
    'bg-surface-hover',
    'border-accent-color',
    'text-accent-color',
    'bg-accent-color',
  ];
  const walkTsx = (dir) => {
    const entries = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) entries.push(...walkTsx(fullPath));
      else if (entry.name.endsWith('.tsx') && !entry.name.includes('.test.')) entries.push(fullPath);
    }
    return entries;
  };
  for (const file of walkTsx(path.join(repositoryRoot, 'src'))) {
    const source = fs.readFileSync(file, 'utf8');
    const rel = path.relative(repositoryRoot, file);
    for (const bad of forbiddenLegacyUtilities) {
      assert.equal(
        new RegExp(`\\b${bad}\\b`).test(source),
        false,
        `${rel} must not use undefined Tailwind theme class "${bad}"`,
      );
    }
    for (const m of source.matchAll(/\b(?:bg|text|border)-(bg-[a-z-]+|surface-[a-z-]+|modal-[a-z-]+)\b/g)) {
      const token = m[1];
      assert.ok(
        themeColors.has(token),
        `${rel} references undefined theme color token "${token}" (missing --color-${token} in @theme)`,
      );
    }
  }
});
