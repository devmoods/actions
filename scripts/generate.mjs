// Writes the workflows in .github/workflows from templates/, with the files
// named on "#include <file>" lines copied in. The workflows run in other
// repos, which can not check out this repo, so they carry the script.
//
//   node scripts/generate.mjs           write the workflows
//   node scripts/generate.mjs --check   fail when they are not up to date

import fs from 'node:fs';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const DELIMITER = 'DEVMOODS_RELEASE_MJS';

export function generate(template, name) {
  const lines = template.split('\n').flatMap((line) => {
    const match = /^(\s*)#include (\S+)$/.exec(line);
    if (!match) {
      return [line];
    }
    const [, indent, file] = match;
    const content = fs.readFileSync(path.join(root, file), 'utf8').replace(/\n$/, '');
    // The heredoc ends at a line with only the delimiter
    if (content.split('\n').some((l) => l.trim() === DELIMITER)) {
      throw new Error(`${file} has a line with only ${DELIMITER}`);
    }
    // GitHub Actions would read ${{ }} in a run: block as an expression
    if (content.includes('${{')) {
      throw new Error(`${file} has \${{, which GitHub Actions would read as an expression`);
    }
    // Empty lines stay empty, so YAML keeps them in the block
    return content.split('\n').map((l) => (l === '' ? '' : `${indent}${l}`));
  });
  return [
    `# Made from templates/${name} by scripts/generate.mjs. Do not edit: edit`,
    '# the template or src/release.mjs, and run `node scripts/generate.mjs`.',
    '',
    ...lines,
  ].join('\n');
}

const check = process.argv.includes('--check');
const stale = [];
for (const name of fs.readdirSync(path.join(root, 'templates')).sort()) {
  const output = generate(fs.readFileSync(path.join(root, 'templates', name), 'utf8'), name);
  const target = path.join(root, '.github', 'workflows', name);
  const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : null;
  if (current === output) {
    continue;
  }
  if (check) {
    stale.push(`.github/workflows/${name}`);
  } else {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, output);
    console.log(`Wrote .github/workflows/${name}`);
  }
}
if (stale.length > 0) {
  console.error(`Not up to date: ${stale.join(', ')}. Run node scripts/generate.mjs.`);
  process.exit(1);
}
