// Release and publish npm packages from GitHub Actions. The reusable
// workflows in .github/workflows have a copy of this file (see
// scripts/generate.mjs). Only Node.js, git, gh and npm, no dependencies, so
// it runs before any install. See README.md.
//
//   check            Which versions are not released yet (build job)
//   build            Build the packages, each after the packages it uses
//   pack             Pack the new versions (build job)
//   plan-publish     What to publish, read from the commit (publish job)
//   check-packages   Check the packed files from the build job
//   publish          npm publish the checked files
//   release          Create the tags and the GitHub releases
//   bump <out dir>   Bump the versions and write the release PR
//
// Inputs come from environment variables: PACKAGES, VERSIONING, FILES, BUMP,
// RELEASE, MISSING, RELEASES, and the ones GitHub Actions sets.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const REGISTRY = 'https://registry.npmjs.org/';
export const BUMPS = ['patch', 'minor', 'major'];
export const MODES = ['fixed', 'independent'];
// Fields where a "workspace:" version ends up in the published package
const RUNTIME_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'];
const ALL_FIELDS = [...RUNTIME_FIELDS, 'devDependencies'];
// Scripts pnpm pack leaves out, as they only run when packing or publishing
const PACK_SCRIPTS = ['prepublishOnly', 'prepack', 'prepare', 'postpack', 'publish', 'postpublish'];
// Files that change how npm installs a package. Not allowed unless they are
// in the files input.
const DANGEROUS_FILES = ['npm-shrinkwrap.json', 'binding.gyp'];
const NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SHA = /^[0-9a-f]{40}$/;
// The subject of a bump commit, also after a squash merge. Left out of the
// release notes.
const RELEASE_SUBJECT =
  /^Release (?:v\d+\.\d+\.\d+|[^\s,]+@\d+\.\d+\.\d+(?:, [^\s,]+@\d+\.\d+\.\d+)*)(?: \(#\d+\))?$/;
// Commits per package in the PR body. GitHub allows 65536 characters there.
const PR_NOTES_LIMIT = 30;
const PR_BODY_LIMIT = 60000;

export class ReleaseError extends Error {}

/** Runs a program without a shell. inherit shows its output in the log. */
export function exec(command, args, { cwd, inherit = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: inherit ? 'inherit' : 'pipe',
  });
  if (result.error) {
    throw new ReleaseError(`Could not run ${command}: ${result.error.message}`);
  }
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function git(root, args) {
  const result = exec('git', args, { cwd: root });
  if (result.status !== 0) {
    throw new ReleaseError(`git ${args.join(' ')} failed:\n${result.stderr}`);
  }
  return result.stdout.trim();
}

export function splitList(input) {
  return String(input ?? '')
    .split(/[\s,]+/)
    .filter(Boolean);
}

export function checkMode(mode) {
  if (!MODES.includes(mode)) {
    throw new ReleaseError(`Unknown versioning ${JSON.stringify(mode)}. Use ${MODES.join(' or ')}.`);
  }
  return mode;
}

// ---------------------------------------------------------------------------
// Packages

function normalizeDir(input) {
  let dir = input.replace(/^\.\/+/, '').replace(/\/+$/, '');
  if (dir === '' || dir === '.') {
    return '.';
  }
  if (dir.startsWith('/') || dir.includes('\\') || dir.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new ReleaseError(`Bad folder ${JSON.stringify(input)} in packages. Use folders in the repo, like packages/*.`);
  }
  return dir;
}

function segmentPattern(segment) {
  const escaped = segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*');
  return new RegExp(`^${escaped}$`);
}

/**
 * The folders a pattern from the packages input points to. A * matches part
 * of one folder name, and skips node_modules and folders that start with a
 * dot.
 */
export function expandPattern(root, input) {
  const dir = normalizeDir(input);
  if (dir === '.') {
    return [{ dir, explicit: true }];
  }
  const explicit = !dir.includes('*');
  let found = [''];
  for (const segment of dir.split('/')) {
    const next = [];
    for (const base of found) {
      const full = path.join(root, base);
      if (!segment.includes('*')) {
        const candidate = path.join(full, segment);
        if (isDir(candidate)) {
          next.push(base ? `${base}/${segment}` : segment);
        }
        continue;
      }
      if (!isDir(full)) {
        continue;
      }
      const pattern = segmentPattern(segment);
      for (const entry of fs.readdirSync(full, { withFileTypes: true })) {
        if (
          entry.isDirectory() &&
          !entry.name.startsWith('.') &&
          entry.name !== 'node_modules' &&
          pattern.test(entry.name)
        ) {
          next.push(base ? `${base}/${entry.name}` : entry.name);
        }
      }
    }
    found = next;
  }
  if (explicit && found.length === 0) {
    throw new ReleaseError(`The folder ${dir} in packages does not exist.`);
  }
  return found
    .filter((d) => explicit || fs.existsSync(path.join(root, d, 'package.json')))
    .sort()
    .map((d) => ({ dir: d, explicit }));
}

function isDir(file) {
  try {
    return fs.lstatSync(file).isDirectory();
  } catch {
    return false;
  }
}

function readJson(file, label) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new ReleaseError(`${label} is missing.`);
  }
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('not an object');
    }
    return data;
  } catch (error) {
    throw new ReleaseError(`${label} is not valid JSON: ${error.message}`);
  }
}

/**
 * The packages to publish, from the packages input, each after the packages
 * it uses. A private package found with * is left out. A private package
 * named on its own is an error.
 */
