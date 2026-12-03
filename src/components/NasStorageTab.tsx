import React, { useEffect, useId, useState } from 'react';
import {
  HardDrive,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Eye,
  EyeOff,
  UploadCloud,
  DownloadCloud,
  LogOut,
  Lock,
  FolderOpen,
} from 'lucide-react';
import { api } from '../client/api.ts';

export type NasProtocol = 'sftp' | 'webdav' | 'local_mount';

export interface NasStatus {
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

interface NasManifest {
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

interface NasStorageTabProps {
  onStatusChange?: (connected: boolean) => void;
  onDataRestored?: () => void;
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return 'Never';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export const NasStorageTab: React.FC<NasStorageTabProps> = ({
  onStatusChange,
  onDataRestored,
}) => {
  const uid = useId();
  const headingId = `${uid}-nas-login-heading`;
  const hostId = `${uid}-nas-host`;
  const portId = `${uid}-nas-port`;
  const userId = `${uid}-nas-user`;
  const passId = `${uid}-nas-pass`;
  const pathId = `${uid}-nas-path`;
  const autoSyncId = `${uid}-nas-autosync`;
  const pathHelpId = `${uid}-nas-path-help`;
  const passHelpId = `${uid}-nas-pass-help`;

  const [nas, setNas] = useState<NasStatus | null>(null);
  const [loading, setLoading] = useState(true);

  const [protocol, setProtocol] = useState<NasProtocol>('sftp');
  const [host, setHost] = useState('192.168.31.201');
  const [port, setPort] = useState('22');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [basePath, setBasePath] = useState('/share/Public/aethermail-data');
  const [autoSync, setAutoSync] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [testing, setTesting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);

  const [feedback, setFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
    manifest?: NasManifest | null;
  } | null>(null);

  const applyStatus = (next: NasStatus) => {
    setNas(next);
    setProtocol(next.protocol);
    setHost(next.host || '192.168.31.201');
    setPort(String(next.port || (next.protocol === 'webdav' ? 8080 : 22)));
    setUsername(next.username || '');
    setBasePath(next.basePath || '/share/Public/aethermail-data');
    setAutoSync(next.autoSync);
    onStatusChange?.(next.status === 'connected');
  };

  const fetchStatus = async () => {
    setLoading(true);
    try {
      const res = await api<{ success: boolean; nas: NasStatus }>('/api/nas/status');
      applyStatus(res.nas);
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to load NAS storage status.',
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void fetchStatus();
  }, []);

  const handleProtocolChange = (next: NasProtocol) => {
    setProtocol(next);
    if (next === 'sftp') {
      setPort('22');
      if (!basePath || basePath === '/mnt/qnap-nas/aethermail-data' || basePath === '/Public/aethermail-data') {
        setBasePath('/share/Public/aethermail-data');
      }
    } else if (next === 'webdav') {
      setPort('8080');
      if (!basePath || basePath === '/share/Public/aethermail-data' || basePath === '/mnt/qnap-nas/aethermail-data') {
        setBasePath('/Public/aethermail-data');
      }
    } else {
      if (!basePath || basePath === '/share/Public/aethermail-data' || basePath === '/Public/aethermail-data') {
        setBasePath('/mnt/qnap-nas/aethermail-data');
      }
    }
  };

  const handleLogin = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await api<{
        success: boolean;
        latencyMs: number;
        manifest: NasManifest | null;
        nas: NasStatus;
      }>('/api/nas/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          protocol,
          host: host.trim(),
          port: port.trim() ? Number(port.trim()) : undefined,
          username: username.trim(),
          password,
          basePath: basePath.trim(),
          autoSync,
        }),
      });
      setPassword('');
      applyStatus(res.nas);
      setFeedback({
        kind: 'success',
        message: `Signed into NAS and verified read/write access in ${res.latencyMs}ms.`,
        manifest: res.manifest,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Could not sign into NAS.',
      });
    } finally {
      setSubmitting(false);
    }
  };

  const handleTest = async () => {
    if (testing) return;
    setTesting(true);
    setFeedback(null);
    try {
      const res = await api<{
        success: boolean;
        latencyMs: number;
        manifest: NasManifest | null;
        nas: NasStatus;
      }>('/api/nas/test', { method: 'POST' });
      applyStatus(res.nas);
      setFeedback({
        kind: 'success',
        message: `NAS reachable and writable (${res.latencyMs}ms).`,
        manifest: res.manifest,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'NAS connection test failed.',
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSync = async () => {
    if (syncing) return;
    setSyncing(true);
    setFeedback(null);
    try {
      const res = await api<{
        success: boolean;
        durationMs: number;
        manifest: NasManifest;
        nas: NasStatus;
      }>('/api/nas/sync', { method: 'POST' });
      applyStatus(res.nas);
      setFeedback({
        kind: 'success',
        message: `Synced ${res.manifest.counts.emails} emails and ${res.manifest.counts.accounts} accounts (${formatBytes(res.manifest.totalBytes)}) to NAS in ${res.durationMs}ms.`,
        manifest: res.manifest,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'NAS data sync failed.',
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleRestore = async () => {
    if (restoring) return;
    setRestoring(true);
    setFeedback(null);
    try {
      const res = await api<{
        success: boolean;
        durationMs: number;
        manifest: NasManifest;
        restored: { accounts: number; emails: number; syncState: number; domains: number; mailboxes: number };
        nas: NasStatus;
      }>('/api/nas/restore', { method: 'POST' });
      applyStatus(res.nas);
      onDataRestored?.();
      setFeedback({
        kind: 'success',
        message: `Imported ${res.restored.emails} emails and ${res.restored.accounts} accounts from NAS archive in ${res.durationMs}ms.`,
        manifest: res.manifest,
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Restore from NAS failed.',
      });
    } finally {
      setRestoring(false);
    }
  };

  const handleDisconnect = async () => {
    if (disconnecting) return;
    setDisconnecting(true);
    setFeedback(null);
    try {
      const res = await api<{ success: boolean; nas: NasStatus }>('/api/nas/logout', { method: 'POST' });
      setPassword('');
      applyStatus(res.nas);
      setFeedback({
        kind: 'success',
        message: 'Signed out of NAS and cleared saved credentials.',
      });
    } catch (err) {
      setFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : 'Failed to disconnect NAS.',
      });
    } finally {
      setDisconnecting(false);
    }
  };

  const isConnected = nas?.status === 'connected';
  const busy = submitting || testing || syncing || restoring || disconnecting;

  return (
    <div className="space-y-5">
      {/* Status Banner */}
      <div className="flex flex-wrap items-center justify-between gap-4 p-4 rounded-xl border border-[#212738] bg-[#111520]">
        <div className="flex items-center gap-3 min-w-0">
          <div
            className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 ${
              isConnected
                ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                : nas?.status === 'error'
                  ? 'bg-rose-500/15 text-rose-400 border border-rose-500/30'
                  : 'bg-amber-500/15 text-amber-400 border border-amber-500/30'
            }`}
          >
            <HardDrive className="w-5 h-5" />
          </div>
          <div className="min-w-0">
            <div className="font-medium text-zinc-100 flex flex-wrap items-center gap-2">
              NAS Data Storage
              {loading ? (
                <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-400">
                  CHECKING…
                </span>
              ) : isConnected ? (
                <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                  CONNECTED · DATA ONLY
                </span>
              ) : nas?.status === 'error' ? (
                <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-rose-500/10 text-rose-300 border border-rose-500/20">
                  CONNECTION ERROR
                </span>
              ) : (
                <span className="text-[11px] font-mono px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-300 border border-amber-500/20">
                  SIGN IN REQUIRED
                </span>
              )}
            </div>
            <p className="text-xs text-zinc-400 mt-0.5">
              {isConnected
                ? `${nas.protocol.toUpperCase()} · ${nas.protocol === 'local_mount' ? nas.basePath : `${nas.username ? `${nas.username}@` : ''}${nas.host}:${nas.port}${nas.basePath}`}`
                : 'AetherMail stays on Vercel / your laptop — only email data and archives are stored on your QNAP NAS.'}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleTest}
            disabled={!isConnected || busy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#2c344a] bg-[#161c2b] text-xs font-medium text-cyan-300 hover:bg-[#1c2438] hover:border-cyan-500/40 transition disabled:opacity-40"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${testing ? 'animate-spin' : ''}`} />
            Test
          </button>
          <button
            type="button"
            onClick={handleSync}
            disabled={!isConnected || busy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-500/15 border border-emerald-500/30 text-xs font-medium text-emerald-300 hover:bg-emerald-500/25 transition disabled:opacity-40"
          >
            <UploadCloud className={`w-3.5 h-3.5 ${syncing ? 'animate-pulse' : ''}`} />
            {syncing ? 'Syncing…' : 'Sync Data Now'}
          </button>
          <button
            type="button"
            onClick={handleRestore}
            disabled={!isConnected || busy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#2c344a] bg-[#161c2b] text-xs font-medium text-zinc-200 hover:bg-[#1c2438] transition disabled:opacity-40"
          >
            <DownloadCloud className={`w-3.5 h-3.5 ${restoring ? 'animate-pulse' : ''}`} />
            {restoring ? 'Restoring…' : 'Restore'}
          </button>
        </div>
      </div>

      {/* Vercel runtime notice */}
      {nas?.runtime === 'vercel' && (
        <div className="p-3.5 rounded-xl border border-amber-500/30 bg-amber-950/20 text-xs text-amber-200 flex items-start gap-2.5">
          <AlertTriangle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
          <div className="space-y-1">
            <div className="font-medium text-amber-200">Connected via Vercel Cloud (mail.arpcloudsolutions.co.za)</div>
            <p className="text-amber-200/80 leading-relaxed">
              Vercel cloud servers cannot reach private LAN IP <code className="font-mono">192.168.31.201</code> directly.
              To connect from outside your home network, choose <strong>WebDAV (HTTP/S)</strong> with a public HTTPS tunnel URL to your NAS—or open <code className="font-mono">http://localhost:3007</code> on your LAN for direct SFTP login.
            </p>
          </div>
        </div>
      )}

      {/* Telemetry Row when connected */}
      {isConnected && nas && (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div className="p-3 rounded-xl bg-[#0b0e16] border border-[#1d2230]">
            <div className="text-zinc-500 text-[10px] uppercase font-mono">Archived Emails</div>
            <div className="text-base font-bold text-cyan-300 mt-0.5">{nas.lastSyncCount}</div>
          </div>
          <div className="p-3 rounded-xl bg-[#0b0e16] border border-[#1d2230]">
            <div className="text-zinc-500 text-[10px] uppercase font-mono">Archive Size</div>
            <div className="text-base font-bold text-zinc-100 mt-0.5">{formatBytes(nas.lastSyncBytes)}</div>
          </div>
          <div className="p-3 rounded-xl bg-[#0b0e16] border border-[#1d2230]">
            <div className="text-zinc-500 text-[10px] uppercase font-mono">Last Data Sync</div>
            <div className="text-xs font-mono text-emerald-300 mt-1.5 truncate">{formatTimestamp(nas.lastSyncedAt)}</div>
          </div>
        </div>
      )}

      {/* Live Status / Feedback Region */}
      <div role="status" aria-live="polite" className="space-y-2">
        {feedback && (
          <div
            className={`p-3.5 rounded-xl border text-xs flex items-start gap-2.5 ${
              feedback.kind === 'success'
                ? 'border-emerald-500/30 bg-emerald-950/20 text-emerald-200'
                : 'border-rose-500/30 bg-rose-950/30 text-rose-200'
            }`}
          >
            {feedback.kind === 'success' ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0 mt-0.5" />
            )}
            <div className="space-y-1 min-w-0">
              <div className="font-medium">{feedback.message}</div>
              {feedback.manifest && (
                <div className="text-[11px] text-zinc-300 font-mono">
                  NAS Archive: {feedback.manifest.counts.emails} emails · {feedback.manifest.counts.accounts} accounts · {formatBytes(feedback.manifest.totalBytes)} · updated {formatTimestamp(feedback.manifest.syncedAt)}
                </div>
              )}
            </div>
          </div>
        )}
        {!feedback && nas?.lastError && (
          <div className="p-3.5 rounded-xl border border-rose-500/30 bg-rose-950/30 text-xs text-rose-200 flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-rose-400 flex-shrink-0 mt-0.5" />
            <span>Last error: {nas.lastError}</span>
          </div>
        )}
      </div>

      {/* NAS Login Form */}
      <form
        aria-labelledby={headingId}
        method="POST"
        onSubmit={handleLogin}
        className="p-5 rounded-xl border border-[#1f2433] bg-[#0e111a] space-y-4"
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h3 id={headingId} className="text-sm font-semibold text-zinc-100 flex items-center gap-2">
              <Lock className="w-4 h-4 text-cyan-400" />
              Sign In to NAS Storage
            </h3>
            <p className="text-xs text-zinc-400 mt-1">
              Credentials are sealed with AES-256-GCM before saving. Only AetherMail data files (<code className="font-mono">emails.jsonl</code>, <code className="font-mono">accounts.json</code>, <code className="font-mono">manifest.json</code>) are written to the NAS.
            </p>
          </div>
          {isConnected && (
            <button
              type="button"
              onClick={handleDisconnect}
              disabled={busy}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-500/30 bg-rose-950/20 text-xs font-medium text-rose-300 hover:bg-rose-950/40 transition disabled:opacity-40 flex-shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" />
              Sign Out
            </button>
          )}
        </div>

        {/* Protocol Radio Group (3 options -> visible radios per accessibility guidance) */}
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-zinc-300 mb-1.5">Connection Protocol</legend>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            {[
              { id: 'sftp' as const, label: 'SFTP (SSH :22)', hint: 'Direct QNAP LAN login' },
              { id: 'webdav' as const, label: 'WebDAV (HTTP/S)', hint: 'LAN or Cloudflare Tunnel' },
              { id: 'local_mount' as const, label: 'Local Mount Path', hint: 'Mounted SMB/NFS share' },
            ].map((opt) => (
              <label
                key={opt.id}
                className={`flex items-start gap-2.5 p-3 rounded-xl border cursor-pointer transition ${
                  protocol === opt.id
                    ? 'border-cyan-500/50 bg-cyan-500/10 text-zinc-100'
                    : 'border-[#23293b] bg-[#090b10] text-zinc-400 hover:border-[#303850]'
                }`}
              >
                <input
                  type="radio"
                  name="nas_protocol"
                  value={opt.id}
                  checked={protocol === opt.id}
                  onChange={() => handleProtocolChange(opt.id)}
                  className="mt-0.5 accent-cyan-400"
                />
                <span className="leading-tight">
                  <span className="block text-xs font-semibold text-zinc-100">{opt.label}</span>
                  <span className="block text-[11px] text-zinc-400 mt-0.5">{opt.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {/* Host & Port */}
        {protocol !== 'local_mount' && (
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div className="sm:col-span-3 space-y-1.5">
              <label htmlFor={hostId} className="block text-xs font-medium text-zinc-300">
                {protocol === 'webdav' ? 'NAS WebDAV Host or URL' : 'NAS Host / IP Address'}{' '}
                <span aria-hidden="true" className="text-cyan-400">*</span>
              </label>
              <input
                id={hostId}
                name="nas_host"
                type="text"
                required
                value={host}
                onChange={(e) => setHost(e.target.value)}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="next"
                placeholder={protocol === 'webdav' ? 'https://192.168.31.201:8081' : '192.168.31.201'}
                className="nas-input w-full rounded-xl border border-[#272e42] bg-[#080a0f] px-3.5 py-2.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus-visible:outline-2 focus-visible:outline-cyan-400 focus-visible:outline-offset-1 font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor={portId} className="block text-xs font-medium text-zinc-300">
                Port
              </label>
              <input
                id={portId}
                name="nas_port"
                type="text"
                inputMode="numeric"
                pattern="[0-9]{1,5}"
                value={port}
                onChange={(e) => setPort(e.target.value)}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="next"
                placeholder={protocol === 'webdav' ? '8080' : '22'}
                className="nas-input w-full rounded-xl border border-[#272e42] bg-[#080a0f] px-3.5 py-2.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus-visible:outline-2 focus-visible:outline-cyan-400 focus-visible:outline-offset-1 font-mono"
              />
            </div>
          </div>
        )}

        {/* Username & Password */}
        {protocol !== 'local_mount' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor={userId} className="block text-xs font-medium text-zinc-300">
                NAS Username {protocol === 'sftp' && <span aria-hidden="true" className="text-cyan-400">*</span>}
              </label>
              <input
                id={userId}
                name="nas_username"
                type="text"
                required={protocol === 'sftp'}
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="next"
                placeholder="admin"
                className="nas-input w-full rounded-xl border border-[#272e42] bg-[#080a0f] px-3.5 py-2.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus-visible:outline-2 focus-visible:outline-cyan-400 focus-visible:outline-offset-1 font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor={passId} className="block text-xs font-medium text-zinc-300">
                NAS Password {protocol === 'sftp' && !nas?.hasPassword && <span aria-hidden="true" className="text-cyan-400">*</span>}
              </label>
              <div className="relative">
                <input
                  id={passId}
                  name="nas_password"
                  type={showPassword ? 'text' : 'password'}
                  required={protocol === 'sftp' && !nas?.hasPassword}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="current-password"
                  enterKeyHint="next"
                  aria-describedby={passHelpId}
                  placeholder={nas?.hasPassword ? 'Saved (leave blank to keep)' : 'Enter NAS password'}
                  className="nas-input w-full rounded-xl border border-[#272e42] bg-[#080a0f] px-3.5 py-2.5 pr-10 text-xs text-zinc-100 placeholder:text-zinc-600 focus-visible:outline-2 focus-visible:outline-cyan-400 focus-visible:outline-offset-1 font-mono"
                />
                <button
                  type="button"
                  aria-pressed={showPassword}
                  aria-label={showPassword ? 'Hide NAS password' : 'Show NAS password'}
                  onClick={() => setShowPassword((v) => !v)}
                  className="absolute right-2.5 top-2 p-1 rounded text-zinc-500 hover:text-zinc-200 focus-visible:outline-2 focus-visible:outline-cyan-400"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
              <p id={passHelpId} className="text-[11px] text-zinc-500">
                {nas?.hasPassword ? 'Encrypted password saved; leave blank to reuse it.' : 'Encrypted with AES-256-GCM on save.'}
              </p>
            </div>
          </div>
        )}

        {/* Remote Data Folder */}
        <div className="space-y-1.5">
          <label htmlFor={pathId} className="block text-xs font-medium text-zinc-300">
            <span className="inline-flex items-center gap-1.5">
              <FolderOpen className="w-3.5 h-3.5 text-cyan-400" />
              Data Folder on NAS <span aria-hidden="true" className="text-cyan-400">*</span>
            </span>
          </label>
          <p id={pathHelpId} className="text-[11px] text-zinc-500">
            Folder created automatically on the NAS for data archives only (e.g. <code className="font-mono">/share/Public/aethermail-data</code> on QNAP).
          </p>
          <input
            id={pathId}
            name="nas_base_path"
            type="text"
            required
            value={basePath}
            onChange={(e) => setBasePath(e.target.value)}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            enterKeyHint="done"
            aria-describedby={pathHelpId}
            placeholder="/share/Public/aethermail-data"
            className="nas-input w-full rounded-xl border border-[#272e42] bg-[#080a0f] px-3.5 py-2.5 text-xs text-zinc-100 placeholder:text-zinc-600 focus-visible:outline-2 focus-visible:outline-cyan-400 focus-visible:outline-offset-1 font-mono"
          />
        </div>

        {/* Auto-Sync Toggle */}
        <div className="flex items-center gap-2.5 pt-1">
          <input
            id={autoSyncId}
            name="nas_auto_sync"
            type="checkbox"
            checked={autoSync}
            onChange={(e) => setAutoSync(e.target.checked)}
            className="w-4 h-4 rounded accent-cyan-400"
          />
          <label htmlFor={autoSyncId} className="text-xs text-zinc-300 cursor-pointer">
            Automatically mirror new mail data to the NAS after mailbox sync
          </label>
        </div>

        {/* Submit */}
        <div className="flex flex-wrap items-center gap-3 pt-2">
          <button
            type="submit"
            disabled={submitting}
            className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-cyan-500 to-sky-500 text-zinc-950 font-semibold text-xs hover:from-cyan-400 hover:to-sky-400 transition disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-cyan-300 focus-visible:outline-offset-2"
          >
            {submitting ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <HardDrive className="w-3.5 h-3.5" />}
            {submitting ? 'Verifying NAS Login…' : isConnected ? 'Update & Re-verify NAS Login' : 'Sign In & Connect NAS'}
          </button>
        </div>
      </form>
    </div>
  );
};
