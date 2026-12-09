import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  ReleaseError,
  asPacked,
  bumpVersions,
  checkFileList,
  checkManifest,
  checkNpmVersion,
  checkPackages,
  checkTarballs,
  createReleases,
  expandPattern,
  incVersion,
  main,
  normalizeRepositoryUrl,
  npmView,
  parseFiles,
  parseReleases,
  parseRequest,
  plan,
  planBumps,
  readPackages,
  releaseNotes,
  selectMissing,
  tarballName,
  updateJsonFile,
} from './release.mjs';

const REPO = 'devmoods/example';
const SHA = 'a'.repeat(40);
const OTHER_SHA = 'b'.repeat(40);
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
};

let root;
let temp;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'release-root-'));
  temp = fs.mkdtempSync(path.join(os.tmpdir(), 'release-temp-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(temp, { recursive: true, force: true });
});

function write(file, content) {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), content);
}

function writePackage(dir, pkg) {
  const name = pkg.name ?? `@devmoods/${path.basename(dir)}`;
  const repository = { type: 'git', url: `https://github.com/${REPO}.git` };
  if (dir !== '.') {
    repository.directory = dir;
  }
  write(
    dir === '.' ? 'package.json' : `${dir}/package.json`,
    `${JSON.stringify({ name, version: '1.0.0', repository, ...pkg }, null, 2)}\n`,
  );
}

function git(...args) {
  return execFileSync('git', args, { cwd: root, env: { ...process.env, ...GIT_ENV }, encoding: 'utf8' }).trim();
}

function commit(message) {
  git('add', '-A');
  git('commit', '-q', '--allow-empty', '-m', message);
  return git('rev-parse', 'HEAD');
}

/**
 * A fake for gh and npm. tags maps tag to commit, npm maps name@version to
 * gitHead (or null for no gitHead), releases is a Set of tags with a release.
 */
function fakeWorld({ tags = {}, npm = {}, releases = new Set(), failNpm = false, notes = 'Notes from GitHub' } = {}) {
  const calls = [];
  const fake = (command, args) => {
    calls.push([command, ...args]);
    if (command === 'npm' && args[0] === 'view') {
      if (failNpm) {
        return { status: 1, stdout: '', stderr: 'npm error code ETIMEDOUT' };
      }
      const spec = args[1];
      if (spec in npm) {
        const version = spec.slice(spec.lastIndexOf('@') + 1);
        const out = npm[spec] ? { version, gitHead: npm[spec] } : version;
        return { status: 0, stdout: JSON.stringify(out), stderr: '' };
      }
      return { status: 1, stdout: JSON.stringify({ error: { code: 'E404' } }), stderr: 'npm error 404' };
    }
    if (command === 'npm' && args[0] === '--version') {
      return { status: 0, stdout: '11.6.0\n', stderr: '' };
    }
    if (command === 'npm' && args[0] === 'publish') {
      return { status: 0, stdout: '', stderr: '' };
    }
    if (command === 'gh' && args[0] === 'api') {
      const endpoint = args[1];
      let m = /^repos\/[^/]+\/[^/]+\/git\/matching-refs\/tags\/(.+)$/.exec(endpoint);
      if (m) {
        const found = Object.keys(tags)
          .filter((t) => t.startsWith(m[1]))
          .map((t) => ({ ref: `refs/tags/${t}` }));
        return { status: 0, stdout: JSON.stringify(found), stderr: '' };
      }
      m = /^repos\/[^/]+\/[^/]+\/commits\/refs\/tags\/(.+)$/.exec(endpoint);
      if (m) {
        return { status: 0, stdout: JSON.stringify({ sha: tags[m[1]] }), stderr: '' };
      }
      m = /^repos\/[^/]+\/[^/]+\/releases\/tags\/(.+)$/.exec(endpoint);
      if (m) {
        return releases.has(m[1])
          ? { status: 0, stdout: '{}', stderr: '' }
          : { status: 1, stdout: '{"message":"Not Found","status":"404"}', stderr: 'gh: Not Found (HTTP 404)' };
      }
      if (endpoint.endsWith('/releases/generate-notes')) {
        return { status: 0, stdout: `${notes}\n`, stderr: '' };
      }
    }
    if (command === 'gh' && args[0] === 'release' && args[1] === 'create') {
      releases.add(args[2]);
      tags[args[2]] = args[args.indexOf('--target') + 1];
      return { status: 0, stdout: '', stderr: '' };
    }
    throw new Error(`Unexpected call: ${command} ${args.join(' ')}`);
  };
  const logs = [];
  return {
    calls,
    logs,
    tags,
    releases,
    ctx: { root, repo: REPO, sha: SHA, temp, exec: fake, log: (line) => logs.push(line) },
  };
}

