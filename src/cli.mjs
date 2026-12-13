import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from './config.mjs';
import { registerProject, removeProject, safeDirectory, treeRoot } from './projects.mjs';
import { idPattern, Store, token } from './store.mjs';
import { checkLease, keepWslAlive, verifyPi } from './pi.mjs';
import { createApp } from './server.mjs';

const argv = process.argv.slice(2);
const at = argv.indexOf('--config');
const configuration = at !== -1 ? argv.splice(at, 2)[1] : process.env.REMOTELLM_CONFIG ?? 'config.local.json';
const [command, ...args] = argv;

function usage() {
  console.log(`node src/cli.mjs --config config.local.json <command>
  serve | stop | status | doctor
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

function acquire(data, controlFile) {
  const lock = new DatabaseSync(join(data, 'manager-lock.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if (error.errcode === 5) throw new Error('同じデータディレクトリで実行管理が起動済みです。');
    throw error;
  }
  const pidFile = join(data, 'manager.pid');
  writeFileSync(pidFile, String(process.pid), { mode: 0o600 });
  return () => {
    for (const file of [controlFile, pidFile]) if (existsSync(file)) unlinkSync(file);
    lock.close();
  };
}

async function main() {
  if (!command || command === 'help') { usage(); return; }
  const config = loadConfig(configuration);
  const store = new Store(config.data);
  const controlFile = join(config.data, 'manager-control');
  if (command === 'serve') {
    const release = acquire(config.data, controlFile);
    process.once('exit', release);
    if (config.role === 'dev') await verifyPi(config.pi);
    const stopWsl = config.role === 'dev' ? keepWslAlive(config.pi) : () => {};
    const stopSecret = token();
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      stopWsl();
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
    const { server, runtime } = createApp(config, store, { stopSecret, stop: shutdown });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.lanAccess ? '0.0.0.0' : '127.0.0.1', resolve);
    });
    writeFileSync(controlFile, stopSecret, { mode: 0o600 });
    console.log(`RemoteLLM ${config.role}: ${config.localOrigin}`);
    if (config.lanAccess) {
      for (const addrs of Object.values(networkInterfaces())) {
        for (const addr of addrs ?? []) {
          if (addr.family === 'IPv4' && !addr.internal) {
            const [a, b] = addr.address.split('.').map(Number);
            if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
              console.log(`  LAN: http://${addr.address}:${config.port}`);
            }
          }
        }
      }
      const label = hostname().split('.')[0];
      if (/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label) && label.length <= 63) {
        console.log(`  LAN: http://${label}.local:${config.port}`);
      }
    }
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }
  if (command === 'status') {
    const pidFile = join(config.data, 'manager.pid');
    const pid = existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) : 0;
    console.log(Number.isSafeInteger(pid) && pid >= 2 && activePid(pid) ? `実行管理のプロセスが稼働中（PID ${pid}）` : '実行管理は停止しています。');
    return;
  }
  if (command === 'stop') {
    if (!existsSync(controlFile)) throw new Error('実行管理の停止鍵が見つかりません。');
    const response = await fetch(config.localOrigin + '/internal/stop', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { Origin: config.localOrigin, Authorization: 'Bearer ' + readFileSync(controlFile, 'utf8').trim() },
    });
    await response.body?.cancel().catch(() => {});
    if (response.status !== 202) throw new Error('停止要求を受理できませんでした。');
    console.log('実行管理の停止要求を受け付けました。status で終了を確認できます。');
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
      const updated = store.run("UPDATE sessions SET unresolved=0 WHERE id=? AND state IN ('complete','failed','stopped','interrupted') AND unresolved=1", args[0]);
      if (!updated.changes) throw new Error('残存処理の確認が必要なセッションが見つかりません。');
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
