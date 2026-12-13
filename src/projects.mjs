import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, parse, sep } from 'node:path';
import { promisify } from 'node:util';
import { activeStates, Problem } from './store.mjs';

const exec = promisify(execFile);
export const canonical = path => process.platform === 'win32' ? path.toLowerCase() : path;
export function safeDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path)) ||
      path.split(/[\\/]/).some(part => part === '..' || part === '.')) {
    throw new Problem(400, '実在するローカル絶対パスを指定してください。');
  }
  try {
    let current = parse(path).root;
    for (const part of path.slice(current.length).split(/[\\/]/).filter(Boolean)) {
      if (process.platform === 'win32' && /[:. ]$|:/.test(part)) throw new Error();
      current = join(current, part);
      const info = lstatSync(current);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error();
    }
    return realpathSync.native(current);
  } catch {
    throw new Problem(400, 'フォルダが存在しないか、リンクまたはジャンクションを含んでいます。');
  }
}

export function ensureDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path)) ||
      path.split(/[\\/]/).some(part => part === '..' || part === '.')) {
    throw new Problem(400, '実在するローカル絶対パスを指定してください。');
  }
  const root = parse(path).root;
  const parts = path.slice(root.length).split(/[\\/]/).filter(Boolean);
  if (!parts.length) return safeDirectory(path);
  let current = root;
  const missing = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (process.platform === 'win32' && /[:. ]$|[<>:"|?*]/.test(part)) {
      throw new Problem(400, 'フォルダ名に使用できない文字が含まれています。');
    }
    current = join(current, part);
    if (!existsSync(current)) {
      missing.push(...parts.slice(i));
      break;
    }
  }
  if (!missing.length) return safeDirectory(path);
  let base = safeDirectory(dirname(join(root, ...parts.slice(0, parts.length - missing.length + 1))));
  for (const part of missing) {
    base = join(base, part);
    mkdirSync(base);
  }
  return safeDirectory(base);
}

export function projectFolderName(name) {
  const value = typeof name === 'string' ? name.trim() : '';
  if (!value || value.length > 80 || value.startsWith('.') || value.endsWith('.') ||
      /[<>:"/\\|?*\x00-\x1f]/.test(value) ||
      /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(value)) {
    throw new Problem(400, 'Windows で使用できるフォルダ名を80文字以内で入力してください。');
  }
  return value;
}

export function createProjectDirectory(parent, name) {
  const directory = join(safeDirectory(parent), projectFolderName(name));
  try {
    mkdirSync(directory);
  } catch (error) {
    if (error.code === 'EEXIST') throw new Problem(409, '同じ名前のフォルダまたはファイルがあります。');
    if (['EACCES', 'EPERM'].includes(error.code)) throw new Problem(403, 'この場所にフォルダを作成できません。');
    throw error;
  }
  return directory;
}

export function contains(parent, child) {
  const prefix = canonical(parent);
  const path = canonical(child);
  return prefix === path || path.startsWith(prefix.endsWith(sep) ? prefix : prefix + sep);
}

export function remoteProjectDirectory(configuredRoot, relative) {
  if (typeof relative !== 'string' || relative.length > 1024 ||
      (relative !== '' && relative.split('/').some(part => !part || part.startsWith('.') || /[<>:"\\|?*\x00-\x1f]/.test(part)))) {
    throw new Problem(400, 'プロジェクトフォルダの相対パスが無効です。');
  }
  const root = safeDirectory(configuredRoot);
  const folder = safeDirectory(join(root, relative));
  if (!contains(root, folder)) throw new Problem(403, '設定されたプロジェクトフォルダ内を指定してください。');
  return { root, folder };
}

export async function listProjectFolders(store, configuredRoot, relative) {
  const { root, folder } = remoteProjectDirectory(configuredRoot, relative);
  const [worktree, entries] = await Promise.all([
    treeRoot(folder),
    readdir(folder, { withFileTypes: true }).catch(() => { throw new Problem(403, 'フォルダの一覧を取得できません。'); }),
  ]);
  remoteProjectDirectory(configuredRoot, relative);
  const projects = new Map(store.all('SELECT id,name,path FROM projects WHERE removed=0')
    .map(({ id, name, path }) => [canonical(path), { id, name }]));
  const folders = entries.filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name, 'ja', { numeric: true }))
    .map(entry => ({ name: entry.name, project: projects.get(canonical(join(folder, entry.name))) ?? null }));
  const insideWorktree = Boolean(worktree && canonical(worktree) !== canonical(folder));
  return {
    root, folders, project: projects.get(canonical(folder)) ?? null,
    canCreate: !worktree, canRegister: Boolean(relative && !insideWorktree), insideWorktree,
  };
}

let cachedGitEnv = null;
function gitEnv() {
  if (cachedGitEnv) return cachedGitEnv;
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' };
  for (const key of Object.keys(env)) {
    if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|EXTERNAL_DIFF|CONFIG.*)$/i.test(key)) delete env[key];
  }
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  cachedGitEnv = Object.freeze(env);
  return cachedGitEnv;
}

