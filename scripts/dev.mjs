import { spawn } from 'node:child_process';

const children = [];

function run(command, args, extraEnv = {}) {
  const child = spawn(command, args, {
    stdio: 'inherit',
    shell: true,
    env: { ...process.env, ...extraEnv }
  });
  children.push(child);
  return child;
}

function shutdown() {
  for (const child of children) {
    child.kill();
  }
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

run('npx', ['vite', 'build', '--config', 'vite.mobile.config.ts', '--watch']);
run('npx', ['vite', '--config', 'vite.desktop.config.ts']);
run('npx', ['tsc', '-p', 'tsconfig.electron.json', '--watch', '--preserveWatchOutput']);

setTimeout(() => {
  run('npx', ['electron', '.'], {
    LANVAULT_DESKTOP_DEV_URL: 'http://127.0.0.1:5173'
  });
}, 4000);