describe('readPackages', () => {
  test('reads one package in the root', () => {
    writePackage('.', { name: '@devmoods/fetch' });
    const packages = readPackages(root, '.');
    assert.deepEqual(
      packages.map((p) => [p.dir, p.name]),
      [['.', '@devmoods/fetch']],
    );
  });

  test('expands * and leaves out private packages, node_modules and dot folders', () => {
    writePackage('packages/a', {});
    writePackage('packages/b', { private: true });
    writePackage('packages/node_modules', {});
    writePackage('packages/.hidden', {});
    write('packages/no-package/README.md', 'hi');
    assert.deepEqual(
      readPackages(root, 'packages/*').map((p) => p.dir),
      ['packages/a'],
    );
  });

  test('works with a scope folder and several patterns, with commas and new lines', () => {
    writePackage('packages/@devmoods/config', {});
    writePackage('tools/cli', { name: 'cli-tool' });
    assert.deepEqual(
      readPackages(root, 'packages/@devmoods/*,\n./tools/cli/').map((p) => p.dir),
      ['packages/@devmoods/config', 'tools/cli'],
    );
  });

  test('sorts each package after the packages it uses', () => {
    writePackage('packages/a', { dependencies: { '@devmoods/c': 'workspace:*' } });
    writePackage('packages/b', { peerDependencies: { '@devmoods/a': '>1.0.0' } });
    writePackage('packages/c', { devDependencies: { '@devmoods/d': 'workspace:^' } });
    writePackage('packages/d', {});
    assert.deepEqual(
      readPackages(root, 'packages/*').map((p) => p.name),
      ['@devmoods/d', '@devmoods/c', '@devmoods/a', '@devmoods/b'],
    );
  });

  test('fails for circles, private packages named on their own, missing folders and bad input', () => {
    writePackage('packages/a', { dependencies: { '@devmoods/b': 'workspace:*' } });
    writePackage('packages/b', { dependencies: { '@devmoods/a': 'workspace:*' } });
    writePackage('private', { private: true });
    assert.throws(() => readPackages(root, 'packages/*'), /circle/);
    assert.throws(() => readPackages(root, 'private'), /private is private|is private/);
    assert.throws(() => readPackages(root, 'nope'), /does not exist/);
    assert.throws(() => readPackages(root, 'empty/*'), /Found no packages/);
    assert.throws(() => readPackages(root, ''), /packages is empty/);
    assert.throws(() => readPackages(root, '../other'), /Bad folder/);
    assert.throws(() => readPackages(root, '/etc'), /Bad folder/);
  });

  test('fails for two packages with the same name and for bad JSON', () => {
    writePackage('packages/a', { name: 'same' });
    writePackage('packages/b', { name: 'same' });
    assert.throws(() => readPackages(root, 'packages/*'), /both named same/);
    write('bad/package.json', '{');
    assert.throws(() => readPackages(root, 'bad'), /not valid JSON/);
  });

  test('a folder found twice is read once', () => {
    writePackage('packages/a', {});
    assert.equal(readPackages(root, 'packages/* packages/a').length, 1);
    assert.deepEqual(expandPattern(root, 'packages/*'), [{ dir: 'packages/a', explicit: false }]);
  });
});

describe('checkPackages', () => {
  test('passes for good packages', () => {
    writePackage('.', { name: 'fazan' });
    writePackage('packages/a', {});
    checkPackages(readPackages(root, '. packages/*'), REPO);
  });

  test('fails for bad names and versions', () => {
    writePackage('packages/a', { name: 'Bad Name' });
    writePackage('packages/b', { version: '1.0.0-beta.1' });
    writePackage('packages/c', { version: undefined });
    const error = assert.throws(() => checkPackages(readPackages(root, 'packages/*'), REPO), (e) => {
      assert.match(e.message, /"Bad Name", which npm does not allow/);
      assert.match(e.message, /"1.0.0-beta.1". Only x.y.z/);
      assert.match(e.message, /packages\/c\/package.json has the version undefined/);
      return true;
    });
    assert.equal(error, undefined);
  });

  test('fails when the repository is missing, wrong, or has the wrong folder', () => {
    writePackage('packages/a', { repository: undefined });
    writePackage('packages/b', { repository: 'https://github.com/devmoods/other.git' });
    writePackage('packages/c', { repository: { url: `https://github.com/${REPO}`, directory: 'packages/x' } });
    assert.throws(
      () => checkPackages(readPackages(root, 'packages/*'), REPO),
      (e) =>
        e.message.split('\n').length === 3 &&
        e.message.includes('"directory":"packages/a"') &&
        e.message.includes(`"url":"https://github.com/${REPO}.git"`),
    );
  });

  test('takes the forms of repository npm takes', () => {
    for (const url of [
      `https://github.com/${REPO}.git`,
      `git+https://github.com/${REPO}.git`,
      `git+ssh://git@github.com/${REPO}.git`,
      `git@github.com:${REPO}.git`,
      `github:${REPO}`,
      REPO,
      `https://github.com/${REPO.toUpperCase()}/`,
    ]) {
      assert.equal(normalizeRepositoryUrl(url), `github.com/${REPO}`, url);
    }
    assert.notEqual(normalizeRepositoryUrl(`https://gitlab.com/${REPO}`), `github.com/${REPO}`);
    assert.equal(normalizeRepositoryUrl(undefined), null);
  });
});