async function git(cwd, args, maxBuffer = 1024 * 1024, overrides = []) {
  const { stdout } = await exec('git', ['--no-pager', '-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false',
    '-c', 'core.hooksPath=/dev/null', ...overrides, ...args], { cwd, env: gitEnv(), maxBuffer, timeout: 12_000, windowsHide: true });
  return stdout;
}

export async function treeRoot(cwd) {
  try {
    const root = safeDirectory((await git(cwd, ['rev-parse', '--show-toplevel'])).trimEnd());
    if (!contains(root, cwd)) throw new Problem(409, 'Git の作業ツリーを確認できません。');
    return root;
  } catch (error) {
    if (/not a git repository/i.test(error.stderr ?? '')) return null;
    throw new Problem(409, 'Git の作業ツリーを確認できません。');
  }
}

export function registerProject(store, path, root, rawName) {
  const name = (rawName || basename(path)).trim();
  if (!name || name.length > 120) throw new Problem(400, 'プロジェクト名の長さが無効です。');
  const previous = store.all('SELECT * FROM projects').find(project => canonical(project.path) === canonical(path));
  if (previous && !previous.removed) throw new Problem(409, '同じフォルダは登録済みです。');
  if (previous) {
    if (canonical(previous.root) !== canonical(root)) throw new Problem(409, '以前登録した作業ツリーと一致しません。');
    store.run('UPDATE projects SET removed=0,name=? WHERE id=?', name, previous.id);
    return previous.id;
  }
  const id = randomUUID();
  store.run('INSERT INTO projects(id,name,path,root) VALUES (?,?,?,?)', id, name, path, root);
  return id;
}

export function removeProject(store, id) {
  const project = store.get('SELECT id FROM projects WHERE id=? AND removed=0', id);
  if (!project) throw new Problem(404, 'プロジェクトが見つかりません。');
  if (store.all('SELECT state,unresolved FROM sessions WHERE project=?', id).some(session => activeStates.has(session.state) || session.unresolved)) {
    throw new Problem(409, 'プロジェクト内に実行中または確認が必要なセッションがあります。');
  }
  store.run('UPDATE projects SET removed=1 WHERE id=?', id);
}

async function untrackedFile(root, path) {
  const pieces = path.split('/');
  if (pieces.some(part => !part || part === '..' || part === '.' || /[\\:]/.test(part))) return null;
  let current = root;
  let info;
  for (const part of pieces) {
    current = join(current, part);
    info = lstatSync(current);
    if (info.isSymbolicLink()) return null;
  }
  if (!info?.isFile() || info.size > 48 * 1024 || !contains(root, realpathSync.native(current))) return null;
  const file = await open(current, 'r');
  try {
    const buffer = Buffer.alloc(48 * 1024 + 1);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const data = buffer.subarray(0, bytesRead);
    if (bytesRead >= buffer.length || data.includes(0)) return null;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
    return text.split(/\r?\n/).map(line => '+' + line).join('\n');
  } finally {
    await file.close();
  }
}

