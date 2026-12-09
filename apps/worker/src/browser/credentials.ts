// Local credential store for the Workday accounts the agent creates (one per tenant host).
//   data/credentials/workday.json  (gitignored)
// Passwords are encrypted at rest with AES-256-GCM. The key is derived (HKDF-SHA256) from CREDENTIALS_KEY in .env, which
// scripts/start.mjs generates once. The tenant host + e-mail are bound in as AAD, so entries cannot be swapped.
// Nothing here logs, throws or returns a password except get(), which hands it to the adapter that types it into the page.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CredentialStore, WorkdayCredential } from '@career-ops/apply';

export const MIN_KEY_LENGTH = 32;
const SALT = Buffer.from('career-ops/credentials/v1');
const INFO = Buffer.from('workday-passwords');

export class CredentialKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CredentialKeyError';
  }
}

interface StoredEntry {
  email: string;
  createdAt: string;
  verified: boolean;
  iv: string;
  tag: string;
  ct: string;
}
interface StoreFile {
  version: 1;
  entries: Record<string, StoredEntry>;
}

export function credentialsPath(rootDir: string): string {
  return join(rootDir, 'data', 'credentials', 'workday.json');
}

function deriveKey(secret: string): Buffer {
  if (secret.length < MIN_KEY_LENGTH) throw new CredentialKeyError(`CREDENTIALS_KEY must be at least ${MIN_KEY_LENGTH} characters (npm start generates one)`);
  return Buffer.from(hkdfSync('sha256', secret, SALT, INFO, 32));
}

const aad = (host: string, email: string): Buffer => Buffer.from(`workday:${host}:${email}`);

export function createCredentialStore(opts: { file: string; key: string }): CredentialStore {
  const key = deriveKey(opts.key);

  const load = (): StoreFile => {
    if (!existsSync(opts.file)) return { version: 1, entries: {} };
    const parsed = JSON.parse(readFileSync(opts.file, 'utf-8')) as StoreFile;
    if (parsed.version !== 1 || typeof parsed.entries !== 'object' || parsed.entries === null) throw new CredentialKeyError('credential file has an unknown format');
    return parsed;
  };
  const save = (f: StoreFile): void => {
    mkdirSync(dirname(opts.file), { recursive: true });
    const tmp = `${opts.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(f, null, 2), { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmp, opts.file);
  };

  return {
    get(host: string): WorkdayCredential | null {
      const e = load().entries[host];
      if (!e) return null;
      try {
        const d = createDecipheriv('aes-256-gcm', key, Buffer.from(e.iv, 'base64'));
        d.setAAD(aad(host, e.email));
        d.setAuthTag(Buffer.from(e.tag, 'base64'));
        const password = Buffer.concat([d.update(Buffer.from(e.ct, 'base64')), d.final()]).toString('utf-8');
        return { host, email: e.email, password, createdAt: e.createdAt, verified: e.verified };
      } catch {
        // Wrong key, or the file was tampered with. Never fall back to anything: the caller must not create a second account.
        throw new CredentialKeyError(`cannot decrypt the stored Workday password for ${host} (is CREDENTIALS_KEY the one that wrote it?)`);
      }
    },

    put(c: WorkdayCredential): void {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aad(c.host, c.email));
      const ct = Buffer.concat([cipher.update(c.password, 'utf-8'), cipher.final()]);
      const f = load();
      f.entries[c.host] = { email: c.email, createdAt: c.createdAt, verified: c.verified, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ct: ct.toString('base64') };
      save(f);
    },

    remove(host: string): void {
      const f = load();
      if (f.entries[host]) {
        delete f.entries[host];
        save(f);
      }
    },
  };
}

/** The store for this repo, or null when no key is configured (the Workday adapter then cannot keep accounts). */
export function loadCredentialStore(rootDir: string, env: NodeJS.ProcessEnv = process.env): CredentialStore | null {
  const key = env.CREDENTIALS_KEY;
  if (!key || key.length < MIN_KEY_LENGTH) return null;
  return createCredentialStore({ file: credentialsPath(rootDir), key });
}