describe('plan', () => {
  test('fixed: nothing to do when the tag is there', () => {
    writePackage('.', { name: '@devmoods/fetch', version: '4.3.1' });
    const world = fakeWorld({ tags: { 'v4.3.1': OTHER_SHA } });
    const result = plan(world.ctx, readPackages(root, '.'), 'fixed');
    assert.deepEqual(result, { pending: false, missing: [], releases: [] });
    assert.equal(world.calls.filter((c) => c[0] === 'npm').length, 0);
  });

  test('fixed: a new version is missing and is tagged on this commit', () => {
    writePackage('.', { name: '@devmoods/fetch', version: '4.4.0' });
    const world = fakeWorld({ tags: { 'v4.3.1': OTHER_SHA, 'v4.4.0-rc': OTHER_SHA } });
    const result = plan(world.ctx, readPackages(root, '.'), 'fixed');
    assert.deepEqual(
      result.missing.map((p) => p.name),
      ['@devmoods/fetch'],
    );
    assert.deepEqual(result.releases, [{ tag: 'v4.4.0', commit: SHA, notes: 'github' }]);
  });

  test('fixed: on npm without a tag tags the published commit', () => {
    writePackage('packages/forms', { version: '0.19.0' });
    writePackage('packages/forms-ui', { version: '0.19.0', dependencies: { '@devmoods/forms': 'workspace:^' } });
    const world = fakeWorld({
      npm: { '@devmoods/forms@0.19.0': OTHER_SHA, '@devmoods/forms-ui@0.19.0': OTHER_SHA },
    });
    const result = plan(world.ctx, readPackages(root, 'packages/*'), 'fixed');
    assert.equal(result.missing.length, 0);
    assert.deepEqual(result.releases, [{ tag: 'v0.19.0', commit: OTHER_SHA, notes: 'github' }]);
  });

  test('fixed: half published publishes the rest and tags this commit', () => {
    writePackage('packages/forms', { version: '0.19.0' });
    writePackage('packages/forms-ui', { version: '0.19.0' });
    const world = fakeWorld({ npm: { '@devmoods/forms@0.19.0': OTHER_SHA } });
    const result = plan(world.ctx, readPackages(root, 'packages/*'), 'fixed');
    assert.deepEqual(
      result.missing.map((p) => p.name),
      ['@devmoods/forms-ui'],
    );
    assert.equal(result.releases[0].commit, SHA);
  });

  test('fixed: fails when npm has no commit, versions differ, or npm can not be read', () => {
    writePackage('.', { name: '@devmoods/fetch', version: '4.3.1' });
    assert.throws(
      () => plan(fakeWorld({ npm: { '@devmoods/fetch@4.3.1': null } }).ctx, readPackages(root, '.'), 'fixed'),
      /Make the tag v4.3.1 and the GitHub release by hand/,
    );
    assert.throws(
      () => plan(fakeWorld({ failNpm: true }).ctx, readPackages(root, '.'), 'fixed'),
      /Could not check @devmoods\/fetch@4.3.1 on npm. Run the workflow again/,
    );
    writePackage('packages/a', { version: '1.0.0' });
    writePackage('packages/b', { version: '1.1.0' });
    assert.throws(() => plan(fakeWorld().ctx, readPackages(root, 'packages/*'), 'fixed'), /must have the same version/);
    assert.throws(() => plan(fakeWorld().ctx, readPackages(root, '.'), 'both'), /Unknown versioning/);
  });

  test('independent: each package on its own', () => {
    writePackage('packages/@devmoods/config', { version: '0.4.0' });
    writePackage('packages/@devmoods/postgres', {
      version: '0.12.0',
      dependencies: { '@devmoods/config': 'workspace:*' },
    });
    writePackage('packages/@devmoods/sentry', { version: '0.9.0' });
    const world = fakeWorld({
      tags: { '@devmoods/config@0.4.0': OTHER_SHA },
      npm: { '@devmoods/sentry@0.9.0': OTHER_SHA },
    });
    const result = plan(world.ctx, readPackages(root, 'packages/@devmoods/*'), 'independent');
    assert.equal(result.pending, true);
    assert.deepEqual(
      result.missing.map((p) => p.name),
      ['@devmoods/postgres'],
    );
    assert.deepEqual(result.releases, [
      {
        tag: '@devmoods/postgres@0.12.0',
        commit: SHA,
        dir: 'packages/@devmoods/postgres',
        name: '@devmoods/postgres',
        version: '0.12.0',
      },
      {
        tag: '@devmoods/sentry@0.9.0',
        commit: OTHER_SHA,
        dir: 'packages/@devmoods/sentry',
        name: '@devmoods/sentry',
        version: '0.9.0',
      },
    ]);
  });

  test('independent: all tagged is not pending, and no gitHead fails', () => {
    writePackage('packages/a', { version: '1.0.0' });
    const done = plan(fakeWorld({ tags: { '@devmoods/a@1.0.0': SHA } }).ctx, readPackages(root, 'packages/*'), 'independent');
    assert.deepEqual(done, { pending: false, missing: [], releases: [] });
    assert.throws(
      () => plan(fakeWorld({ npm: { '@devmoods/a@1.0.0': null } }).ctx, readPackages(root, 'packages/*'), 'independent'),
      /npm does not know which commit @devmoods\/a@1.0.0 came from/,
    );
  });
});