export function readPackages(root, input) {
  const patterns = splitList(input);
  if (patterns.length === 0) {
    throw new ReleaseError('packages is empty. Use "." for a package in the root of the repo.');
  }
  const dirs = new Map();
  for (const pattern of patterns) {
    for (const { dir, explicit } of expandPattern(root, pattern)) {
      dirs.set(dir, dirs.get(dir) || explicit);
    }
  }
  const packages = [];
  for (const [dir, explicit] of [...dirs].sort(([a], [b]) => a.localeCompare(b))) {
    const label = dir === '.' ? 'package.json' : `${dir}/package.json`;
    const pkg = readJson(path.join(root, dir, 'package.json'), label);
    if (pkg.private) {
      if (explicit) {
        throw new ReleaseError(`${label} is private. Take it out of packages, or remove "private".`);
      }
      continue;
    }
    packages.push({ dir, name: pkg.name, version: pkg.version, pkg });
  }
  if (packages.length === 0) {
    throw new ReleaseError(`Found no packages to publish in ${patterns.join(' ')}.`);
  }
  const seen = new Map();
  for (const p of packages) {
    if (typeof p.name === 'string' && seen.has(p.name)) {
      throw new ReleaseError(`${seen.get(p.name)} and ${p.dir} are both named ${p.name}.`);
    }
    seen.set(p.name, p.dir);
  }
  return sortByDependencies(packages);
}

function dependencyNames(pkg, fields) {
  return fields.flatMap((field) => {
    const deps = pkg[field];
    return deps && typeof deps === 'object' ? Object.keys(deps) : [];
  });
}

function workspaceDeps(pkg, fields) {
  return fields.flatMap((field) => {
    const deps = pkg[field];
    if (!deps || typeof deps !== 'object') {
      return [];
    }
    return Object.entries(deps)
      .filter(([, spec]) => String(spec).startsWith('workspace:'))
      .map(([name]) => name);
  });
}

/** Each package after the packages it uses, else in the order given */
export function sortByDependencies(packages) {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const sorted = [];
  const done = new Set();
  const visiting = new Set();
  const visit = (p, chain) => {
    if (done.has(p)) {
      return;
    }
    if (visiting.has(p)) {
      throw new ReleaseError(`The packages use each other in a circle: ${[...chain, p.name].join(' -> ')}`);
    }
    visiting.add(p);
    for (const dep of dependencyNames(p.pkg, ALL_FIELDS)) {
      const d = byName.get(dep);
      if (d && d !== p) {
        visit(d, [...chain, p.name]);
      }
    }
    visiting.delete(p);
    done.add(p);
    sorted.push(p);
  };
  for (const p of packages) {
    visit(p, []);
  }
  return sorted;
}

/** github.com/owner/repo from the forms npm takes for repository.url */
export function normalizeRepositoryUrl(url) {
  if (typeof url !== 'string') {
    return null;
  }
  let u = url.trim().toLowerCase();
  if (/^[\w.-]+\/[\w.-]+$/.test(u)) {
    u = `github.com/${u}`;
  }
  u = u
    .replace(/^github:/, 'github.com/')
    .replace(/^git\+/, '')
    .replace(/^[a-z]+:\/\//, '')
    .replace(/^git@github\.com:/, 'github.com/')
    .replace(/^[^@/]+@/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/, '');
  return u;
}

/**
 * Checks the name, version and repository of each package. npm needs the
 * repository to match the repo for trusted publishing.
 */
export function checkPackages(packages, repo) {
  const errors = [];
  for (const p of packages) {
    const label = p.dir === '.' ? 'package.json' : `${p.dir}/package.json`;
    if (typeof p.name !== 'string' || p.name.length > 214 || !NAME.test(p.name)) {
      errors.push(`${label} has the name ${JSON.stringify(p.name)}, which npm does not allow.`);
    }
    if (typeof p.version !== 'string' || !VERSION.test(p.version)) {
      errors.push(`${label} has the version ${JSON.stringify(p.version)}. Only x.y.z versions are supported.`);
    }
    if (repo) {
      const field = p.pkg.repository;
      const url = typeof field === 'string' ? field : field?.url;
      const directory = typeof field === 'object' && field ? field.directory : undefined;
      const wanted = { type: 'git', url: `https://github.com/${repo}.git` };
      if (p.dir !== '.') {
        wanted.directory = p.dir;
      }
      const dirOk =
        directory === undefined ||
        (typeof directory === 'string' && (directory.replace(/^\.\/+/, '').replace(/\/+$/, '') || '.') === p.dir);
      if (normalizeRepositoryUrl(url) !== `github.com/${repo.toLowerCase()}` || !dirOk) {
        errors.push(
          `${label} needs "repository": ${JSON.stringify(wanted)}. npm checks it against the repo when it publishes.`,
        );
      }
    }
  }
  if (errors.length > 0) {
    throw new ReleaseError(errors.join('\n'));
  }
}

/** The one version of all packages, with versioning fixed */
export function fixedVersion(packages) {
  const versions = [...new Set(packages.map((p) => p.version))];
  if (versions.length !== 1) {
    throw new ReleaseError(
      `With versioning fixed, all packages must have the same version, but they have ${packages
        .map((p) => `${p.name}@${p.version}`)
        .join(', ')}. Make them the same by hand first, or use versioning independent.`,
    );
  }
  return versions[0];
}

export function tagOf(mode, p) {
  return mode === 'fixed' ? `v${p.version}` : `${p.name}@${p.version}`;
}

/** The file name of the packed package, unique per package name */
export function tarballName(name) {
  // npm names can not have a +
  return `${name.replace(/^@/, '').replace('/', '+')}.tgz`;
}

export function detectManager(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) {
    return 'pnpm';
  }
  if (fs.existsSync(path.join(root, 'package-lock.json')) || fs.existsSync(path.join(root, 'npm-shrinkwrap.json'))) {
    return 'npm';
  }
  throw new ReleaseError('Found no pnpm-lock.yaml or package-lock.json in the root of the repo. Commit one.');
}

// ---------------------------------------------------------------------------
// npm and GitHub

/**
 * Whether name@version is on npm, and the commit it was published from
 * (gitHead), if npm has one.
 */
export function npmView(ctx, name, version) {
  const result = ctx.exec(
    'npm',
    ['view', `${name}@${version}`, 'version', 'gitHead', '--json', '--registry', REGISTRY],
    { cwd: ctx.temp },
  );
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    data = undefined;
  }
  if (result.status === 0 && data !== undefined) {
    // A list when npm finds more than one version, a string when there is
    // only the version and no gitHead
    const last = Array.isArray(data) ? data[data.length - 1] : data;
    const found = typeof last === 'string' ? last : last?.version;
    if (found === version) {
      const gitHead = typeof last === 'object' && SHA.test(last.gitHead ?? '') ? last.gitHead : null;
      return { published: true, gitHead };
    }
  }
  if (result.status !== 0 && data?.error?.code === 'E404') {
    return { published: false, gitHead: null };
  }
  throw new ReleaseError(
    `Could not check ${name}@${version} on npm. Run the workflow again.\n${result.stdout}${result.stderr}`,
  );
}