export async function review(cwd) {
  cwd = safeDirectory(cwd);
  const root = await treeRoot(cwd);
  if (!root) return { kind: 'none', message: 'Git 未使用です。編集・実行結果は会話とツールログで確認できます。' };
  let base = 'HEAD';
  try { await git(root, ['rev-parse', '--verify', 'HEAD']); } catch (error) {
    if (error.code !== 128) throw new Problem(409, 'Git の比較基準を確認できません。');
    base = 'index';
  }
  let filters = '';
  try {
    filters = await git(cwd, ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(process|clean|smudge|required)$']);
  } catch (error) {
    if (error.code !== 1) throw new Problem(409, 'Git のコンテンツフィルターを確認できません。');
  }
  const overrides = [...new Set(filters.split('\0').filter(Boolean))]
    .flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')]);
  const diff = ['diff', '--relative', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all'];
  const scope = ['--', '.'];
  const against = base === 'HEAD' ? ['HEAD'] : [];
  const result = await Promise.all([
    git(cwd, [...diff, '--name-status', '-z', ...against, ...scope], undefined, overrides),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', ...scope]),
    git(cwd, [...diff, ...against, ...scope], 512 * 1024, overrides).catch(error => {
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return null;
      throw error;
    }),
    base === 'index' ? git(cwd, [...diff, '--cached', '--name-status', '-z', ...scope], undefined, overrides) : '',
    base === 'index' ? git(cwd, [...diff, '--cached', ...scope], 512 * 1024, overrides).catch(error => {
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return null;
      throw error;
    }) : '',
  ]).catch(() => { throw new Problem(409, 'Git 差分を読み取れませんでした。'); });
  const records = input => {
    const entries = input.split('\0').filter(Boolean);
    return Array.from({ length: entries.length / 2 }, (_, i) => ({ status: entries[i * 2], path: entries[i * 2 + 1] }));
  };
  const files = new Map([...records(result[3]), ...records(result[0])].map(file => [file.path, file]));
  const paths = result[1].split('\0').filter(Boolean);
  let previewCount = 0;
  for (const path of paths) {
    if (files.size >= 250 && !files.has(path)) break;
    const patch = previewCount++ < 6 ? await untrackedFile(cwd, path).catch(() => null) : null;
    files.set(path, { status: 'A?', path, patch });
  }
  return {
    kind: 'git', base, root, files: [...files.values()].slice(0, 250),
    truncated: new Set([...records(result[3]).map(file => file.path), ...records(result[0]).map(file => file.path), ...paths]).size > 250,
    diff: result[2], staged: base === 'index' ? result[4] : undefined,
  };
}

function resolveProjectSubpath(projectPath, relPath = '') {
  const root = safeDirectory(projectPath);
  if (typeof relPath !== 'string' || relPath.includes('\0') || relPath.includes('\\') || relPath.includes(':')) {
    throw new Problem(400, 'パスが無効です。');
  }
  const clean = relPath.replace(/^\/+|\/+$/g, '');
  if (!clean) return { root, target: root, rel: '' };
  const parts = clean.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) {
    throw new Problem(400, '相対パスに無効な要素が含まれています。');
  }
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    let info;
    try { info = lstatSync(current); } catch { throw new Problem(404, 'ファイルまたはフォルダが見つかりません。'); }
    if (info.isSymbolicLink()) throw new Problem(400, 'シンボリックリンクは参照できません。');
  }
  const real = realpathSync.native(current);
  if (!contains(root, real)) throw new Problem(403, 'プロジェクト外のパスは参照できません。');
  return { root, target: real, rel: parts.join('/') };
}

export function listProjectFiles(projectPath, relPath = '') {
  const { target, rel } = resolveProjectSubpath(projectPath, relPath);
  const info = lstatSync(target);
  if (!info.isDirectory()) throw new Problem(400, 'ディレクトリではありません。');
  const raw = readdirSync(target, { withFileTypes: true });
  const entries = [];
  for (const item of raw) {
    if (item.name === '.git' || item.name === 'node_modules' || item.isSymbolicLink()) continue;
    const itemPath = rel ? `${rel}/${item.name}` : item.name;
    if (item.isDirectory()) {
      entries.push({ name: item.name, path: itemPath, kind: 'dir', size: 0 });
      continue;
    }
    if (!item.isFile()) continue;
    try {
      const childInfo = lstatSync(join(target, item.name));
      if (childInfo.isSymbolicLink() || !childInfo.isFile()) continue;
      entries.push({ name: item.name, path: itemPath, kind: 'file', size: childInfo.size });
    } catch { /* Entry vanished during traversal. */ }
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'dir' ? -1 : 1));
  return { path: rel, entries: entries.slice(0, 200), truncated: entries.length > 200 };
}

export async function readProjectFile(projectPath, relPath) {
  const { target, rel } = resolveProjectSubpath(projectPath, relPath);
  if (!rel) throw new Problem(400, 'ファイルを指定してください。');
  const info = lstatSync(target);
  if (!info.isFile()) throw new Problem(400, 'ファイルではありません。');
  const maxBytes = 256 * 1024;
  const file = await open(target, 'r');
  try {
    const buffer = Buffer.alloc(Math.min(info.size, maxBytes));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const data = buffer.subarray(0, bytesRead);
    if (data.includes(0)) return { path: rel, binary: true, size: info.size, content: '', truncated: false };
    const content = new TextDecoder('utf-8', { fatal: false }).decode(data);
    return { path: rel, binary: false, size: info.size, content, truncated: info.size > maxBytes };
  } finally {
    await file.close();
  }
}
