import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

function collectJsFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...collectJsFiles(full));
    else if (/\.m?js$/.test(entry.name)) files.push(full);
  }
  return files;
}

for (const directory of ['src', 'public', 'scripts', 'test']) {
  for (const file of collectJsFiles(directory)) {
    const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
    if (result.status !== 0) process.exit(result.status || 1);
  }
}
console.log('JavaScript の構文検証が完了しました。');
