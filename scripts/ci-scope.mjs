import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const primaryNode = '24.22.3';
const compatibilityNodes = ['22.23.5', '26.13.1'];
const documentation = new Set([
  'README.md',
  'CHANGELOG.md',
  'RELEASE.md',
  'TAURI3_SPIKE.md',
  'YouTube_media_download_handoff.md',
  'scripts/aria2/README.md',
  'src-tauri/SECURITY_AUDIT.md',
  'src-tauri/tests/README.md',
]);

const ciConfiguration = /^(?:\.github\/workflows\/|scripts\/ci-scope(?:\.mjs|\.node-test\.js)$)/;
const nodeTooling = /(?:^|\/)(?:package(?:-lock)?\.json|npm-shrinkwrap\.json|\.npmrc|\.node-version|\.nvmrc|\.tool-versions|(?:vite|vitest|postcss|tailwind)\.config\.[^/]+|tsconfig(?:\.[^/]*)?\.json)$/;
const rustDependencies = /(?:^|\/)(?:Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|\.cargo\/)/;

export function classifyCi(event, files) {
  if (event === 'schedule') {
    return { desktop: false, audit: true, nodes: compatibilityNodes };
  }

  if (files === null) {
    return { desktop: true, audit: true, nodes: [primaryNode, ...compatibilityNodes] };
  }

  const audit = files.some(file => rustDependencies.test(file) || ciConfiguration.test(file));
  const compatibility = files.some(file => nodeTooling.test(file)
    || /^scripts\/.*\.[cm]?js$/.test(file) || ciConfiguration.test(file));
  // Only known documentation paths can skip the native matrix. Some Markdown
  // is a package input, including THIRD_PARTY_NOTICES.md.
  const desktop = files.some(file => !documentation.has(file) && !/^docs\/.+\.md$/.test(file));
  return { desktop, audit, nodes: compatibility ? [primaryNode, ...compatibilityNodes] : [primaryNode] };
}

function changedFiles(base) {
  if (!/^[0-9a-f]{40}$/.test(base ?? '') || /^0+$/.test(base)) return null;
  const git = (args, options) => execFileSync('git', args, { timeout: 30_000, ...options });

  try {
    try {
      git(['cat-file', '-e', `${base}^{commit}`], { stdio: 'ignore' });
    } catch {
      git(['fetch', '--no-tags', '--depth=1', '--filter=blob:none', 'origin', base], { stdio: 'ignore' });
    }
    // Comparing the tested tree against the event base covers multi-commit
    // pushes and the PR merge checkout. Keep both sides of a rename visible.
    return git(['diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'], {
      encoding: 'utf8',
      maxBuffer: 8 * 1024 * 1024,
    }).split('\0').filter(Boolean);
  } catch {
    console.warn('Changed files could not be determined. Running the full CI matrix.');
    return null;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { GITHUB_EVENT_NAME: event, CI_BASE_SHA: base, GITHUB_OUTPUT: output } = process.env;
  const files = event === 'push' || event === 'pull_request' ? changedFiles(base) : null;
  const { desktop, audit, nodes } = classifyCi(event, files);
  const lines = `desktop=${desktop}\naudit=${audit}\nnode_versions=${JSON.stringify(nodes)}\n`;
  if (output) appendFileSync(output, lines);
  else process.stdout.write(lines);
}
