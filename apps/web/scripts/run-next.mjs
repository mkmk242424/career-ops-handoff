// Windows: the shell may hand us a cwd with different letter casing than the real path
// (C:\...\downloads vs C:\...\Downloads). Node then loads React twice and Next fails with
// "Cannot read properties of null (reading 'useContext')". Canonicalize cwd before spawning Next.
import { realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const here = realpathSync.native(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
const cwd = realpathSync.native(join(here, '..'));
const require = createRequire(join(cwd, 'package.json'));
const nextBin = require.resolve('next/dist/bin/next');
const child = spawn(process.execPath, [nextBin, ...process.argv.slice(2)], { cwd, stdio: 'inherit', env: process.env });
child.on('exit', (code, sig) => process.exit(code ?? (sig ? 1 : 0)));
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => child.kill(s));
