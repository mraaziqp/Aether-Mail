import fs from 'node:fs/promises';
import path from 'node:path';
import { Client as SshClient, type SFTPWrapper } from 'ssh2';
import { desc, eq } from 'drizzle-orm';
import { db } from '../db/index.ts';
import {
  accounts,
  domains,
  emails,
  mailboxes,
  nas_storage_config,
  sync_state,
  type NasStorageConfig,
} from '../db/schema.ts';
import { decryptSecret, encryptSecret } from './secrets.ts';

export type NasProtocol = 'sftp' | 'webdav' | 'local_mount';

const CONFIG_ID = 'default';
const ARCHIVE_FORMAT = 'aethermail-nas-archive:v1';

export interface NasArchiveManifest {
  format: string;
  syncedAt: string;
  sourceRuntime: 'vercel' | 'local';
  counts: {
    accounts: number;
    emails: number;
    syncState: number;
    domains: number;
    mailboxes: number;
  };
  totalBytes: number;
}

export interface PublicNasStatus {
  configured: boolean;
  protocol: NasProtocol;
  host: string;
  port: number;
  username: string;
  hasPassword: boolean;
  basePath: string;
  autoSync: boolean;
  status: 'connected' | 'disconnected' | 'error';
  lastConnectedAt: string | null;
  lastSyncedAt: string | null;
  lastSyncCount: number;
  lastSyncBytes: number;
  lastError: string | null;
  runtime: 'vercel' | 'local';
}

export interface NasLoginInput {
  protocol: NasProtocol;
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  basePath?: string;
  autoSync?: boolean;
}

interface ResolvedNasTarget {
  protocol: NasProtocol;
  host: string;
  port: number;
  username: string;
  password: string;
  basePath: string;
}

interface NasDriver {
  ensureDir(): Promise<void>;
  writeFile(filename: string, content: Buffer | string): Promise<void>;
  readFile(filename: string): Promise<Buffer | null>;
  deleteFile(filename: string): Promise<void>;
  close(): Promise<void>;
}

