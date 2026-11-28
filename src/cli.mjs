import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.mjs';
import { registerProject, removeProject, safeDirectory, treeRoot } from './projects.mjs';
import { idPattern, Store } from './store.mjs';
import { checkLease, verifyPi } from './pi.mjs';
import { createApp } from './server.mjs';

const argv = process.argv.slice(2);
const at = argv.indexOf('--config');
const configuration = at !== -1 ? argv.splice(at, 2)[1] : process.env.REMOTELLM_CONFIG ?? 'config.local.json';
const [command, ...args] = argv;

function usage() {
  console.log(`node src/cli.mjs --config config.local.json <command>
  serve | doctor
  project-add <フォルダ> [名前] | projects | project-remove <ID> --confirmed
  device-issue <名前> <admin|control|read|wake> [プロジェクトID ... | '*']
  devices | device-revoke <ID> --confirmed
  recover <セッションID> --confirmed
  audit`);
}

function activePid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) { return error.code !== 'ESRCH'; }
}

function acquire(data) {
  const path = join(data, 'manager.pid');
  let fd;
  for (let attempt = 0; attempt < 2 && fd === undefined; attempt++) {
    try { fd = openSync(path, 'wx', 0o600); } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = Number(readFileSync(path, 'utf8').trim());
      if (!Number.isSafeInteger(owner) || owner < 2 || activePid(owner)) throw new Error('同じデータディレクトリで実行管理が起動済みです。');
      unlinkSync(path);
    }
  }
  if (fd === undefined) throw new Error('実行管理のロックを取得できません。');
  try { writeFileSync(fd, String(process.pid)); } finally { closeSync(fd); }
  return () => unlinkSync(path);
}

async function main() {
  if (!command || command === 'help') { usage(); return; }
  const config = loadConfig(configuration);
  const store = new Store(config.data);
  if (command === 'serve') {
    const release = acquire(config.data);
    process.once('exit', release);
    if (config.role === 'dev') await verifyPi(config.pi);
    const { server, runtime } = createApp(config, store);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, '127.0.0.1', resolve);
    });
    console.log(`RemoteLLM ${config.role}: ${config.localOrigin}`);
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      runtime?.shutdown();
      server.close();
      const began = Date.now();
      const watch = setInterval(() => {
        if (!runtime?.runs.size || Date.now() - began > 25_000) {
          clearInterval(watch);
          process.exit(0);
        }
      }, 200);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }
  if (command === 'doctor') {
    if (config.role === 'dev') await verifyPi(config.pi);
    else if (!existsSync(config.gpu.keyFile)) throw new Error('推論 API の資格情報ファイルが見つかりません。');
    console.log(config.role === 'dev' ? `Pi ${config.pi.version} (${config.pi.mode}) OK` : 'GPU 中継の設定を読み取りました。');
    return;
  }
  if (command === 'project-add' && config.role === 'dev') {
    const path = safeDirectory(args[0]);
    const root = await treeRoot(path) ?? path;
    const id = store.transaction(() => {
      const id = registerProject(store, path, root, args[1] ?? '');
      store.audit('local', 'project.add', id, null, 'accepted');
      return id;
    });
    console.log(id);
    return;
  }
  if (command === 'projects' && config.role === 'dev') {
    console.table(store.all('SELECT * FROM projects ORDER BY name'));
    return;
  }
  if (command === 'project-remove' && config.role === 'dev' && args[1] === '--confirmed') {
    store.transaction(() => {
      removeProject(store, args[0]);
      store.audit('local', 'project.remove', args[0], null, 'accepted');
    });
    return;
  }
  if (command === 'device-issue') {
    const [name, role, ...projects] = args;
    if (!name?.trim() || name.length > 80) throw new Error('端末名を指定してください。');
    const scope = config.role === 'wake' && role === 'wake' ? { wake: true }
      : config.role === 'dev' && role === 'admin' ? { manage: true, control: true, projects: '*' } : null;
    if (!scope && (config.role !== 'dev' || !['control', 'read'].includes(role) || !projects.length ||
        (projects.join(' ') !== '*' && projects.some(project => !store.get('SELECT id FROM projects WHERE id=? AND removed=0', project))))) {
      throw new Error('このプロファイルで利用できる端末権限と登録プロジェクトを指定してください。');
    }
    const result = store.issue(name, scope ?? { projects: projects.join(' ') === '*' ? '*' : projects, control: role === 'control' });
    console.log(`端末 ID ${result.id}\n登録コード（10分間、1回のみ） ${result.code}`);
    return;
  }
  if (command === 'devices') {
    console.table(store.all('SELECT id,name,scopes,revoked FROM devices ORDER BY name'));
    return;
  }
  if (command === 'device-revoke' && args[1] === '--confirmed') {
    store.transaction(() => {
      const result = store.run('UPDATE devices SET revoked=1,code=NULL,credential=NULL,push=NULL WHERE id=? AND revoked=0', args[0]);
      if (!result.changes) throw new Error('有効な端末が見つかりません。');
      store.audit('local', 'device.revoke', args[0], null, 'accepted');
    });
    return;
  }
  if (command === 'recover' && config.role === 'dev' && idPattern.test(args[0]) && args[1] === '--confirmed') {
    try { await checkLease(config.pi, config.data, args[0]); } catch {
      throw new Error('WSL の実行リースが残っているか、確認できません。');
    }
    store.transaction(() => {
      const updated = store.run("UPDATE sessions SET unresolved=0 WHERE id=? AND state='interrupted' AND unresolved=1", args[0]);
      if (!updated.changes) throw new Error('確認が必要な中断セッションが見つかりません。');
      store.event(args[0], 'notice', { text: 'ローカル管理者が残存処理を確認し、作業ディレクトリのロックを解除しました。' });
      store.audit('local', 'session.recover', args[0], null, 'accepted');
    });
    return;
  }
  if (command === 'audit') {
    console.table(store.all('SELECT * FROM audit ORDER BY seq DESC LIMIT 100'));
    return;
  }
  usage();
  throw new Error('コマンドまたは確認オプションを確認してください。');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
