import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

for (const directory of ['src', 'public', 'scripts', 'test']) {
  for (const file of readdirSync(directory).filter(name => /\.m?js$/.test(name))) {
    const result = spawnSync(process.execPath, ['--check', `${directory}/${file}`], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status || 1);
  }
}
console.log('JavaScript の構文検証が完了しました。');
