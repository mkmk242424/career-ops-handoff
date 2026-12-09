// `npm run workday:credential -- set <host> [--email you@x.com] | remove <host>`
// Manage the encrypted Workday accounts (data/credentials/workday.json). Needed only when an account already existed
// before the agent got to it: reset the password on the tenant's sign-in page, then `set` it here. Passwords are asked
// for with the terminal echo off and are never printed.
import { createInterface } from 'node:readline';
import { isWorkdayHost } from '@career-ops/apply';
import { loadProfile } from '@career-ops/core';
import { repoRoot } from '@career-ops/sources';
import { loadCredentialStore } from './credentials.ts';

function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const anyRl = rl as unknown as { _writeToOutput: (s: string) => void };
    let muted = false;
    anyRl._writeToOutput = (s: string) => {
      if (!muted) process.stdout.write(s);
    };
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write('\n');
      resolve(answer);
    });
    muted = true;
  });
}

async function main(): Promise<number> {
  const [cmd, hostArg, ...rest] = process.argv.slice(2);
  const root = repoRoot();
  const store = loadCredentialStore(root);
  if (!store) {
    console.error('CREDENTIALS_KEY is not set (run `npm start` once; it generates one into .env).');
    return 1;
  }
  if (!hostArg || !isWorkdayHost(hostArg)) {
    console.error('usage: npm run workday:credential -- set <tenant host, e.g. rbc.wd3.myworkdayjobs.com> [--email you@x.com] | remove <host>');
    return 1;
  }
  if (cmd === 'remove') {
    store.remove(hostArg);
    console.log(`removed the stored account for ${hostArg}`);
    return 0;
  }
  if (cmd === 'set') {
    const flag = rest.indexOf('--email');
    const profileEmail = (loadProfile(root) as { candidate?: { email?: string } }).candidate?.email;
    const email = (flag >= 0 ? rest[flag + 1] : profileEmail)?.trim();
    if (!email) {
      console.error('no e-mail: pass --email or set candidate.email in config/profile.yml');
      return 1;
    }
    const password = await askHidden(`Workday password for ${email} on ${hostArg}: `);
    if (password.length < 8) {
      console.error('password too short; nothing saved');
      return 1;
    }
    store.put({ host: hostArg, email, password, createdAt: new Date().toISOString(), verified: true });
    console.log(`saved (encrypted) the account for ${hostArg}. The agent will use it on the next attempt.`);
    return 0;
  }
  console.error('usage: npm run workday:credential -- set <host> | remove <host>');
  return 1;
}

process.exit(await main());