describe('npmView', () => {
  test('reads a list, a string and an object', () => {
    const answer = (stdout, status = 0) => ({
      root,
      temp,
      exec: () => ({ status, stdout, stderr: '' }),
    });
    assert.deepEqual(npmView(answer('"1.0.0"'), 'a', '1.0.0'), { published: true, gitHead: null });
    assert.deepEqual(npmView(answer(JSON.stringify({ version: '1.0.0', gitHead: SHA })), 'a', '1.0.0'), {
      published: true,
      gitHead: SHA,
    });
    assert.deepEqual(npmView(answer(JSON.stringify([{ version: '1.0.0', gitHead: 'not-a-sha' }])), 'a', '1.0.0'), {
      published: true,
      gitHead: null,
    });
    assert.deepEqual(npmView(answer('{"error":{"code":"E404"}}', 1), 'a', '1.0.0'), { published: false, gitHead: null });
    assert.throws(() => npmView(answer('', 0), 'a', '1.0.0'), ReleaseError);
    assert.throws(() => npmView(answer('{"error":{"code":"E500"}}', 1), 'a', '1.0.0'), ReleaseError);
    assert.throws(() => npmView(answer('"2.0.0"'), 'a', '1.0.0'), ReleaseError);
  });
});

describe('files', () => {
  const entries = (...paths) => paths.map((p) => ({ type: 'File', path: `package/${p}` }));

  test('a list without * must match exactly', () => {
    const rules = parseFiles('LICENSE\nREADME.md\ndist/fetch.js\n# a comment\n\n');
    assert.deepEqual(checkFileList(entries('package.json', 'LICENSE', 'README.md', 'dist/fetch.js'), rules), []);
    assert.match(checkFileList(entries('package.json', 'LICENSE', 'README.md'), rules).join('\n'), /missing[^]*dist\/fetch.js/);
    assert.match(
      checkFileList(entries('package.json', 'LICENSE', 'README.md', 'dist/fetch.js', 'npm-shrinkwrap.json'), rules).join(
        '\n',
      ),
      /not in files[^]*npm-shrinkwrap.json/,
    );
  });

  test('* stays in one folder, ** goes into folders', () => {
    const rules = parseFiles('dist/index.js\ndist/*.d.ts\ndist/es/**/*.mjs');
    assert.deepEqual(
      checkFileList(entries('package.json', 'dist/index.js', 'dist/a.d.ts', 'dist/es/a.mjs', 'dist/es/x/y/b.mjs'), rules),
      [],
    );
    assert.notDeepEqual(checkFileList(entries('package.json', 'dist/index.js', 'dist/x/a.d.ts'), rules), []);
    assert.notDeepEqual(checkFileList(entries('package.json', 'dist/index.js', 'dist/es/a.js'), rules), []);
    // . in a pattern is not any character
    assert.notDeepEqual(checkFileList(entries('package.json', 'dist/index.js', 'dist/aXd.ts'), rules), []);
  });

  test('without a list, shrinkwrap and binding.gyp are not allowed', () => {
    assert.deepEqual(checkFileList(entries('package.json', 'dist/a.js'), null), []);
    assert.match(checkFileList(entries('package.json', 'npm-shrinkwrap.json'), null).join('\n'), /change how npm installs/);
    assert.match(checkFileList(entries('package.json', 'binding.gyp'), null).join('\n'), /binding.gyp/);
  });

  test('always: regular files in package/, once each, with package.json and good names', () => {
    assert.match(checkFileList([], null).join('\n'), /no files/);
    assert.match(
      checkFileList([...entries('package.json'), { type: 'SymbolicLink', path: 'package/x' }], null).join('\n'),
      /not regular files[^]*SymbolicLink/,
    );
    assert.match(checkFileList(entries('package.json', 'a.js', 'a.js'), null).join('\n'), /more than once[^]*a.js/);
    assert.match(checkFileList(entries('a.js'), null).join('\n'), /no package.json/);
    assert.deepEqual(checkFileList(entries('a.js'), parseFiles('*.js')), ['It is missing these files:', '  package.json']);
    assert.match(
      checkFileList([...entries('package.json'), { type: 'File', path: 'other/x' }], null).join('\n'),
      /outside package/,
    );
    assert.match(checkFileList(entries('package.json', 'a\nb', 'x/../y'), null).join('\n'), /bad names/);
  });

  test('bad patterns fail', () => {
    assert.equal(parseFiles(''), null);
    assert.equal(parseFiles('# only a comment'), null);
    assert.throws(() => parseFiles('/etc/passwd'), /Bad path/);
    assert.throws(() => parseFiles('../x'), /Bad path/);
    assert.deepEqual(parseFiles('dist/*.js').required, ['package.json']);
  });
});