function isPrivateHost(rawHost: string): boolean {
  const cleaned = rawHost
    .replace(/^https?:\/\//i, '')
    .split('/')[0]
    .split(':')[0]
    .trim()
    .toLowerCase();
  if (!cleaned) return false;
  if (cleaned === 'localhost' || cleaned.endsWith('.local')) return true;
  if (/^127\./.test(cleaned) || /^10\./.test(cleaned) || /^192\.168\./.test(cleaned)) return true;
  const m172 = cleaned.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

function sanitizeBasePath(raw: string | undefined, protocol: NasProtocol): string {
  const fallback =
    protocol === 'local_mount'
      ? '/mnt/qnap-nas/aethermail-data'
      : protocol === 'webdav'
        ? '/Public/aethermail-data'
        : '/share/Public/aethermail-data';
  const trimmed = (raw || '').trim() || fallback;
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/\/$/, '') || '/';
  if (normalized.split('/').some((seg) => seg === '..')) {
    throw new Error('Data directory path cannot contain ".." traversal segments.');
  }
  return normalized.startsWith('/') ? normalized : `/${normalized}`;
}

function defaultPort(protocol: NasProtocol, host: string): number {
  if (protocol === 'sftp') return 22;
  if (protocol === 'webdav') return host.trim().toLowerCase().startsWith('https://') ? 443 : 8080;
  return 0;
}

function assertReachableFromRuntime(target: ResolvedNasTarget) {
  if (!process.env.VERCEL) return;
  if (target.protocol === 'local_mount') {
    throw new Error(
      'Local mount paths are only accessible from your local server (http://localhost:3007). From mail.arpcloudsolutions.co.za, use WebDAV over a public HTTPS tunnel URL (e.g. Cloudflare Tunnel) or sign in via http://localhost:3007 on your LAN.'
    );
  }
  if (isPrivateHost(target.host)) {
    throw new Error(
      `Vercel's cloud runtime cannot reach private LAN address "${target.host}" directly. From mail.arpcloudsolutions.co.za, enter your NAS's public HTTPS WebDAV tunnel URL (or open http://localhost:3007 on your LAN for direct SFTP).`
    );
  }
}

// ---------------------------------------------------------------------------
// Storage drivers (data-only file I/O on NAS; app never runs on NAS)
// ---------------------------------------------------------------------------

async function openSftpDriver(target: ResolvedNasTarget): Promise<NasDriver> {
  const conn = new SshClient();
  const sftp = await new Promise<SFTPWrapper>((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      try { conn.end(); } catch { /* ignore */ }
      reject(err);
    };

    conn
      .on('ready', () => {
        conn.sftp((err, sftpClient) => {
          if (err) return fail(err);
          if (settled) return;
          settled = true;
          resolve(sftpClient);
        });
      })
      .on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        finish(prompts.map(() => target.password));
      })
      .on('error', (err) => fail(err))
      .connect({
        host: target.host.replace(/^https?:\/\//i, '').split('/')[0].split(':')[0],
        port: target.port || 22,
        username: target.username,
        password: target.password,
        tryKeyboard: true,
        readyTimeout: 12_000,
      });
  });

  const remotePath = (filename: string) =>
    `${target.basePath.replace(/\/$/, '')}/${filename.replace(/^\/+/, '')}`;

  const mkdirOne = (dir: string) =>
    new Promise<void>((resolve, reject) => {
      sftp.mkdir(dir, (err) => {
        if (!err) return resolve();
        // SFTP code 4 (FAILURE) or EEXIST commonly returned when directory already exists
        sftp.stat(dir, (statErr, stats) => {
          if (!statErr && stats.isDirectory()) return resolve();
          reject(err);
        });
      });
    });

  const writeRaw = (dest: string, buf: Buffer) =>
    new Promise<void>((resolve, reject) => {
      const stream = sftp.createWriteStream(dest, { flags: 'w' });
      stream.on('error', reject);
      stream.on('close', () => resolve());
      stream.end(buf);
    });

  const unlinkQuiet = (dest: string) =>
    new Promise<void>((resolve) => {
      sftp.unlink(dest, () => resolve());
    });

  const renameSafe = (from: string, to: string) =>
    new Promise<void>((resolve, reject) => {
      sftp.rename(from, to, (err) => {
        if (!err) return resolve();
        // SFTP v3 fails rename when target exists; unlink then retry once
        sftp.unlink(to, () => {
          sftp.rename(from, to, (err2) => (err2 ? reject(err2) : resolve()));
        });
      });
    });

  return {
    async ensureDir() {
      const parts = target.basePath.split('/').filter(Boolean);
      let current = '';
      for (const part of parts) {
        current += `/${part}`;
        await mkdirOne(current);
      }
    },
    async writeFile(filename, content) {
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      const finalPath = remotePath(filename);
      const tmpPath = `${finalPath}.tmp-${Date.now()}`;
      await writeRaw(tmpPath, buf);
      try {
        await renameSafe(tmpPath, finalPath);
      } catch {
        // Fallback if NAS restricts rename in the share
        await writeRaw(finalPath, buf);
        await unlinkQuiet(tmpPath);
      }
    },
    async readFile(filename) {
      const targetPath = remotePath(filename);
      return new Promise<Buffer | null>((resolve, reject) => {
        const chunks: Buffer[] = [];
        const stream = sftp.createReadStream(targetPath);
        stream.on('data', (chunk: Buffer) => chunks.push(chunk));
        stream.on('end', () => resolve(Buffer.concat(chunks)));
        stream.on('error', (err: Error & { code?: number }) => {
          if (err.code === 2 || /no such file/i.test(err.message)) return resolve(null);
          reject(err);
        });
      });
    },
    async deleteFile(filename) {
      await unlinkQuiet(remotePath(filename));
    },
    async close() {
      try { sftp.end(); } catch { /* ignore */ }
      try { conn.end(); } catch { /* ignore */ }
    },
  };
}

function buildWebDavOrigin(host: string, port: number): string {
  const trimmed = host.trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = new URL(trimmed);
    if (!parsed.port && port && port !== 80 && port !== 443) parsed.port = String(port);
    return parsed.origin;
  }
  const scheme = port === 443 || port === 8081 ? 'https' : 'http';
  const defaultP = scheme === 'https' ? 443 : 80;
  return port && port !== defaultP ? `${scheme}://${trimmed}:${port}` : `${scheme}://${trimmed}`;
}

