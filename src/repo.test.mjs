// Checks on the repo itself, not on the release script.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.join(import.meta.dirname, '..');
const NODE = '26.x';

function read(file) {
  return fs.readFileSync(path.join(root, file), 'utf8');
}

function yamlFiles() {
  return ['.github/workflows', 'templates'].flatMap((dir) =>
    fs
      .readdirSync(path.join(root, dir))
      .filter((name) => /\.ya?ml$/.test(name))
      .map((name) => `${dir}/${name}`),
  );
}

// Each node-version the file sets: "node-version: 26.x" on one line, or the
// default of a "node-version:" input. Values from ${{ }} are skipped.
function nodeVersions(text) {
  const lines = text.split('\n');
  const found = [];
  lines.forEach((line, i) => {
    const match = /^(\s*)node-version:\s*(.*)$/.exec(line);
    if (!match) {
      return;
    }
    const [, indent, value] = match;
    if (value !== '') {
      found.push({ line: i + 1, value });
      return;
    }
    for (let j = i + 1; j < lines.length; j++) {
      const next = lines[j];
      if (next.trim() === '') {
        continue;
      }
      if (next.length - next.trimStart().length <= indent.length) {
        break;
      }
      const def = /^\s*default:\s*(.*)$/.exec(next);
      if (def) {
        found.push({ line: j + 1, value: def[1] });
        break;
      }
    }
  });
  return found.filter(({ value }) => !value.startsWith('${{'));
}

test(`workflows and templates use Node.js ${NODE}`, () => {
  const wrong = [];
  for (const file of [...yamlFiles(), 'README.md']) {
    for (const { line, value } of nodeVersions(read(file))) {
      if (value.replace(/['"]/g, '') !== NODE) {
        wrong.push(`${file}:${line}: ${value}`);
      }
    }
  }
  assert.deepEqual(wrong, [], `Use node-version ${NODE}, not:\n${wrong.join('\n')}`);
});

test(`the README says the node-version default is ${NODE}`, () => {
  const row = read('README.md')
    .split('\n')
    .find((line) => line.startsWith('| `node-version` |'));
  assert.ok(row, 'README.md has no row for node-version');
  assert.match(row, new RegExp(`^\\| \`node-version\` \\| \`${NODE.replace('.', '\\.')}\` \\|`));
});

test(`package.json engines asks for Node.js ${NODE}`, () => {
  assert.equal(JSON.parse(read('package.json')).engines?.node, `>=${NODE.replace(/\.x$/, '')}`);
});

test('no .agentctl files are committed', (t) => {
  let tracked;
  try {
    tracked = execFileSync('git', ['ls-files', '--', '.agentctl'], { cwd: root, encoding: 'utf8' });
  } catch {
    t.skip('not a git checkout');
    return;
  }
  assert.equal(tracked.trim(), '', 'Remove the .agentctl files from git: git rm --cached -r .agentctl');
});