function ghJson(ctx, endpoint) {
  const result = ctx.exec('gh', ['api', endpoint]);
  let data;
  try {
    data = JSON.parse(result.stdout);
  } catch {
    data = undefined;
  }
  if (result.status === 0 && data !== undefined) {
    return { status: 200, data };
  }
  if (/\(HTTP 404\)/.test(result.stderr) || String(data?.status) === '404') {
    return { status: 404, data };
  }
  throw new ReleaseError(`gh api ${endpoint} failed. Run the workflow again.\n${result.stdout}${result.stderr}`);
}

export function tagExists(ctx, tag) {
  const { status, data } = ghJson(ctx, `repos/${ctx.repo}/git/matching-refs/tags/${tag}`);
  return status === 200 && Array.isArray(data) && data.some((ref) => ref.ref === `refs/tags/${tag}`);
}

/** The commit of a tag, or null when there is no tag */
export function tagCommit(ctx, tag) {
  if (!tagExists(ctx, tag)) {
    return null;
  }
  const { status, data } = ghJson(ctx, `repos/${ctx.repo}/commits/refs/tags/${tag}`);
  if (status !== 200 || !SHA.test(data?.sha ?? '')) {
    throw new ReleaseError(`Could not find the commit of the tag ${tag}. Run the workflow again.`);
  }
  return data.sha;
}

function releaseExists(ctx, tag) {
  return ghJson(ctx, `repos/${ctx.repo}/releases/tags/${tag}`).status === 200;
}

// ---------------------------------------------------------------------------
// Publish

/**
 * What is not released yet. A version is released when it has a tag.
 * missing are the packages to publish to npm. releases are the tags to make,
 * each on the commit the packages were published from.
 */
export function plan(ctx, packages, mode) {
  checkMode(mode);
  if (mode === 'fixed') {
    const version = fixedVersion(packages);
    const tag = `v${version}`;
    if (tagExists(ctx, tag)) {
      ctx.log(`${tag} is already released`);
      return { pending: false, missing: [], releases: [] };
    }
    const missing = [];
    let commit = null;
    for (const p of packages) {
      const npm = npmView(ctx, p.name, version);
      if (npm.published) {
        ctx.log(`${p.name}@${version} is already on npm, from commit ${npm.gitHead ?? '(unknown)'}`);
        commit = npm.gitHead ?? commit;
      } else {
        ctx.log(`${p.name}@${version} is new`);
        missing.push(p);
      }
    }
    if (missing.length > 0) {
      commit = ctx.sha;
    } else if (!commit) {
      throw new ReleaseError(
        `All packages are on npm, but npm does not know which commit they came from. Make the tag ${tag} and the GitHub release by hand.`,
      );
    }
    return { pending: true, missing, releases: [{ tag, commit, notes: 'github' }] };
  }

  const missing = [];
  const releases = [];
  for (const p of packages) {
    const tag = tagOf(mode, p);
    if (tagExists(ctx, tag)) {
      continue;
    }
    const npm = npmView(ctx, p.name, p.version);
    let commit = ctx.sha;
    if (npm.published) {
      ctx.log(`${tag} is on npm, from commit ${npm.gitHead ?? '(unknown)'}, but has no tag`);
      if (!npm.gitHead) {
        throw new ReleaseError(`npm does not know which commit ${tag} came from. Make the tag and the GitHub release by hand.`);
      }
      commit = npm.gitHead;
    } else {
      ctx.log(`${tag} is new`);
      missing.push(p);
    }
    releases.push({ tag, commit, dir: p.dir, name: p.name, version: p.version });
  }
  if (releases.length === 0) {
    ctx.log('All versions are released');
  }
  return { pending: releases.length > 0, missing, releases };
}

/** Writes JSON like the file had it: the same indent and the last newline */
export function updateJsonFile(file, update) {
  const text = fs.readFileSync(file, 'utf8');
  const data = JSON.parse(text);
  update(data);
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? 2;
  fs.writeFileSync(file, `${JSON.stringify(data, null, indent)}${text.endsWith('\n') ? '\n' : ''}`);
}

export function build(ctx, packages, manager) {
  for (const p of packages) {
    if (!p.pkg.scripts?.build) {
      ctx.log(`${p.name} has no build script`);
      continue;
    }
    ctx.log(`Building ${p.name}`);
    const result = ctx.exec(manager, ['run', 'build'], { cwd: path.join(ctx.root, p.dir), inherit: true });
    if (result.status !== 0) {
      throw new ReleaseError(`The build of ${p.name} failed.`);
    }
  }
}

/**
 * Packs each package into out/<tarballName>. pnpm pack turns "workspace:"
 * versions into real ones. Neither npm nor pnpm sets gitHead when they pack,
 * so set it here: a new run needs it to find the published commit.
 */
export function pack(ctx, packages, manager, out) {
  fs.mkdirSync(out, { recursive: true });
  for (const p of packages) {
    const dir = path.join(ctx.root, p.dir);
    updateJsonFile(path.join(dir, 'package.json'), (pkg) => {
      pkg.gitHead = ctx.sha;
    });
    const destination = fs.mkdtempSync(path.join(ctx.temp, 'pack-'));
    const result = ctx.exec(manager, ['pack', '--pack-destination', destination], { cwd: dir, inherit: true });
    if (result.status !== 0) {
      throw new ReleaseError(`Could not pack ${p.name}.`);
    }
    const files = fs.readdirSync(destination).filter((f) => f.endsWith('.tgz'));
    if (files.length !== 1) {
      throw new ReleaseError(`${manager} pack made ${files.length} files for ${p.name}, not one.`);
    }
    const target = path.join(out, tarballName(p.name));
    fs.renameSync(path.join(destination, files[0]), target);
    ctx.log(`Packed ${p.name}@${p.version} into ${target}`);
  }
}