async function openWebDavDriver(target: ResolvedNasTarget): Promise<NasDriver> {
  const origin = buildWebDavOrigin(target.host, target.port);
  const authHeader =
    target.username || target.password
      ? `Basic ${Buffer.from(`${target.username}:${target.password}`, 'utf8').toString('base64')}`
      : '';
  const baseHeaders: Record<string, string> = authHeader ? { Authorization: authHeader } : {};

  const urlFor = (relPath: string) => {
    const encoded = relPath
      .split('/')
      .filter(Boolean)
      .map((s) => encodeURIComponent(s))
      .join('/');
    return `${origin}/${encoded}`;
  };

  return {
    async ensureDir() {
      const parts = target.basePath.split('/').filter(Boolean);
      let current = '';
      for (const part of parts) {
        current += `/${part}`;
        const res = await fetch(urlFor(current), {
          method: 'MKCOL',
          headers: baseHeaders,
          signal: AbortSignal.timeout(12_000),
        });
        if (res.status === 401 || res.status === 403) {
          throw new Error(`NAS WebDAV authentication failed (HTTP ${res.status}). Check username/password and WebDAV permissions.`);
        }
        // 201 Created, 405 Method Not Allowed (already exists), 200/204 OK
        if (![200, 201, 204, 301, 302, 405].includes(res.status)) {
          throw new Error(`NAS WebDAV MKCOL ${current} failed (HTTP ${res.status}).`);
        }
      }
    },
    async writeFile(filename, content) {
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      const res = await fetch(urlFor(`${target.basePath}/${filename}`), {
        method: 'PUT',
        headers: { ...baseHeaders, 'Content-Type': 'application/octet-stream' },
        body: buf,
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 401 || res.status === 403) {
        throw new Error(`NAS WebDAV denied write access (HTTP ${res.status}).`);
      }
      if (!res.ok) {
        throw new Error(`NAS WebDAV PUT ${filename} failed (HTTP ${res.status}).`);
      }
    },
    async readFile(filename) {
      const res = await fetch(urlFor(`${target.basePath}/${filename}`), {
        method: 'GET',
        headers: baseHeaders,
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 404) return null;
      if (res.status === 401 || res.status === 403) {
        throw new Error(`NAS WebDAV denied read access (HTTP ${res.status}).`);
      }
      if (!res.ok) throw new Error(`NAS WebDAV GET ${filename} failed (HTTP ${res.status}).`);
      return Buffer.from(await res.arrayBuffer());
    },
    async deleteFile(filename) {
      await fetch(urlFor(`${target.basePath}/${filename}`), {
        method: 'DELETE',
        headers: baseHeaders,
        signal: AbortSignal.timeout(10_000),
      }).catch(() => undefined);
    },
    async close() {
      // stateless HTTP
    },
  };
}

async function openLocalMountDriver(target: ResolvedNasTarget): Promise<NasDriver> {
  const dir = target.basePath;
  return {
    async ensureDir() {
      await fs.mkdir(dir, { recursive: true });
    },
    async writeFile(filename, content) {
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      const dest = path.join(dir, filename);
      const tmp = `${dest}.tmp-${Date.now()}`;
      await fs.writeFile(tmp, buf);
      await fs.rename(tmp, dest);
    },
    async readFile(filename) {
      try {
        return await fs.readFile(path.join(dir, filename));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },
    async deleteFile(filename) {
      await fs.unlink(path.join(dir, filename)).catch(() => undefined);
    },
    async close() {
      // no handle
    },
  };
}

async function openDriver(target: ResolvedNasTarget): Promise<NasDriver> {
  assertReachableFromRuntime(target);
  if (target.protocol === 'sftp') return openSftpDriver(target);
  if (target.protocol === 'webdav') return openWebDavDriver(target);
  return openLocalMountDriver(target);
}

// ---------------------------------------------------------------------------
// Config helpers
// ---------------------------------------------------------------------------

async function loadRawConfig(): Promise<NasStorageConfig | null> {
  const [row] = await db
    .select()
    .from(nas_storage_config)
    .where(eq(nas_storage_config.id, CONFIG_ID))
    .limit(1);
  return row ?? null;
}

function toPublicStatus(row: NasStorageConfig | null): PublicNasStatus {
  const runtime: 'vercel' | 'local' = process.env.VERCEL ? 'vercel' : 'local';
  if (!row) {
    return {
      configured: false,
      protocol: 'sftp',
      host: '192.168.31.201',
      port: 22,
      username: '',
      hasPassword: false,
      basePath: '/share/Public/aethermail-data',
      autoSync: true,
      status: 'disconnected',
      lastConnectedAt: null,
      lastSyncedAt: null,
      lastSyncCount: 0,
      lastSyncBytes: 0,
      lastError: null,
      runtime,
    };
  }
  const protocol = (['sftp', 'webdav', 'local_mount'].includes(row.protocol)
    ? row.protocol
    : 'sftp') as NasProtocol;
  return {
    configured: Boolean(row.host || row.protocol === 'local_mount') && row.status !== 'disconnected',
    protocol,
    host: row.host,
    port: row.port,
    username: row.username,
    hasPassword: Boolean(row.password_enc),
    basePath: row.base_path,
    autoSync: row.auto_sync,
    status: (['connected', 'disconnected', 'error'].includes(row.status) ? row.status : 'disconnected') as
      | 'connected'
      | 'disconnected'
      | 'error',
    lastConnectedAt: row.last_connected_at ? row.last_connected_at.toISOString() : null,
    lastSyncedAt: row.last_synced_at ? row.last_synced_at.toISOString() : null,
    lastSyncCount: row.last_sync_count ?? 0,
    lastSyncBytes: Number(row.last_sync_bytes ?? 0),
    lastError: row.last_error ?? null,
    runtime,
  };
}

function resolveSavedTarget(row: NasStorageConfig): ResolvedNasTarget {
  const protocol = (['sftp', 'webdav', 'local_mount'].includes(row.protocol)
    ? row.protocol
    : 'sftp') as NasProtocol;
  let password = '';
  if (row.password_enc) {
    password = decryptSecret(row.password_enc);
  }
  return {
    protocol,
    host: row.host,
    port: row.port || defaultPort(protocol, row.host),
    username: row.username,
    password,
    basePath: sanitizeBasePath(row.base_path, protocol),
  };
}

async function probeTarget(target: ResolvedNasTarget): Promise<{ latencyMs: number; manifest: NasArchiveManifest | null }> {
  const started = Date.now();
  const driver = await openDriver(target);
  try {
    await driver.ensureDir();
    const probeName = `.aethermail-probe-${Date.now()}`;
    await driver.writeFile(probeName, `ok:${new Date().toISOString()}\n`);
    await driver.deleteFile(probeName);

    let manifest: NasArchiveManifest | null = null;
    const rawManifest = await driver.readFile('manifest.json');
    if (rawManifest) {
      try {
        manifest = JSON.parse(rawManifest.toString('utf8')) as NasArchiveManifest;
      } catch {
        manifest = null;
      }
    }
    return { latencyMs: Date.now() - started, manifest };
  } finally {
    await driver.close();
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export async function getPublicNasStatus(): Promise<PublicNasStatus> {
  return toPublicStatus(await loadRawConfig());
}

export async function loginAndSaveNasConfig(input: NasLoginInput) {
  const protocol: NasProtocol = ['sftp', 'webdav', 'local_mount'].includes(input.protocol)
    ? input.protocol
    : 'sftp';
  const existing = await loadRawConfig();

  const host = protocol === 'local_mount' ? 'local' : (input.host ?? existing?.host ?? '').trim();
  const port = Number(input.port) || defaultPort(protocol, host);
  const username = protocol === 'local_mount' ? '' : (input.username ?? existing?.username ?? '').trim();
  const basePath = sanitizeBasePath(input.basePath ?? existing?.base_path, protocol);
  const autoSync = typeof input.autoSync === 'boolean' ? input.autoSync : existing?.auto_sync ?? true;

  if (protocol !== 'local_mount' && !host) {
    throw new Error('NAS Host / IP is required (e.g. 192.168.31.201).');
  }
  if (protocol === 'sftp' && !username) {
    throw new Error('NAS Username is required for SFTP login.');
  }

  let plainPassword = typeof input.password === 'string' && input.password.length > 0 ? input.password : '';
  if (!plainPassword && existing?.password_enc && protocol !== 'local_mount') {
    plainPassword = decryptSecret(existing.password_enc);
  }
  if (protocol === 'sftp' && !plainPassword) {
    throw new Error('NAS Password is required for SFTP login.');
  }

  const target: ResolvedNasTarget = {
    protocol,
    host,
    port,
    username,
    password: plainPassword,
    basePath,
  };

  // Verify credentials + write access live before saving
  const { latencyMs, manifest } = await probeTarget(target);
  const passwordEnc = plainPassword ? encryptSecret(plainPassword) : null;
  const now = new Date();

  await db
    .insert(nas_storage_config)
    .values({
      id: CONFIG_ID,
      protocol,
      host,
      port,
      username,
      password_enc: passwordEnc,
      base_path: basePath,
      auto_sync: autoSync,
      status: 'connected',
      last_connected_at: now,
      last_error: null,
      updated_at: now,
    })
    .onConflictDoUpdate({
      target: nas_storage_config.id,
      set: {
        protocol,
        host,
        port,
        username,
        password_enc: passwordEnc,
        base_path: basePath,
        auto_sync: autoSync,
        status: 'connected',
        last_connected_at: now,
        last_error: null,
        updated_at: now,
      },
    });

  return {
    success: true,
    latencyMs,
    manifest,
    nas: await getPublicNasStatus(),
  };
}

export async function testSavedNasConnection() {
  const row = await loadRawConfig();
  if (!row || row.status === 'disconnected') {
    throw new Error('NAS is not connected yet. Sign in with your NAS credentials first.');
  }
  const target = resolveSavedTarget(row);
  try {
    const { latencyMs, manifest } = await probeTarget(target);
    await db
      .update(nas_storage_config)
      .set({ status: 'connected', last_connected_at: new Date(), last_error: null, updated_at: new Date() })
      .where(eq(nas_storage_config.id, CONFIG_ID));
    return {
      success: true,
      latencyMs,
      manifest,
      nas: await getPublicNasStatus(),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db
      .update(nas_storage_config)
      .set({ status: 'error', last_error: msg, updated_at: new Date() })
      .where(eq(nas_storage_config.id, CONFIG_ID));
    throw err;
  }
}

let syncInFlight: Promise<{ success: true; durationMs: number; manifest: NasArchiveManifest; nas: PublicNasStatus }> | null =
  null;

export async function syncDataToNas() {
  if (syncInFlight) return syncInFlight;
  const run = (async () => {
    const row = await loadRawConfig();
    if (!row || row.status === 'disconnected') {
      throw new Error('NAS is not connected. Sign into your NAS first.');
    }

    const started = Date.now();
    const target = resolveSavedTarget(row);
    const driver = await openDriver(target);

    try {
      await driver.ensureDir();

      const [accRows, emailRows, syncRows, domainRows, mailboxRows] = await Promise.all([
        db.select().from(accounts),
        db.select().from(emails).orderBy(desc(emails.received_at)),
        db.select().from(sync_state),
        db.select().from(domains),
        db.select().from(mailboxes),
      ]);

      const accountsBuf = Buffer.from(JSON.stringify(accRows, null, 2), 'utf8');
      const emailsBuf = Buffer.from(emailRows.map((e) => JSON.stringify(e)).join('\n') + (emailRows.length ? '\n' : ''), 'utf8');
      const syncStateBuf = Buffer.from(JSON.stringify(syncRows, null, 2), 'utf8');
      const domainsBuf = Buffer.from(JSON.stringify(domainRows, null, 2), 'utf8');
      const mailboxesBuf = Buffer.from(JSON.stringify(mailboxRows, null, 2), 'utf8');

      const totalBytes =
        accountsBuf.length + emailsBuf.length + syncStateBuf.length + domainsBuf.length + mailboxesBuf.length;

      const manifest: NasArchiveManifest = {
        format: ARCHIVE_FORMAT,
        syncedAt: new Date().toISOString(),
        sourceRuntime: process.env.VERCEL ? 'vercel' : 'local',
        counts: {
          accounts: accRows.length,
          emails: emailRows.length,
          syncState: syncRows.length,
          domains: domainRows.length,
          mailboxes: mailboxRows.length,
        },
        totalBytes,
      };

      await driver.writeFile('accounts.json', accountsBuf);
      await driver.writeFile('emails.jsonl', emailsBuf);
      await driver.writeFile('sync_state.json', syncStateBuf);
      await driver.writeFile('domains.json', domainsBuf);
      await driver.writeFile('mailboxes.json', mailboxesBuf);
      await driver.writeFile('manifest.json', JSON.stringify(manifest, null, 2));

      const now = new Date();
      await db
        .update(nas_storage_config)
        .set({
          status: 'connected',
          last_connected_at: now,
          last_synced_at: now,
          last_sync_count: emailRows.length,
          last_sync_bytes: totalBytes,
          last_error: null,
          updated_at: now,
        })
        .where(eq(nas_storage_config.id, CONFIG_ID));

      return {
        success: true as const,
        durationMs: Date.now() - started,
        manifest,
        nas: await getPublicNasStatus(),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await db
        .update(nas_storage_config)
        .set({ status: 'error', last_error: msg, updated_at: new Date() })
        .where(eq(nas_storage_config.id, CONFIG_ID));
      throw err;
    } finally {
      await driver.close();
    }
  })();

  syncInFlight = run;
  try {
    return await run;
  } finally {
    syncInFlight = null;
  }
}

function toDate(v: unknown): Date | null {
  if (!v) return null;
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function restoreDataFromNas() {
  const row = await loadRawConfig();
  if (!row || row.status === 'disconnected') {
    throw new Error('NAS is not connected. Sign into your NAS first.');
  }

  const started = Date.now();
  const target = resolveSavedTarget(row);
  const driver = await openDriver(target);

  try {
    const manifestBuf = await driver.readFile('manifest.json');
    if (!manifestBuf) {
      throw new Error(`No AetherMail data archive found in ${target.basePath} (manifest.json missing).`);
    }
    const manifest = JSON.parse(manifestBuf.toString('utf8')) as NasArchiveManifest;

    const [accountsBuf, emailsBuf, syncStateBuf, domainsBuf, mailboxesBuf] = await Promise.all([
      driver.readFile('accounts.json'),
      driver.readFile('emails.jsonl'),
      driver.readFile('sync_state.json'),
      driver.readFile('domains.json'),
      driver.readFile('mailboxes.json'),
    ]);

    const restored = { accounts: 0, emails: 0, syncState: 0, domains: 0, mailboxes: 0 };

    if (accountsBuf) {
      const list = JSON.parse(accountsBuf.toString('utf8')) as Array<Record<string, unknown>>;
      for (const a of list) {
        await db
          .insert(accounts)
          .values({
            id: String(a.id),
            provider: String(a.provider || 'imap'),
            email_address: String(a.email_address),
            oauth_tokens: (a.oauth_tokens ?? null) as unknown,
            sync_status: String(a.sync_status || 'synced'),
            created_at: toDate(a.created_at) ?? new Date(),
            display_name: a.display_name ? String(a.display_name) : null,
            last_synced_at: toDate(a.last_synced_at),
            last_sync_error: a.last_sync_error ? String(a.last_sync_error) : null,
          })
          .onConflictDoNothing();
        restored.accounts++;
      }
    }

    if (domainsBuf) {
      const list = JSON.parse(domainsBuf.toString('utf8')) as Array<Record<string, unknown>>;
      for (const d of list) {
        await db
          .insert(domains)
          .values({
            id: String(d.id),
            domain_name: String(d.domain_name),
            is_verified: Boolean(d.is_verified),
            dkim_private_key: String(d.dkim_private_key || ''),
            dkim_public_key: String(d.dkim_public_key || ''),
            dns_mx_record: String(d.dns_mx_record || ''),
            dns_spf_record: String(d.dns_spf_record || ''),
            created_at: toDate(d.created_at) ?? new Date(),
          })
          .onConflictDoNothing();
        restored.domains++;
      }
    }

    if (mailboxesBuf) {
      const list = JSON.parse(mailboxesBuf.toString('utf8')) as Array<Record<string, unknown>>;
      for (const m of list) {
        await db
          .insert(mailboxes)
          .values({
            id: String(m.id),
            domain_id: String(m.domain_id),
            email_address: String(m.email_address),
            password_hash: String(m.password_hash || ''),
            is_active: m.is_active !== false,
            created_at: toDate(m.created_at) ?? new Date(),
          })
          .onConflictDoNothing();
        restored.mailboxes++;
      }
    }

    if (emailsBuf) {
      const lines = emailsBuf.toString('utf8').split(/\r?\n/).filter((l) => l.trim());
      for (const line of lines) {
        const e = JSON.parse(line) as Record<string, unknown>;
        await db
          .insert(emails)
          .values({
            id: String(e.id),
            account_id: String(e.account_id),
            thread_id: String(e.thread_id || e.id),
            subject: String(e.subject || '(no subject)'),
            sender: String(e.sender || ''),
            body_snippet: String(e.body_snippet || ''),
            full_body: String(e.full_body || ''),
            category: String(e.category || 'work'),
            ai_summary: String(e.ai_summary || ''),
            requires_alert: Boolean(e.requires_alert),
            is_read: Boolean(e.is_read),
            received_at: toDate(e.received_at) ?? new Date(),
            message_id: e.message_id ? String(e.message_id) : null,
            recipients: e.recipients ? String(e.recipients) : null,
            direction: String(e.direction || 'inbound'),
            folder: e.folder ? String(e.folder) : null,
            has_attachments: Boolean(e.has_attachments),
            delivery_status: e.delivery_status ? String(e.delivery_status) : null,
            delivery_detail: e.delivery_detail ? String(e.delivery_detail) : null,
            delivery_updated_at: toDate(e.delivery_updated_at),
            provider_message_id: e.provider_message_id ? String(e.provider_message_id) : null,
            transport: e.transport ? String(e.transport) : null,
          })
          .onConflictDoNothing();
        restored.emails++;
      }
    }

    if (syncStateBuf) {
      const list = JSON.parse(syncStateBuf.toString('utf8')) as Array<Record<string, unknown>>;
      for (const s of list) {
        await db
          .insert(sync_state)
          .values({
            account_id: String(s.account_id),
            folder: String(s.folder),
            uid_validity: Number(s.uid_validity || 0),
            last_uid: Number(s.last_uid || 0),
            updated_at: toDate(s.updated_at) ?? new Date(),
          })
          .onConflictDoNothing();
        restored.syncState++;
      }
    }

    return {
      success: true,
      durationMs: Date.now() - started,
      manifest,
      restored,
      nas: await getPublicNasStatus(),
    };
  } finally {
    await driver.close();
  }
}

export async function disconnectNas() {
  const existing = await loadRawConfig();
  if (existing) {
    await db
      .update(nas_storage_config)
      .set({
        password_enc: null,
        status: 'disconnected',
        auto_sync: false,
        last_error: null,
        updated_at: new Date(),
      })
      .where(eq(nas_storage_config.id, CONFIG_ID));
  }
  return { success: true, nas: await getPublicNasStatus() };
}

/**
 * Best-effort background mirror called after new emails arrive. Never throws
 * and skips quietly if NAS is disconnected, auto_sync is off, or running in a
 * serverless runtime pointing at a private LAN IP.
 */
export async function syncToNasIfEnabled(): Promise<void> {
  try {
    const row = await loadRawConfig();
    if (!row || row.status !== 'connected' || !row.auto_sync) return;
    if (process.env.VERCEL && (row.protocol === 'local_mount' || isPrivateHost(row.host))) return;
    const res = await syncDataToNas();
    console.log(`[nas] auto-synced ${res.manifest.counts.emails} email(s) to ${row.host || row.base_path} in ${res.durationMs}ms`);
  } catch (err) {
    console.warn('[nas] background auto-sync failed:', (err as Error).message);
  }
}
