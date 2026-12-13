import { rmdirSync } from 'node:fs';
import { idPattern, Problem } from '../store.mjs';
import { cleanText, send } from '../http.mjs';
import {
  canonical,
  createProjectDirectory,
  ensureDirectory,
  listProjectFiles,
  listProjectFolders,
  projectFolderName,
  readProjectFile,
  registerProject,
  remoteProjectDirectory,
  removeProject,
  safeDirectory,
  treeRoot,
} from '../projects.mjs';

const PROJECT_FILE_RE = /^\/api\/project\/([a-f0-9-]{36})\/(files|file)$/i;

export async function handleProjectGet(ctx) {
  const { res, path, url, store, key, creationRoot } = ctx;
  let { device } = ctx;

  if (path === '/api/project/folders') {
    const configuredRoot = creationRoot(device);
    if (!configuredRoot) throw new Problem(403, 'この端末にはプロジェクトフォルダを閲覧する権限がありません。');
    const result = await listProjectFolders(store, configuredRoot, url.searchParams.get('folder') ?? '');
    device = store.authenticate(key);
    if (!device) throw new Problem(401, '端末の登録が失効しています。');
    if (!creationRoot(device)) throw new Problem(403, 'この端末にはプロジェクトフォルダを閲覧する権限がありません。');
    send(res, 200, result);
    return true;
  }

  const projMatch = path.match(PROJECT_FILE_RE);
  if (projMatch) {
    const proj = store.get('SELECT id,path FROM projects WHERE id=? AND removed=0', projMatch[1]);
    if (!proj || !store.visible(device, proj.id)) throw new Problem(404, 'プロジェクトが見つかりません。');
    const rel = url.searchParams.get('path') ?? '';
    if (projMatch[2] === 'files') send(res, 200, listProjectFiles(proj.path, rel));
    else send(res, 200, await readProjectFile(proj.path, rel));
    return true;
  }

  return false;
}

export async function handleProjectPost(ctx, data) {
  const { res, path, local, store, key, creationRoot } = ctx;
  let { device } = ctx;

  if (path === '/api/project/create' || path === '/api/project/register-folder') {
    const configuredRoot = creationRoot(device);
    if (!configuredRoot) throw new Problem(403, 'この端末にはプロジェクトを登録する権限がありません。');
    const create = path.endsWith('/create');
    const relative = data.folder === undefined ? '' : data.folder;
    const name = create ? projectFolderName(data.name) : '';
    const { folder } = remoteProjectDirectory(configuredRoot, relative);
    if (!create && !relative) throw new Problem(400, '登録するサブフォルダを指定してください。');
    const worktree = await treeRoot(folder);
    if (create && worktree) throw new Problem(409, '新規プロジェクトは Git 作業ツリーの外に作成してください。');
    if (worktree && canonical(worktree) !== canonical(folder)) {
      throw new Problem(409, 'Git 作業ツリーはルートフォルダを登録してください。');
    }
    device = store.authenticate(key);
    if (!device) throw new Problem(401, '端末の登録が失効しています。');
    if (!creationRoot(device)) throw new Problem(403, 'この端末にはプロジェクトを登録する権限がありません。');
    const current = remoteProjectDirectory(configuredRoot, relative);
    if (canonical(current.folder) !== canonical(folder)) throw new Problem(409, 'フォルダの場所が変わりました。');
    const payload = create ? (relative ? { folder: relative, name } : { name }) : { folder: relative };
    let created;
    let result;
    try {
      result = store.request(device, data.request, create ? 'project.create' : 'project.register-folder', payload, () => {
        if (create) created = createProjectDirectory(folder, name);
        const projectFolder = created ? safeDirectory(created) : folder;
        return { target: registerProject(store, projectFolder, worktree ?? projectFolder, name), delivery: 'accepted' };
      });
    } catch (error) {
      if (created) {
        try { rmdirSync(safeDirectory(created)); } catch { /* Preserve a directory that is no longer empty. */ }
      }
      throw error;
    }
    send(res, 201, result);
    return true;
  }

  if (path === '/api/project/register' || path === '/api/project/remove') {
    if (!local || !device.scopes.manage) throw new Problem(403, 'プロジェクト管理は PC のローカル画面から操作してください。');
    if (path.endsWith('/remove')) {
      if (data.confirm !== true || !idPattern.test(data.project ?? '')) throw new Problem(400, '登録解除の確認が必要です。');
      send(res, 200, store.request(device, data.request, 'project.remove', { project: data.project }, () => {
        removeProject(store, data.project);
        return { target: data.project, delivery: 'accepted' };
      }));
      return true;
    }
    const rawPath = cleanText(data.path, 1024);
    const folder = data.create === true ? ensureDirectory(rawPath) : safeDirectory(rawPath);
    const root = (await treeRoot(folder)) ?? folder;
    device = store.authenticate(key);
    if (!device) throw new Problem(401, '端末の登録が失効しています。');
    const name = data.name ? cleanText(data.name, 120) : '';
    send(res, 201, store.request(device, data.request, 'project.register', { folder, name }, () => ({
      target: registerProject(store, folder, root, name), delivery: 'accepted',
    })));
    return true;
  }

  return false;
}