function globToRegExp(pattern) {
  let source = '';
  for (let i = 0; i < pattern.length; i++) {
    if (pattern.startsWith('**/', i)) {
      source += '(?:[^/]+/)*';
      i += 2;
    } else if (pattern.startsWith('**', i)) {
      source += '.*';
      i += 1;
    } else if (pattern[i] === '*') {
      source += '[^/]*';
    } else {
      source += pattern[i].replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

/**
 * Reads the files input: one path per line, relative to the package folder.
 * A line with * allows the files it matches (** for any folders). A line
 * without * is a file that must be there. Returns null when it is empty.
 */
export function parseFiles(input) {
  const lines = String(input ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
  if (lines.length === 0) {
    return null;
  }
  const required = [];
  const allowed = [];
  for (const line of lines) {
    if (line.startsWith('/') || line.includes('\\') || line.split('/').some((s) => s === '..' || s === '.' || s === '')) {
      throw new ReleaseError(`Bad path ${JSON.stringify(line)} in files. Use paths in the package, like dist/*.js.`);
    }
    if (line.includes('*')) {
      allowed.push({ line, pattern: globToRegExp(line) });
    } else {
      required.push(line);
    }
  }
  if (!required.includes('package.json')) {
    required.push('package.json');
  }
  return { required, allowed };
}

/** Problems with the files in a package, from the paths in the tarball */
export function checkFileList(entries, rules) {
  const problems = [];
  if (entries.length === 0) {
    return ['It has no files.'];
  }
  const notFiles = entries.filter((e) => e.type !== 'File');
  if (notFiles.length > 0) {
    problems.push('It has entries that are not regular files:', ...notFiles.map((e) => `  ${e.type} ${JSON.stringify(e.path)}`));
  }
  const outside = entries.filter((e) => !e.path.startsWith('package/'));
  if (outside.length > 0) {
    problems.push('It has files outside package/:', ...outside.map((e) => `  ${JSON.stringify(e.path)}`));
  }
  const paths = entries.filter((e) => e.path.startsWith('package/')).map((e) => e.path.slice('package/'.length));
  const bad = paths.filter(
    (p) => /[\u0000-\u001f\u007f\\]/.test(p) || p.split('/').some((s) => s === '' || s === '.' || s === '..'),
  );
  if (bad.length > 0) {
    problems.push('It has files with bad names:', ...bad.map((p) => `  ${JSON.stringify(p)}`));
  }
  const duplicates = [...new Set(paths.filter((p, i) => paths.indexOf(p) !== i))];
  if (duplicates.length > 0) {
    problems.push('It has these files more than once:', ...duplicates.map((p) => `  ${p}`));
  }
  // With rules, package.json is in rules.required
  if (!rules && !paths.includes('package.json')) {
    problems.push('It has no package.json.');
  }
  if (rules) {
    const missing = rules.required.filter((p) => !paths.includes(p));
    if (missing.length > 0) {
      problems.push('It is missing these files:', ...missing.map((p) => `  ${p}`));
    }
    const other = paths.filter((p) => !rules.required.includes(p) && !rules.allowed.some((a) => a.pattern.test(p)));
    if (other.length > 0) {
      problems.push('It has files that are not in files:', ...other.map((p) => `  ${JSON.stringify(p)}`));
    }
  } else {
    const dangerous = paths.filter((p) => DANGEROUS_FILES.includes(p));
    if (dangerous.length > 0) {
      problems.push(
        'It has files that change how npm installs it. List them in files if they are there on purpose:',
        ...dangerous.map((p) => `  ${p}`),
      );
    }
  }
  return problems;
}

// Sort the keys so the order does not matter
function sorted(value) {
  if (Array.isArray(value)) {
    return value.map(sorted);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, sorted(value[key])]),
    );
  }
  return value;
}

// Leaves out what npm adds at the top when it reads a manifest (_id,
// _integrity, readme and so on), and gitHead, which only the build job sets.
// An empty description is left out too: npm takes it from README.md then.
export function comparable(manifest, { ignoreDescription = false } = {}) {
  const ignored = ['gitHead', 'readme', 'readmeFilename', ...(ignoreDescription ? ['description'] : [])];
  return JSON.stringify(
    sorted(Object.fromEntries(Object.entries(manifest).filter(([key]) => !key.startsWith('_') && !ignored.includes(key)))),
    null,
    2,
  );
}

const PLAIN_RANGE = /^[\^~]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * package.json from the commit, with the changes pnpm pack makes on purpose.
 * It turns "workspace:" versions into real ones: "workspace:*" becomes the
 * version of the other package, "workspace:^" becomes "^" and the version,
 * and "workspace:^1.2.3" becomes "^1.2.3". It can leave out the pnpm and
 * packageManager fields, and the scripts that only run when packing or
 * publishing. npm pack changes none of these.
 */
export function asPacked(commit, packed, versions) {
  const m = structuredClone(commit);
  for (const field of ALL_FIELDS) {
    if (!m[field] || typeof m[field] !== 'object') {
      continue;
    }
    for (const [dep, spec] of Object.entries(m[field])) {
      if (typeof spec !== 'string' || !spec.startsWith('workspace:')) {
        continue;
      }
      const range = spec.slice('workspace:'.length);
      const version = versions.get(dep);
      if (!['*', '^', '~'].includes(range)) {
        m[field][dep] = range;
      } else if (version) {
        m[field][dep] = range === '*' ? version : `${range}${version}`;
      } else if (PLAIN_RANGE.test(packed?.[field]?.[dep] ?? '')) {
        // A package that is not published here, like a private one
        m[field][dep] = packed[field][dep];
      }
    }
  }
  for (const key of ['pnpm', 'packageManager']) {
    if (!(key in (packed ?? {}))) {
      delete m[key];
    }
  }
  if (m.scripts && typeof m.scripts === 'object') {
    for (const script of PACK_SCRIPTS) {
      if (!packed?.scripts || !(script in packed.scripts)) {
        delete m.scripts[script];
      }
    }
    if (Object.keys(m.scripts).length === 0 && !('scripts' in (packed ?? {}))) {
      delete m.scripts;
    }
  }
  return m;
}

/** Problems with the manifest in a package, compared with the commit */
export function checkManifest({ packed, commit, name, version, sha, versions }) {
  const workspace = ALL_FIELDS.flatMap((field) =>
    Object.entries(packed[field] && typeof packed[field] === 'object' ? packed[field] : {}),
  ).filter(([, spec]) => String(spec).startsWith('workspace:'));
  const publishConfigOk =
    !('publishConfig' in packed) || JSON.stringify(packed.publishConfig) === '{"access":"public"}';
  if (packed.name !== name || packed.version !== version || packed.gitHead !== sha || !publishConfigOk || workspace.length > 0) {
    return [
      `It has ${JSON.stringify({
        name: packed.name,
        version: packed.version,
        gitHead: packed.gitHead,
        publishConfig: packed.publishConfig,
        workspace: Object.fromEntries(workspace),
      })}`,
      `Expected name ${name}, version ${version}, gitHead ${sha}, no publishConfig other than {"access":"public"}, and no "workspace:" versions.`,
    ];
  }
  const ignoreDescription = !commit.description;
  const actual = comparable(packed, { ignoreDescription });
  const expected = comparable(asPacked(commit, packed, versions), { ignoreDescription });
  if (actual !== expected) {
    return [
      'Its package.json is not the same as in the commit.',
      'In the package:',
      actual,
      'In the commit, with the changes pnpm pack makes:',
      expected,
    ];
  }
  return [];
}

function npmModules(ctx) {
  const result = ctx.exec('npm', ['root', '-g'], { cwd: ctx.temp });
  if (result.status !== 0) {
    throw new ReleaseError(`npm root -g failed:\n${result.stderr}`);
  }
  return path.join(result.stdout.trim(), 'npm', 'node_modules');
}

/**
 * Checks each packed file from the build job before npm reads it. The build
 * job ran code from dependencies, so it is not trusted. The files are listed
 * with npm's own tar, and the manifest is read with npm's own pacote and the
 * options npm publish uses, so this sees what npm publishes.
 */
export async function checkTarballs(ctx, packages, all, dir, filesInput) {
  const rules = parseFiles(filesInput);
  const modules = npmModules(ctx);
  const require = createRequire(import.meta.url);
  const pacote = require(path.join(modules, 'pacote'));
  const tar = require(path.join(modules, 'tar'));
  const options = { fullMetadata: true, fullReadJson: true };
  const versions = new Map(all.map((p) => [p.name, p.version]));
  const errors = [];
  for (const p of packages) {
    const file = path.join(dir, tarballName(p.name));
    const fail = (lines) => errors.push([`${tarballName(p.name)} (${p.name}):`, ...lines].join('\n'));
    let stat;
    try {
      stat = fs.lstatSync(file);
    } catch {
      fail(['It is missing from the build job. Run the workflow again.']);
      continue;
    }
    if (!stat.isFile()) {
      fail(['It is not a plain file.']);
      continue;
    }
    // onentry, not onReadEntry: tar 7 still takes the old name, and tar 6
    // (in older npm) only knows it
    const entries = [];
    try {
      await tar.t({ file, strict: true, onentry: (entry) => entries.push({ type: entry.type, path: entry.path }) });
    } catch (error) {
      fail([`Could not read it: ${error.message}`]);
      continue;
    }
    const fileProblems = checkFileList(entries, rules);
    if (fileProblems.length > 0) {
      fail([...fileProblems, 'If the files changed on purpose, update files in the publish workflow.']);
      continue;
    }
    let packed;
    let commit;
    try {
      packed = await pacote.manifest(`file:${file}`, options);
    } catch (error) {
      fail([`Could not read its package.json: ${error.message}`]);
      continue;
    }
    // Only package.json, so npm can not fill in fields from other files
    const commitDir = fs.mkdtempSync(path.join(ctx.temp, 'commit-'));
    fs.copyFileSync(path.join(ctx.root, p.dir, 'package.json'), path.join(commitDir, 'package.json'));
    try {
      commit = await pacote.manifest(`file:${commitDir}`, options);
    } catch (error) {
      fail([`Could not read ${p.dir}/package.json from the commit: ${error.message}`]);
      continue;
    }
    const problems = checkManifest({ packed, commit, name: p.name, version: p.version, sha: ctx.sha, versions });
    if (problems.length > 0) {
      fail(problems);
    }
  }
  if (errors.length > 0) {
    throw new ReleaseError(errors.join('\n\n'));
  }
}

/** npm 11.5.1 is the first npm with trusted publishing */
export function checkNpmVersion(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  const [major, minor, patch] = match ? match.slice(1).map(Number) : [0, 0, 0];
  const ok = major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1)));
  if (!ok) {
    throw new ReleaseError(`npm ${version} can not publish with trusted publishing. It needs npm 11.5.1 or newer: use a newer node-version.`);
  }
}