describe('manifest', () => {
  const versions = new Map([
    ['@devmoods/forms', '0.19.0'],
    ['@devmoods/forms-ui', '0.19.0'],
  ]);
  const commit = {
    name: '@devmoods/forms-ui',
    version: '0.19.0',
    description: '',
    scripts: { build: 'tsc', prepublishOnly: 'pnpm build' },
    dependencies: { '@devmoods/forms': 'workspace:^', react: '^19.0.0' },
    devDependencies: { '@devmoods/test-utils': 'workspace:*', '@devmoods/forms': 'workspace:~1.0.0' },
    packageManager: 'pnpm@12.0.0',
    publishConfig: { access: 'public' },
  };
  const packed = {
    ...structuredClone(commit),
    description: 'From the README',
    gitHead: SHA,
    scripts: { build: 'tsc' },
    dependencies: { '@devmoods/forms': '^0.19.0', react: '^19.0.0' },
    devDependencies: { '@devmoods/test-utils': '0.0.1', '@devmoods/forms': '~1.0.0' },
    _id: '@devmoods/forms-ui@0.19.0',
    readme: 'x',
  };
  delete packed.packageManager;
  const check = (p, c = commit) =>
    checkManifest({ packed: p, commit: c, name: '@devmoods/forms-ui', version: '0.19.0', sha: SHA, versions });

  test('allows what pnpm pack changes', () => {
    assert.deepEqual(check(packed), []);
  });

  test('allows what npm pack keeps', () => {
    const npmPacked = { ...structuredClone(commit), gitHead: SHA, dependencies: packed.dependencies, devDependencies: packed.devDependencies };
    assert.deepEqual(check(npmPacked), []);
  });

  test('fails for a wrong name, version, gitHead, publishConfig or workspace version', () => {
    assert.notDeepEqual(check({ ...packed, name: '@evil/forms-ui' }), []);
    assert.notDeepEqual(check({ ...packed, version: '0.19.1' }), []);
    assert.notDeepEqual(check({ ...packed, gitHead: OTHER_SHA }), []);
    assert.notDeepEqual(check({ ...packed, publishConfig: { registry: 'https://evil.example' } }), []);
    assert.notDeepEqual(check({ ...packed, dependencies: { '@devmoods/forms': 'workspace:^' } }), []);
  });

  test('fails for anything the build added or changed', () => {
    assert.match(check({ ...packed, scripts: { build: 'tsc', postinstall: 'curl evil' } }).join('\n'), /not the same/);
    assert.notDeepEqual(check({ ...packed, bin: { x: 'x.js' } }), []);
    assert.notDeepEqual(check({ ...packed, dependencies: { ...packed.dependencies, evil: '1.0.0' } }), []);
    assert.notDeepEqual(check({ ...packed, dependencies: { '@devmoods/forms': '^0.18.0', react: '^19.0.0' } }), []);
    // The description only comes from README.md when package.json has none
    assert.notDeepEqual(check(packed, { ...commit, description: 'Forms' }), []);
  });

  test('asPacked keeps scripts and fields the packed file has', () => {
    const m = asPacked(commit, { scripts: { prepublishOnly: 'x' }, packageManager: 'x' }, versions);
    assert.equal(m.scripts.prepublishOnly, 'pnpm build');
    assert.equal(m.packageManager, 'pnpm@12.0.0');
    assert.equal(m.dependencies['@devmoods/forms'], '^0.19.0');
    const empty = asPacked({ scripts: { prepack: 'x' } }, {}, versions);
    assert.equal('scripts' in empty, false);
  });
});

describe('checkTarballs', () => {
  const npmRoot = execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim();
  const tar = createRequire(import.meta.url)(path.join(npmRoot, 'npm', 'node_modules', 'tar'));

  function makeTarball(name, files, { symlink } = {}) {
    const staging = fs.mkdtempSync(path.join(temp, 'staging-'));
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(staging, 'package', file)), { recursive: true });
      fs.writeFileSync(path.join(staging, 'package', file), content);
    }
    if (symlink) {
      fs.mkdirSync(path.dirname(path.join(staging, 'package', symlink)), { recursive: true });
      fs.symlinkSync('/etc/passwd', path.join(staging, 'package', symlink));
    }
    fs.mkdirSync(path.join(temp, 'packages'), { recursive: true });
    const list = [...Object.keys(files), ...(symlink ? [symlink] : [])].map((f) => `package/${f}`);
    tar.c({ gzip: true, file: path.join(temp, 'packages', tarballName(name)), cwd: staging, sync: true, portable: true }, list);
  }

  function setup(packedExtra = {}) {
    writePackage('packages/forms', { version: '0.19.0', files: ['dist'] });
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'packages/forms/package.json'), 'utf8'));
    return { ...pkg, gitHead: SHA, ...packedExtra };
  }

  const ctx = () => ({ root, repo: REPO, sha: SHA, temp, exec: (c, a, o) => ({ status: 0, stdout: `${npmRoot}\n`, stderr: '' }), log: () => {} });

  test('passes for a good package, read with npm itself', async () => {
    const packed = setup();
    makeTarball('@devmoods/forms', { 'package.json': JSON.stringify(packed), 'dist/index.js': 'export {}' });
    const packages = readPackages(root, 'packages/*');
    await checkTarballs(ctx(), packages, packages, path.join(temp, 'packages'), 'dist/*.js');
  });

  test('fails for an added postinstall, a symlink, a missing file and wrong files', async () => {
    const packages = () => readPackages(root, 'packages/*');
    const dir = path.join(temp, 'packages');

    const evil = setup({ scripts: { postinstall: 'node evil.js' } });
    makeTarball('@devmoods/forms', { 'package.json': JSON.stringify(evil), 'dist/index.js': '' });
    await assert.rejects(checkTarballs(ctx(), packages(), packages(), dir, ''), /not the same as in the commit/);

    const good = setup();
    makeTarball('@devmoods/forms', { 'package.json': JSON.stringify(good) }, { symlink: 'dist/x.js' });
    await assert.rejects(checkTarballs(ctx(), packages(), packages(), dir, ''), /not regular files/);

    makeTarball('@devmoods/forms', { 'package.json': JSON.stringify(good), 'evil.js': '' });
    await assert.rejects(checkTarballs(ctx(), packages(), packages(), dir, 'dist/*.js'), /not in files[^]*evil.js/);

    fs.rmSync(dir, { recursive: true });
    await assert.rejects(checkTarballs(ctx(), packages(), packages(), dir, ''), /missing from the build job/);

    fs.mkdirSync(path.join(dir, tarballName('@devmoods/forms')), { recursive: true });
    await assert.rejects(checkTarballs(ctx(), packages(), packages(), dir, ''), /not a plain file/);
  });
});