/**
 * No npm token: npm logs in with trusted publishing. --ignore-scripts makes
 * sure no package script runs. In dependency order, so a package is on npm
 * before the packages that use it. Stops at the first error.
 */
export function publish(ctx, packages, dir) {
  const version = ctx.exec('npm', ['--version'], { cwd: ctx.temp });
  checkNpmVersion(version.stdout.trim());
  for (const p of packages) {
    ctx.log(`Publishing ${p.name}@${p.version}`);
    const result = ctx.exec(
      'npm',
      ['publish', path.join(dir, tarballName(p.name)), '--ignore-scripts', '--access', 'public', '--registry', REGISTRY],
      { cwd: ctx.temp, inherit: true },
    );
    if (result.status !== 0) {
      throw new ReleaseError(
        `Could not publish ${p.name}@${p.version}. Run the workflow again when the problem is fixed. It does not publish a version twice.`,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Release notes and GitHub releases

/**
 * The newest tag of this package at or before commit, or null. Leaves out
 * the tag of version, so it also works when that tag is made already.
 */
export function previousTag(root, name, version, commit) {
  const exclude = version ? ['--exclude', `${name}@${version}`] : [];
  const result = exec('git', ['describe', '--tags', '--abbrev=0', '--match', `${name}@*`, ...exclude, commit], {
    cwd: root,
  });
  return result.status === 0 ? result.stdout.trim() : null;
}

/** The commits from (not included) to commit that change dir */
export function commitsSince(root, dir, from, commit) {
  const out = git(root, ['log', '--format=%h%x00%s', `${from}..${commit}`, '--', dir]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [sha, subject] = line.split('\0');
      return { sha, subject };
    })
    .filter((c) => !RELEASE_SUBJECT.test(c.subject));
}

/** Markdown with the commits that changed the package since its last tag */
export function releaseNotes(root, { dir, name, version }, commit, limit) {
  const tag = previousTag(root, name, version, commit);
  if (!tag) {
    return `First release of \`${name}\`.`;
  }
  const commits = commitsSince(root, dir, tag, commit);
  if (commits.length === 0) {
    return `No commits changed \`${dir}\` since \`${tag}\`.`;
  }
  const shown = limit ? commits.slice(0, limit) : commits;
  const lines = shown.map((c) => `- ${c.subject} (${c.sha})`);
  if (shown.length < commits.length) {
    lines.push(`- and ${commits.length - shown.length} more`);
  }
  return [`Changes in \`${dir}\` since \`${tag}\`:`, '', ...lines].join('\n');
}

/** Checks the releases output of the publish job */
export function parseReleases(input) {
  let releases;
  try {
    releases = JSON.parse(input);
  } catch {
    throw new ReleaseError('RELEASES is not valid JSON.');
  }
  const ok =
    Array.isArray(releases) &&
    releases.every(
      (r) =>
        r &&
        typeof r.tag === 'string' &&
        /^(?:v\d+\.\d+\.\d+|(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*@\d+\.\d+\.\d+)$/.test(r.tag) &&
        SHA.test(r.commit ?? '') &&
        (r.notes === 'github' || (typeof r.dir === 'string' && typeof r.name === 'string' && typeof r.version === 'string')),
    );
  if (!ok) {
    throw new ReleaseError(`RELEASES has an unexpected shape: ${input}`);
  }
  return releases;
}

/**
 * Creates a tag and a GitHub release for each release. A re-run, or a tag
 * made while the run waited, can find the tag already there. GitHub ignores
 * --target then, so check that the tag is on the published commit.
 */
export function createReleases(ctx, releases) {
  let failed = false;
  for (const r of releases) {
    const tagged = tagCommit(ctx, r.tag);
    if (tagged && tagged !== r.commit) {
      ctx.log(`${r.tag} is on commit ${tagged}, but npm has ${r.commit}. Fix the tag by hand.`);
      failed = true;
      continue;
    }
    if (tagged && releaseExists(ctx, r.tag)) {
      ctx.log(`The release ${r.tag} is already made`);
      continue;
    }
    const args = ['release', 'create', r.tag, '--target', r.commit, '--title', r.tag];
    if (r.notes === 'github') {
      args.push('--generate-notes');
    } else {
      let notes;
      try {
        notes = releaseNotes(ctx.root, r, r.commit);
      } catch (error) {
        ctx.log(`Could not make release notes for ${r.tag}: ${error.message}`);
        notes = 'See the commits for the changes.';
      }
      const file = path.join(fs.mkdtempSync(path.join(ctx.temp, 'notes-')), 'notes.md');
      fs.writeFileSync(file, `${notes}\n`);
      args.push('--notes-file', file);
    }
    const result = ctx.exec('gh', args, { inherit: true });
    if (result.status !== 0) {
      ctx.log(`Could not create the release ${r.tag}.`);
      failed = true;
    }
  }
  if (failed) {
    throw new ReleaseError('Some tags or releases are not made. See above, then run the job again.');
  }
}

// ---------------------------------------------------------------------------
// Bump

export function incVersion(version, bump) {
  const match = VERSION.exec(version ?? '');
  if (!match) {
    throw new ReleaseError(`Can not bump the version ${version}. Only x.y.z versions are supported.`);
  }
  const [major, minor, patch] = match.slice(1).map(Number);
  switch (bump) {
    case 'major':
      return `${major + 1}.0.0`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    case 'patch':
      return `${major}.${minor}.${patch + 1}`;
    default:
      throw new ReleaseError(`Unknown bump ${JSON.stringify(bump)}. Use ${BUMPS.join(', ')}.`);
  }
}

function checkBump(token, bump) {
  if (!BUMPS.includes(bump)) {
    throw new ReleaseError(`Unknown bump in ${JSON.stringify(token)}. Use ${BUMPS.join(', ')}.`);
  }
  return bump;
}

function shortName(name) {
  return name.replace(/^@[^/]+\//, '');
}

/** The package for a name in the release input: the full name, or without the scope */
function findPackage(packages, token, name) {
  const exact = packages.find((p) => p.name === name);
  if (exact) {
    return exact;
  }
  const short = packages.filter((p) => shortName(p.name) === name);
  if (short.length > 1) {
    throw new ReleaseError(`${JSON.stringify(token)} can be ${short.map((p) => p.name).join(' or ')}. Use the full name.`);
  }
  if (short.length === 0) {
    throw new ReleaseError(
      `Unknown package ${JSON.stringify(token)}. Use one of: ${packages.map((p) => p.name).join(', ')}`,
    );
  }
  return short[0];
}

/**
 * Reads the release input, like "express-extras config:patch" or
 * "@devmoods/postgres, sentry:minor". "changed" (or "changed:patch") adds the
 * packages in changed, the packages with commits since their last release. A
 * package named in the input keeps its own bump. Returns a Map from package
 * name to { bump, reason }.
 */
export function parseRequest(input, defaultBump, packages, changed = []) {
  checkBump(defaultBump, defaultBump);
  const tokens = splitList(input);
  if (tokens.length === 0) {
    throw new ReleaseError(
      `Say which packages to release, or "changed". One of: ${packages.map((p) => p.name).join(', ')}`,
    );
  }
  const request = new Map();
  let changedBump = null;
  for (const token of tokens) {
    const colon = token.lastIndexOf(':');
    const name = colon === -1 ? token : token.slice(0, colon);
    const bump = checkBump(token, colon === -1 ? defaultBump : token.slice(colon + 1));
    if (name === 'changed') {
      if (changedBump) {
        throw new ReleaseError('changed is in the list twice.');
      }
      changedBump = bump;
      continue;
    }
    const p = findPackage(packages, token, name);
    if (request.has(p.name)) {
      throw new ReleaseError(`${p.name} is in the list twice.`);
    }
    request.set(p.name, { bump, reason: `asked for (${bump})` });
  }
  if (changedBump) {
    for (const { name, count } of changed) {
      if (!request.has(name)) {
        request.set(name, {
          bump: changedBump,
          reason: `changed, ${count} ${count === 1 ? 'commit' : 'commits'} (${changedBump})`,
        });
      }
    }
    if (request.size === 0) {
      throw new ReleaseError('No package changed since its last release.');
    }
  }
  return request;
}

/**
 * The new versions. A package that uses a bumped package with "workspace:"
 * gets a patch bump too, since the published package has the exact version
 * of the other one.
 */
export function planBumps(packages, request) {
  const bumps = new Map(request);
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of packages) {
      if (bumps.has(p.name)) {
        continue;
      }
      const dep = workspaceDeps(p.pkg, RUNTIME_FIELDS).find((d) => bumps.has(d));
      if (dep) {
        bumps.set(p.name, { bump: 'patch', reason: `uses \`${dep}\`` });
        changed = true;
      }
    }
  }
  return packages
    .filter((p) => bumps.has(p.name))
    .map((p) => ({
      dir: p.dir,
      name: p.name,
      from: p.version,
      to: incVersion(p.version, bumps.get(p.name).bump),
      reason: bumps.get(p.name).reason,
    }));
}

/**
 * The packages with commits since their last tag, with the number of
 * commits. A package without a tag is not in the list.
 */
export function changedPackages(root, packages, commit) {
  return packages
    .map((p) => {
      const tag = previousTag(root, p.name, null, commit);
      const count = tag ? commitsSince(root, p.dir, tag, commit).length : 0;
      return { name: p.name, count };
    })
    .filter((p) => p.count > 0);
}

/** Release notes from GitHub, the same as the GitHub release gets */
function githubNotes(ctx, tag, commit, previous) {
  const args = [
    'api',
    `repos/${ctx.repo}/releases/generate-notes`,
    '-f',
    `tag_name=${tag}`,
    '-f',
    `target_commitish=${commit}`,
  ];
  if (previous) {
    args.push('-f', `previous_tag_name=${previous}`);
  }
  const result = ctx.exec('gh', [...args, '--jq', '.body']);
  if (result.status !== 0) {
    throw new ReleaseError(
      `Could not make release notes with GitHub. The job needs the permission contents: write.\n${result.stderr}`,
    );
  }
  return result.stdout.trim();
}

function localTagExists(root, tag) {
  return exec('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { cwd: root }).status === 0;
}

function branchPart(name) {
  return shortName(name).replace(/[^a-z0-9_-]+/g, '-');
}

function cut(text, limit) {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n\n(Cut here. See the commits for the rest.)`;
}

/** Bumps the versions in package.json and package-lock.json */
export function writeVersions(root, bumps) {
  for (const b of bumps) {
    updateJsonFile(path.join(root, b.dir, 'package.json'), (pkg) => {
      pkg.version = b.to;
    });
  }
  // npm keeps the versions of the workspace packages in package-lock.json
  const lock = path.join(root, 'package-lock.json');
  if (fs.existsSync(lock)) {
    updateJsonFile(lock, (data) => {
      for (const b of bumps) {
        const key = b.dir === '.' ? '' : b.dir;
        if (data.packages?.[key] && 'version' in data.packages[key]) {
          data.packages[key].version = b.to;
        }
        if (b.dir === '.' && 'version' in data) {
          data.version = b.to;
        }
      }
    });
  }
}

/**
 * Bumps the versions, and returns the branch, the title and the body of the
 * release PR. Changes no file when it fails.
 */
export function bumpVersions(ctx, { packagesInput, mode, bump, request: requestInput }) {
  checkMode(mode);
  const packages = readPackages(ctx.root, packagesInput);
  checkPackages(packages, ctx.repo);
  const head = git(ctx.root, ['rev-parse', 'HEAD']);
  let bumps;
  let branch;
  let title;
  const body = [];

  if (mode === 'fixed') {
    if (splitList(requestInput).length > 0) {
      throw new ReleaseError('release only works with versioning independent. With fixed, all packages are released.');
    }
    checkBump(bump, bump);
    const from = fixedVersion(packages);
    const to = incVersion(from, bump);
    bumps = packages.map((p) => ({ dir: p.dir, name: p.name, from, to, reason: bump }));
    branch = `release/v${to}`;
    title = `Release v${to}`;
    const notes = githubNotes(ctx, `v${to}`, head, localTagExists(ctx.root, `v${from}`) ? `v${from}` : null);
    body.push(
      'Merge this PR to publish the new version to npm. The release notes below go into the GitHub release.',
      '',
      '| Package | From | To |',
      '| --- | --- | --- |',
      ...bumps.map((b) => `| \`${b.name}\` | ${b.from} | ${b.to} |`),
      '',
      cut(notes, PR_BODY_LIMIT - 2000),
    );
  } else {
    const changed = changedPackages(ctx.root, packages, head);
    const request = parseRequest(requestInput, bump, packages, changed);
    bumps = planBumps(packages, request);
    const tags = bumps.map((b) => `${b.name}@${b.to}`);
    branch = `release/${bumps
      .filter((b) => request.has(b.name))
      .map((b) => `${branchPart(b.name)}-${b.to}`)
      .join('+')}`;
    if (branch.length > 100) {
      const hash = crypto.createHash('sha256').update(tags.join(' ')).digest('hex').slice(0, 8);
      branch = `release/${bumps.length}-packages-${hash}`;
    }
    title = `Release ${tags.join(', ')}`;
    const notReleased = changed.filter((p) => !bumps.some((b) => b.name === p.name));
    body.push(
      'Merge this PR to publish these packages to npm. Each gets a tag and a GitHub release with the notes below.',
      '',
      '| Package | From | To | Why |',
      '| --- | --- | --- | --- |',
      ...bumps.map((b) => `| \`${b.name}\` | ${b.from} | ${b.to} | ${b.reason} |`),
    );
    if (notReleased.length > 0) {
      body.push(
        '',
        `Changed since their last release, but not in this one: ${notReleased
          .map((p) => `\`${p.name}\` (${p.count} ${p.count === 1 ? 'commit' : 'commits'})`)
          .join(', ')}.`,
      );
    }
    for (const b of bumps) {
      body.push('', `## \`${b.name}@${b.to}\``, '', releaseNotes(ctx.root, { ...b, version: b.to }, head, PR_NOTES_LIMIT));
    }
  }

  // Last, so nothing is changed when a step above fails
  writeVersions(ctx.root, bumps);
  return { branch, title, body: `${cut(body.join('\n'), PR_BODY_LIMIT)}\n` };
}

// ---------------------------------------------------------------------------
// Commands

function setOutput(name, value) {
  const text = String(value);
  if (text.includes('\n')) {
    throw new Error(`Output ${name} has a newline`);
  }
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${text}\n`);
  }
  console.log(`${name}=${text}`);
}

function context(env) {
  const temp = env.RUNNER_TEMP || os.tmpdir();
  return {
    root: process.cwd(),
    repo: env.GITHUB_REPOSITORY,
    sha: env.GITHUB_SHA,
    temp,
    exec,
    log: (line) => console.log(line),
  };
}

function needEnv(env, names) {
  for (const name of names) {
    if (!env[name]) {
      throw new ReleaseError(`${name} is not set.`);
    }
  }
}

/**
 * The packages in MISSING, a JSON list of folders from an earlier step. Each
 * must be one of packages, so the order stays the same.
 */
export function selectMissing(packages, input) {
  let dirs;
  try {
    dirs = JSON.parse(input ?? '');
  } catch {
    throw new ReleaseError('MISSING is not valid JSON.');
  }
  if (!Array.isArray(dirs) || !dirs.every((d) => typeof d === 'string')) {
    throw new ReleaseError('MISSING must be a list of folders.');
  }
  const unknown = dirs.filter((d) => !packages.some((p) => p.dir === d));
  if (unknown.length > 0) {
    throw new ReleaseError(`MISSING has folders that are not in packages: ${unknown.join(', ')}`);
  }
  return packages.filter((p) => dirs.includes(p.dir));
}

export async function main(argv, env = process.env) {
  const [command, ...args] = argv;
  const ctx = context(env);
  const packagesInput = env.PACKAGES ?? '.';
  const mode = env.VERSIONING || 'fixed';
  switch (command) {
    case 'check': {
      needEnv(env, ['GITHUB_REPOSITORY', 'GITHUB_SHA']);
      checkMode(mode);
      parseFiles(env.FILES);
      const packages = readPackages(ctx.root, packagesInput);
      checkPackages(packages, ctx.repo);
      const manager = detectManager(ctx.root);
      const result = plan(ctx, packages, mode);
      setOutput('pending', result.pending);
      setOutput('missing', JSON.stringify(result.missing.map((p) => p.dir)));
      setOutput('manager', manager);
      return;
    }
    case 'build': {
      build(ctx, readPackages(ctx.root, packagesInput), detectManager(ctx.root));
      return;
    }
    case 'pack': {
      needEnv(env, ['GITHUB_SHA']);
      const packages = selectMissing(readPackages(ctx.root, packagesInput), env.MISSING);
      pack(ctx, packages, detectManager(ctx.root), path.join(ctx.temp, 'packages'));
      return;
    }
    case 'plan-publish': {
      needEnv(env, ['GITHUB_REPOSITORY', 'GITHUB_SHA', 'RUNNER_TEMP']);
      // Names and versions from the commit, not from the build job
      const head = git(ctx.root, ['rev-parse', 'HEAD']);
      if (head !== ctx.sha) {
        throw new ReleaseError(`The checkout is at ${head}, not ${ctx.sha}.`);
      }
      checkMode(mode);
      parseFiles(env.FILES);
      const packages = readPackages(ctx.root, packagesInput);
      checkPackages(packages, ctx.repo);
      const result = plan(ctx, packages, mode);
      setOutput('missing', JSON.stringify(result.missing.map((p) => p.dir)));
      setOutput('releases', JSON.stringify(result.releases));
      return;
    }
    case 'check-packages':
    case 'publish': {
      needEnv(env, ['GITHUB_SHA', 'RUNNER_TEMP']);
      const packages = readPackages(ctx.root, packagesInput);
      const missing = selectMissing(packages, env.MISSING);
      const dir = path.join(ctx.temp, 'packages');
      if (command === 'publish') {
        publish(ctx, missing, dir);
      } else {
        await checkTarballs(ctx, missing, packages, dir, env.FILES);
      }
      return;
    }
    case 'release': {
      needEnv(env, ['GITHUB_REPOSITORY']);
      createReleases(ctx, parseReleases(env.RELEASES));
      return;
    }
    case 'bump': {
      needEnv(env, ['GITHUB_REPOSITORY']);
      const [out] = args;
      if (!out) {
        throw new ReleaseError('Say which folder to write the PR to.');
      }
      const result = bumpVersions(ctx, {
        packagesInput,
        mode,
        bump: env.BUMP,
        request: env.RELEASE,
      });
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, 'branch'), result.branch);
      fs.writeFileSync(path.join(out, 'title'), result.title);
      fs.writeFileSync(path.join(out, 'body.md'), result.body);
      console.log(result.title);
      return;
    }
    default:
      throw new ReleaseError(
        `Unknown command ${JSON.stringify(command)}. Use check, build, pack, plan-publish, check-packages, publish, release or bump.`,
      );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((error) => {
    if (error instanceof ReleaseError) {
      process.stderr.write(`${error.message}\n`);
      process.exit(1);
    }
    throw error;
  });
}