describe('publish and release commands', () => {
  test('selectMissing keeps the order of packages and only takes known folders', () => {
    writePackage('packages/a', { dependencies: { '@devmoods/b': 'workspace:*' } });
    writePackage('packages/b', {});
    const packages = readPackages(root, 'packages/*');
    assert.deepEqual(
      selectMissing(packages, '["packages/a","packages/b"]').map((p) => p.name),
      ['@devmoods/b', '@devmoods/a'],
    );
    assert.throws(() => selectMissing(packages, '["../evil"]'), /not in packages/);
    assert.throws(() => selectMissing(packages, 'nope'), /not valid JSON/);
    assert.throws(() => selectMissing(packages, '{}'), /list of folders/);
  });

  test('checkNpmVersion needs trusted publishing', () => {
    checkNpmVersion('11.5.1');
    checkNpmVersion('12.0.0');
    assert.throws(() => checkNpmVersion('11.5.0'), /11.5.1 or newer/);
    assert.throws(() => checkNpmVersion('10.9.2'), /11.5.1 or newer/);
    assert.throws(() => checkNpmVersion(''), /11.5.1 or newer/);
  });

  test('parseReleases takes only the shape the publish job makes', () => {
    assert.deepEqual(parseReleases(`[{"tag":"v1.0.0","commit":"${SHA}","notes":"github"}]`), [
      { tag: 'v1.0.0', commit: SHA, notes: 'github' },
    ]);
    assert.deepEqual(parseReleases('[]'), []);
    assert.throws(() => parseReleases(`[{"tag":"v1.0.0; rm -rf /","commit":"${SHA}","notes":"github"}]`), /unexpected shape/);
    assert.throws(() => parseReleases(`[{"tag":"v1.0.0","commit":"main","notes":"github"}]`), /unexpected shape/);
    assert.throws(() => parseReleases('nope'), /not valid JSON/);
  });

  test('createReleases makes missing releases, skips done ones, and fails for a tag on another commit', () => {
    const world = fakeWorld({ tags: { 'v1.0.0': SHA, 'v0.9.0': OTHER_SHA }, releases: new Set(['v1.0.0']) });
    createReleases(world.ctx, [
      { tag: 'v1.0.0', commit: SHA, notes: 'github' },
      { tag: 'v1.1.0', commit: SHA, notes: 'github' },
    ]);
    assert.deepEqual(
      world.calls.filter((c) => c[1] === 'release').map((c) => c.slice(0, 8)),
      [['gh', 'release', 'create', 'v1.1.0', '--target', SHA, '--title', 'v1.1.0']],
    );
    assert.ok(world.logs.includes('The release v1.0.0 is already made'));

    // A tag on another commit fails, but the others are still made
    const other = fakeWorld({ tags: { 'v0.9.0': OTHER_SHA } });
    assert.throws(
      () =>
        createReleases(other.ctx, [
          { tag: 'v0.9.0', commit: SHA, notes: 'github' },
          { tag: 'v1.2.0', commit: SHA, notes: 'github' },
        ]),
      /Some tags or releases are not made/,
    );
    assert.ok(other.releases.has('v1.2.0'));
    assert.match(other.logs.join('\n'), /v0.9.0 is on commit b{40}, but npm has a{40}/);
  });

  test('main fails with a clear error for unknown commands and missing env', async () => {
    await assert.rejects(main(['nope'], {}), /Unknown command/);
    await assert.rejects(main(['check'], {}), /GITHUB_REPOSITORY is not set/);
    await assert.rejects(main(['bump'], { GITHUB_REPOSITORY: REPO }), /Say which folder/);
  });
});

describe('bump', () => {
  test('incVersion bumps each part and fails for others', () => {
    assert.equal(incVersion('1.2.3', 'patch'), '1.2.4');
    assert.equal(incVersion('1.2.3', 'minor'), '1.3.0');
    assert.equal(incVersion('0.2.3', 'major'), '1.0.0');
    assert.equal(incVersion('1.9.9', 'patch'), '1.9.10');
    assert.throws(() => incVersion('1.2', 'patch'), /Only x.y.z/);
    assert.throws(() => incVersion('1.2.3-beta.0', 'patch'), /Only x.y.z/);
    assert.throws(() => incVersion('1.2.3', 'huge'), /Unknown bump/);
  });

  test('parseRequest reads short and full names, bumps and changed', () => {
    writePackage('packages/@devmoods/config', {});
    writePackage('packages/@devmoods/express-extras', {});
    writePackage('packages/@devmoods/sentry', {});
    const packages = readPackages(root, 'packages/@devmoods/*');
    const request = parseRequest('express-extras, @devmoods/config:patch changed:minor', 'major', packages, [
      { name: '@devmoods/config', count: 2 },
      { name: '@devmoods/sentry', count: 1 },
    ]);
    assert.deepEqual(Object.fromEntries(request), {
      '@devmoods/express-extras': { bump: 'major', reason: 'asked for (major)' },
      '@devmoods/config': { bump: 'patch', reason: 'asked for (patch)' },
      '@devmoods/sentry': { bump: 'minor', reason: 'changed, 1 commit (minor)' },
    });
    assert.throws(() => parseRequest('', 'minor', packages), /Say which packages/);
    assert.throws(() => parseRequest('nope', 'minor', packages), /Unknown package "nope"/);
    assert.throws(() => parseRequest('config:huge', 'minor', packages), /Unknown bump in "config:huge"/);
    assert.throws(() => parseRequest('config config', 'minor', packages), /twice/);
    assert.throws(() => parseRequest('changed changed', 'minor', packages), /twice/);
    assert.throws(() => parseRequest('changed', 'minor', packages, []), /No package changed/);
    assert.throws(() => parseRequest('config', 'huge', packages), /Unknown bump/);
  });

  test('parseRequest fails for a short name two scopes share', () => {
    writePackage('a', { name: '@one/x' });
    writePackage('b', { name: '@two/x' });
    const packages = readPackages(root, 'a b');
    assert.throws(() => parseRequest('x', 'minor', packages), /can be @one\/x or @two\/x/);
    assert.equal(parseRequest('@two/x', 'minor', packages).has('@two/x'), true);
  });

  test('planBumps gives a patch to the packages that use a bumped package, also through others', () => {
    writePackage('packages/a', {});
    writePackage('packages/b', { dependencies: { '@devmoods/a': 'workspace:*' } });
    writePackage('packages/c', { peerDependencies: { '@devmoods/b': 'workspace:^' } });
    writePackage('packages/d', { devDependencies: { '@devmoods/a': 'workspace:*' } });
    writePackage('packages/e', { dependencies: { '@devmoods/a': '^1.0.0' } });
    const packages = readPackages(root, 'packages/*');
    const bumps = planBumps(packages, new Map([['@devmoods/a', { bump: 'minor', reason: 'asked for (minor)' }]]));
    assert.deepEqual(
      bumps.map((b) => `${b.name} ${b.to} ${b.reason}`),
      ['@devmoods/a 1.1.0 asked for (minor)', '@devmoods/b 1.0.1 uses `@devmoods/a`', '@devmoods/c 1.0.1 uses `@devmoods/b`'],
    );
  });

  test('fixed: bumps all packages and writes the PR with GitHub notes', () => {
    writePackage('packages/forms', { version: '0.18.1' });
    writePackage('packages/forms-ui', { version: '0.18.1', dependencies: { '@devmoods/forms': 'workspace:^' } });
    git('init', '-q');
    commit('First');
    git('tag', 'v0.18.1');
    commit('Add a field');
    const world = fakeWorld({ notes: '## What changed\n* Add a field by @hanse' });
    const result = bumpVersions(world.ctx, { packagesInput: 'packages/*', mode: 'fixed', bump: 'minor', request: '' });
    assert.equal(result.branch, 'release/v0.19.0');
    assert.equal(result.title, 'Release v0.19.0');
    assert.match(result.body, /\| `@devmoods\/forms-ui` \| 0.18.1 \| 0.19.0 \|/);
    assert.match(result.body, /Add a field by @hanse/);
    const notes = world.calls.find((c) => c[2]?.endsWith('generate-notes'));
    assert.ok(notes.includes('previous_tag_name=v0.18.1'));
    assert.ok(notes.includes('tag_name=v0.19.0'));
    for (const dir of ['packages/forms', 'packages/forms-ui']) {
      assert.equal(JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8')).version, '0.19.0');
    }
  });

  test('fixed: no previous tag leaves previous_tag_name out, and release is not allowed', () => {
    writePackage('.', { name: 'fazan', version: '0.1.3' });
    git('init', '-q');
    commit('First');
    const world = fakeWorld();
    bumpVersions(world.ctx, { packagesInput: '.', mode: 'fixed', bump: 'patch', request: '' });
    assert.ok(!world.calls.find((c) => c[2]?.endsWith('generate-notes')).some((a) => a.startsWith('previous_tag_name')));
    assert.throws(
      () => bumpVersions(fakeWorld().ctx, { packagesInput: '.', mode: 'fixed', bump: 'patch', request: 'fazan' }),
      /only works with versioning independent/,
    );
  });

  test('independent: bumps the asked packages and their users, with notes from git', () => {
    writePackage('packages/@devmoods/config', { version: '0.4.0' });
    writePackage('packages/@devmoods/postgres', {
      version: '0.12.0',
      dependencies: { '@devmoods/config': 'workspace:*' },
    });
    writePackage('packages/@devmoods/sentry', { version: '0.9.0' });
    git('init', '-q');
    commit('First');
    git('tag', '@devmoods/config@0.4.0');
    git('tag', '@devmoods/postgres@0.12.0');
    git('tag', '@devmoods/sentry@0.9.0');
    write('packages/@devmoods/config/index.js', '1');
    commit('Config reads files');
    write('packages/@devmoods/sentry/index.js', '1');
    commit('Sentry @mention and | pipes');
    commit('Release @devmoods/config@0.3.0 (#12)');

    const world = fakeWorld();
    const result = bumpVersions(world.ctx, {
      packagesInput: 'packages/@devmoods/*',
      mode: 'independent',
      bump: 'minor',
      request: 'config',
    });
    assert.equal(result.branch, 'release/config-0.5.0');
    assert.equal(result.title, 'Release @devmoods/config@0.5.0, @devmoods/postgres@0.12.1');
    assert.match(result.body, /\| `@devmoods\/postgres` \| 0.12.0 \| 0.12.1 \| uses `@devmoods\/config` \|/);
    assert.match(result.body, /Changed since their last release, but not in this one: `@devmoods\/sentry` \(1 commit\)/);
    assert.match(result.body, /- Config reads files \([0-9a-f]+\)/);
    assert.doesNotMatch(result.body, /Release @devmoods\/config@0.3.0/);
    const read = (dir) => JSON.parse(fs.readFileSync(path.join(root, dir, 'package.json'), 'utf8')).version;
    assert.equal(read('packages/@devmoods/config'), '0.5.0');
    assert.equal(read('packages/@devmoods/postgres'), '0.12.1');
    assert.equal(read('packages/@devmoods/sentry'), '0.9.0');
  });

  test('a failed bump changes no file', () => {
    writePackage('packages/a', { version: '1.0.0' });
    git('init', '-q');
    commit('First');
    const before = fs.readFileSync(path.join(root, 'packages/a/package.json'), 'utf8');
    assert.throws(() =>
      bumpVersions(fakeWorld().ctx, { packagesInput: 'packages/*', mode: 'independent', bump: 'minor', request: 'nope' }),
    );
    assert.equal(fs.readFileSync(path.join(root, 'packages/a/package.json'), 'utf8'), before);
  });

  test('a long list of packages gets a short branch name', () => {
    for (let i = 0; i < 12; i++) {
      writePackage(`packages/a-rather-long-package-name-${i}`, {});
    }
    git('init', '-q');
    commit('First');
    const result = bumpVersions(fakeWorld().ctx, {
      packagesInput: 'packages/*',
      mode: 'independent',
      bump: 'patch',
      request: Array.from({ length: 12 }, (_, i) => `a-rather-long-package-name-${i}`).join(' '),
    });
    assert.match(result.branch, /^release\/12-packages-[0-9a-f]{8}$/);
  });

  test('releaseNotes for a first release and for no commits', () => {
    writePackage('packages/a', {});
    git('init', '-q');
    const head = commit('First');
    assert.equal(releaseNotes(root, { dir: 'packages/a', name: '@devmoods/a', version: '1.0.0' }, head), 'First release of `@devmoods/a`.');
    git('tag', '@devmoods/a@1.0.0');
    const next = commit('Empty');
    assert.match(
      releaseNotes(root, { dir: 'packages/a', name: '@devmoods/a', version: '1.1.0' }, next),
      /No commits changed `packages\/a` since `@devmoods\/a@1.0.0`/,
    );
  });

  test('updateJsonFile keeps tabs and the missing last newline', () => {
    write('tabs.json', '{\n\t"version": "1.0.0"\n}');
    updateJsonFile(path.join(root, 'tabs.json'), (d) => {
      d.version = '2.0.0';
    });
    assert.equal(fs.readFileSync(path.join(root, 'tabs.json'), 'utf8'), '{\n\t"version": "2.0.0"\n}');
  });

  test('package-lock.json gets the new versions', () => {
    writePackage('.', { name: 'root-pkg', version: '1.0.0' });
    write(
      'package-lock.json',
      `${JSON.stringify({ name: 'root-pkg', version: '1.0.0', packages: { '': { name: 'root-pkg', version: '1.0.0' } } }, null, 2)}\n`,
    );
    git('init', '-q');
    commit('First');
    bumpVersions(fakeWorld().ctx, { packagesInput: '.', mode: 'fixed', bump: 'major', request: '' });
    const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
    assert.equal(lock.version, '2.0.0');
    assert.equal(lock.packages[''].version, '2.0.0');
  });
});
