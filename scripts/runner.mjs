import { spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { initDb, upsertRuntimeHeartbeat, closeDb, DB_MODE } from '../server/db.mjs';

const PORT = Number(process.env.PORT || 4000);
const LOCAL_HEALTH = `http://127.0.0.1:${PORT}/api/health`;
const RUN_DURATION_SEC = Number(process.env.RUN_DURATION_SEC || 17400); // 4h 50m rolling cycle
const GRACE_HANDOFF_SEC = Number(process.env.GRACE_HANDOFF_SEC || 75);
const HEARTBEAT_INTERVAL_MS = 30_000;
const CLOUDFLARED_BIN = process.env.CLOUDFLARED_BIN || 'cloudflared';
const GH_REPO = (process.env.GITHUB_REPOSITORY || '').trim();
const GH_RUN_ID = (process.env.GITHUB_RUN_ID || 'local').trim();
const GH_TOKEN = (process.env.RELAY_GH_PAT || process.env.GITHUB_TOKEN || '').trim();
const RUNTIME_ID = `relay_${GH_RUN_ID}`;
const STARTED_AT = Date.now();

let shuttingDown = false;
let serverProc = null;
let tunnelProc = null;
let activeTunnelUrl = '';
let questionsCount = 0;

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function resolveHostViaDoh(hostname) {
  const providers = [
    `https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
    `https://dns.google/resolve?name=${encodeURIComponent(hostname)}&type=A`,
  ];
  let lastStatus = -1;
  for (const endpoint of providers) {
    try {
      const r = await fetch(endpoint, {
        headers: { Accept: 'application/dns-json' },
        signal: AbortSignal.timeout(4000),
      });
      if (!r.ok) continue;
      const d = await r.json();
      lastStatus = Number(d?.Status ?? -1);
      const ips = (d?.Answer || []).filter((a) => a.type === 1 && a.data).map((a) => a.data);
      if (ips.length > 0) return { ips, status: 0 };
    } catch {}
  }
  return { ips: [], status: lastStatus };
}

function checkHealthViaIp(ip, hostname, pathname = '/api/health', timeoutMs = 8000) {
  return new Promise((resolve) => {
    const req = https.request(
      {
        host: ip,
        port: 443,
        path: pathname,
        method: 'GET',
        servername: hostname,
        headers: { Host: hostname, Accept: 'application/json' },
        timeout: timeoutMs,
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            try {
              const data = JSON.parse(body);
              resolve({ data, err: data ? '' : 'invalid JSON' });
            } catch {
              resolve({ data: null, err: 'invalid JSON' });
            }
          } else {
            resolve({ data: null, err: `HTTP ${res.statusCode}` });
          }
        });
      },
    );
    req.on('timeout', () => { req.destroy(); resolve({ data: null, err: 'timeout' }); });
    req.on('error', (e) => resolve({ data: null, err: e?.code || e?.message || 'tls error' }));
    req.end();
  });
}

async function checkHealthVerbose(url, timeoutMs = 7000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { data: null, err: `HTTP ${res.status}` };
    const data = await res.json().catch(() => null);
    return { data, err: data ? '' : 'invalid JSON' };
  } catch (e) {
    return { data: null, err: e?.cause?.code || e?.code || e?.message || 'fetch error' };
  }
}

async function checkHealth(url, timeoutMs = 4500) {
  const { data } = await checkHealthVerbose(url, timeoutMs);
  return data;
}

async function publishReleaseEndpoint(tunnelUrl) {
  if (!GH_REPO || !GH_TOKEN || !tunnelUrl) return;
  const headers = {
    Authorization: `Bearer ${GH_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'JEEprakriti-Relay/1.0',
  };
  try {
    let relRes = await fetch(`https://api.github.com/repos/${GH_REPO}/releases/tags/live`, { headers });
    let rel;
    if (relRes.status === 404) {
      const createRes = await fetch(`https://api.github.com/repos/${GH_REPO}/releases`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tag_name: 'live',
          name: 'Live Server Endpoint',
          body: 'Auto-updated active HTTPS tunnel manifest for JEEprakriti (contains zero secrets).',
          prerelease: false,
          draft: false,
        }),
      });
      if (!createRes.ok) {
        log(`Release create skipped: HTTP ${createRes.status}`);
        return;
      }
      rel = await createRes.json();
    } else if (relRes.ok) {
      rel = await relRes.json();
    } else {
      log(`Release lookup skipped: HTTP ${relRes.status}`);
      return;
    }

    // Delete previous endpoint.json asset if present
    const existing = (rel.assets || []).find((a) => a.name === 'endpoint.json');
    if (existing) {
      await fetch(`https://api.github.com/repos/${GH_REPO}/releases/assets/${existing.id}`, {
        method: 'DELETE',
        headers,
      }).catch(() => {});
    }

    const payload = JSON.stringify({
      url: tunnelUrl,
      updatedAt: new Date().toISOString(),
      runId: GH_RUN_ID,
      questionsCount,
      dbMode: DB_MODE,
    });
    const uploadUrl = `https://uploads.github.com/repos/${GH_REPO}/releases/${rel.id}/assets?name=endpoint.json`;
    const upRes = await fetch(uploadUrl, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(payload)),
      },
      body: payload,
    });
    if (upRes.ok) {
      log(`Published endpoint.json -> ${tunnelUrl}`);
    } else {
      log(`endpoint.json upload status: HTTP ${upRes.status}`);
    }
  } catch (err) {
    log(`endpoint.json publish warning: ${err?.message || err}`);
  }
}

async function dispatchNextRun() {
  if (!GH_REPO || !GH_TOKEN) {
    log('No GH token available for workflow handoff; relying on cron watchdog.');
    return false;
  }
  try {
    const res = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/server.yml/dispatches`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'JEEprakriti-Relay/1.0',
      },
      body: JSON.stringify({ ref: 'main' }),
    });
    if (res.status === 204 || res.ok) {
      log('Dispatched next 5-hour rolling server run cleanly.');
      return true;
    }
    log(`Dispatch returned HTTP ${res.status}`);
  } catch (err) {
    log(`Dispatch warning: ${err?.message || err}`);
  }
  return false;
}

function startApiServer() {
  log('Starting JEEprakriti Express server...');
  const proc = spawn(process.execPath, [path.resolve('server/index.mjs')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      HOST: '0.0.0.0',
      ENABLE_RUNTIME_HEARTBEAT: '0', // runner.mjs publishes the verified external tunnel URL
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', (d) => process.stdout.write(`[api] ${d}`));
  proc.stderr.on('data', (d) => process.stderr.write(`[api-err] ${d}`));
  proc.on('exit', (code) => {
    log(`API process exited (code=${code})`);
    if (serverProc === proc) serverProc = null;
  });
  serverProc = proc;
}

async function waitForLocalApi(maxWaitMs = 45000) {
  const start = Date.now();
  while (Date.now() - start < maxWaitMs && !shuttingDown) {
    const h = await checkHealth(LOCAL_HEALTH, 3000);
    if (h?.ok) {
      questionsCount = Number(h.totalQuestions) || 0;
      log(`API healthy (questions=${questionsCount}, dbMode=${h.dbMode}, aiMode=${h.aiMode})`);
      return true;
    }
    await sleep(1000);
  }
  return false;
}

let tunnelRegistered = false;
async function startTunnel(attempt = 1) {
  if (tunnelProc) {
    try { tunnelProc.kill('SIGTERM'); } catch {}
    tunnelProc = null;
  }
  tunnelRegistered = false;
  const useHttp2 = attempt % 2 === 0;
  log(`Launching Cloudflare HTTPS tunnel (attempt ${attempt}, protocol=${useHttp2 ? 'http2' : 'auto'})...`);
  const args = ['tunnel', '--url', `http://127.0.0.1:${PORT}`, '--no-autoupdate', '--edge-ip-version', '4'];
  if (useHttp2) args.push('--protocol', 'http2');
  const proc = spawn(CLOUDFLARED_BIN, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  tunnelProc = proc;

  return await new Promise((resolve) => {
    let resolved = false;
    const onLine = (chunk) => {
      const text = chunk.toString('utf8');
      if (/Registered tunnel connection/i.test(text)) {
        tunnelRegistered = true;
      }
      if (/ERR|failed|error/i.test(text) && !/Cannot determine default origin|ICMP proxy/i.test(text)) {
        log(`[cf] ${text.trim().slice(0, 200)}`);
      }
      const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (m && !resolved) {
        resolved = true;
        resolve(m[0]);
      }
    };
    proc.stdout.on('data', onLine);
    proc.stderr.on('data', onLine);
    proc.on('exit', (code) => {
      log(`Tunnel process exited (code=${code})`);
      if (tunnelProc === proc) tunnelProc = null;
      if (!resolved) {
        resolved = true;
        resolve('');
      }
    });
    setTimeout(() => {
      if (!resolved) {
        resolved = true;
        resolve('');
      }
    }, 30000);
  });
}

async function pushHeartbeat(url) {
  if (!url) return;
  try {
    await upsertRuntimeHeartbeat({
      id: RUNTIME_ID,
      baseUrl: url,
      runner: GH_RUN_ID,
      region: 'github-actions',
      questionsCount,
      uptimeSec: Math.round((Date.now() - STARTED_AT) / 1000),
    });
  } catch (err) {
    log(`Heartbeat warning: ${err?.message || err}`);
  }
}

let cfCooldownUntil = 0;

async function startLocalhostRunTunnel() {
  if (tunnelProc) {
    try { tunnelProc.kill('SIGTERM'); } catch {}
    tunnelProc = null;
  }
  tunnelRegistered = false;
  log('Launching fallback HTTPS tunnel (localhost.run)...');
  const proc = spawn('ssh', [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=15',
    '-o', 'StrictHostKeyChecking=no',
    '-o', 'UserKnownHostsFile=/dev/null',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ExitOnForwardFailure=yes',
    '-R', `80:127.0.0.1:${PORT}`,
    'nokey@localhost.run',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  tunnelProc = proc;

  return await new Promise((resolve) => {
    let resolved = false;
    let rotating = false;
    const onLine = (chunk) => {
      const text = chunk.toString('utf8');
      if (/lhr\.life|tunneled|error|refused|denied|failed|closed/i.test(text)) {
        log(`[lhr] ${text.trim().slice(0, 200)}`);
      }
      const m = text.match(/https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.lhr\.life/i);
      if (m) {
        if (!resolved) {
          tunnelRegistered = true;
          resolved = true;
          resolve(m[0]);
        } else if (m[0] !== activeTunnelUrl && !rotating && tunnelProc === proc && !shuttingDown) {
          // Handle inline localhost.run URL rotation immediately with zero 60s wait
          rotating = true;
          const nextUrl = m[0];
          log(`Inline localhost.run rotation detected -> ${nextUrl}`);
          verifyAndPublishCandidate(nextUrl)
            .catch(() => {})
            .finally(() => { rotating = false; });
        }
      }
    };
    proc.stdout.on('data', onLine);
    proc.stderr.on('data', onLine);
    proc.on('exit', (code) => {
      log(`Fallback tunnel process exited (code=${code})`);
      if (tunnelProc === proc) tunnelProc = null;
      if (!resolved) { resolved = true; resolve(''); }
    });
    setTimeout(() => {
      if (!resolved) { resolved = true; resolve(''); }
    }, 25000);
  });
}

async function verifyAndPublishCandidate(url) {
  log(`Candidate tunnel URL: ${url} — verifying global DNS & reachability...`);
  const parsed = new URL(url);
  let resolvedIps = [];
  let lastDohStatus = -1;
  // Wait for global DNS via DoH first so we don't poison systemd-resolved negative cache
  for (let i = 0; i < 12 && !shuttingDown; i++) {
    await sleep(i === 0 ? 3000 : 2500);
    const { ips, status } = await resolveHostViaDoh(parsed.hostname);
    lastDohStatus = status;
    if (ips.length > 0) {
      resolvedIps = ips;
      log(`DoH resolved ${parsed.hostname} -> ${ips[0]}`);
      break;
    }
  }

  let lastErr = resolvedIps.length === 0 ? `doh-status-${lastDohStatus}` : '';
  // Always require a real HTTP 200 ok:true health response before publishing
  for (let i = 0; i < 10 && !shuttingDown; i++) {
    const direct = await checkHealthVerbose(`${url}/api/health`, 8000);
    if (direct.data?.ok) {
      activeTunnelUrl = url;
      await pushHeartbeat(url);
      await publishReleaseEndpoint(url);
      return true;
    }
    lastErr = direct.err;
    if (resolvedIps.length > 0 && /ENOTFOUND|EAI_AGAIN/i.test(direct.err)) {
      const viaIp = await checkHealthViaIp(resolvedIps[0], parsed.hostname, '/api/health', 8000);
      if (viaIp.data?.ok) {
        log(`Verified ${url} via DoH IP ${resolvedIps[0]} (local resolver lagged)`);
        activeTunnelUrl = url;
        await pushHeartbeat(url);
        await publishReleaseEndpoint(url);
        return true;
      }
      lastErr = `viaIp:${viaIp.err}`;
    } else if (resolvedIps.length === 0 && i >= 2) {
      // DoH never published this subdomain; bail early to try next tunnel
      break;
    }
    await sleep(2500);
  }
  log(`Tunnel ${url} did not pass health check (lastErr=${lastErr}, dohStatus=${lastDohStatus}, registered=${tunnelRegistered})`);
  if (/trycloudflare\.com/i.test(url) && lastDohStatus === 3) {
    cfCooldownUntil = Date.now() + 30 * 60_000;
    log('Cloudflare quick-tunnel DNS returned NXDOMAIN; cooling down for 30m.');
  }
  return false;
}

async function bootTunnelAndPublish() {
  // Primary: Cloudflare quick tunnel (skipped while in NXDOMAIN cooldown)
  if (Date.now() >= cfCooldownUntil) {
    for (let attempt = 1; attempt <= 2 && !shuttingDown; attempt++) {
      const url = await startTunnel(attempt);
      if (url && (await verifyAndPublishCandidate(url))) return true;
      if (Date.now() < cfCooldownUntil) break;
      await sleep(2500);
    }
  } else {
    log('Skipping Cloudflare quick tunnel (in 30m NXDOMAIN cooldown).');
  }
  // Fallback: localhost.run instant HTTPS tunnel (max 2 attempts)
  for (let attempt = 1; attempt <= 2 && !shuttingDown; attempt++) {
    const url = await startLocalhostRunTunnel();
    if (url && (await verifyAndPublishCandidate(url))) return true;
    await sleep(2500);
  }
  return false;
}

async function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`Shutting down relay runner cleanly (exit=${exitCode})...`);
  if (tunnelProc) { try { tunnelProc.kill('SIGTERM'); } catch {} }
  if (serverProc) { try { serverProc.kill('SIGTERM'); } catch {} }
  await closeDb();
  process.exit(exitCode);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

// ---------------------------------------------------------------------------
// Main supervisor lifecycle
// ---------------------------------------------------------------------------
await initDb();
log(`Database connected (mode=${DB_MODE})`);

startApiServer();
const ready = await waitForLocalApi();
if (!ready) {
  log('FATAL: API server failed to become healthy.');
  await shutdown(1);
}

const tunnelOk = await bootTunnelAndPublish();
if (!tunnelOk) {
  log('FATAL: Unable to establish reachable HTTPS tunnel.');
  await shutdown(1);
}

log(`Live HTTPS server ready at ${activeTunnelUrl} (cycle=${RUN_DURATION_SEC}s)`);

let consecutiveTunnelFails = 0;
let handoffDone = false;
let lastEndpointPublishMs = Date.now();
const ENDPOINT_REFRESH_MS = 4 * 60 * 1000; // Refresh Release live/endpoint.json every 4 min

while (!shuttingDown) {
  await sleep(HEARTBEAT_INTERVAL_MS);
  const elapsedSec = Math.round((Date.now() - STARTED_AT) / 1000);

  // Trigger rolling zero-downtime replacement before GitHub Actions 6h cap
  if (!handoffDone && elapsedSec >= RUN_DURATION_SEC) {
    handoffDone = true;
    await dispatchNextRun();
    log(`Gracefully serving for ${GRACE_HANDOFF_SEC}s while replacement runner boots...`);
    const graceEnd = Date.now() + GRACE_HANDOFF_SEC * 1000;
    while (Date.now() < graceEnd && !shuttingDown) {
      await pushHeartbeat(activeTunnelUrl);
      await sleep(15000);
    }
    break;
  }

  // Ensure API process stays healthy
  if (!serverProc || !(await checkHealth(LOCAL_HEALTH, 4000))) {
    log('API health check failed — restarting API process...');
    if (serverProc) { try { serverProc.kill('SIGTERM'); } catch {} }
    startApiServer();
    await waitForLocalApi(30000);
  }

  // Ensure tunnel stays reachable (strict real HTTP 200 verification)
  let extRes = tunnelProc && activeTunnelUrl
    ? await checkHealthVerbose(`${activeTunnelUrl}/api/health`, 9000)
    : { data: null, err: 'no-tunnel' };
  if (!extRes.data?.ok && activeTunnelUrl && /ENOTFOUND|EAI_AGAIN/i.test(extRes.err)) {
    const host = new URL(activeTunnelUrl).hostname;
    const { ips } = await resolveHostViaDoh(host);
    if (ips.length > 0) {
      extRes = await checkHealthViaIp(ips[0], host, '/api/health', 9000);
    }
  }
  if (extRes.data?.ok) {
    consecutiveTunnelFails = 0;
    await pushHeartbeat(activeTunnelUrl);
    if (Date.now() - lastEndpointPublishMs >= ENDPOINT_REFRESH_MS) {
      lastEndpointPublishMs = Date.now();
      await publishReleaseEndpoint(activeTunnelUrl);
    }
  } else {
    consecutiveTunnelFails++;
    log(`Tunnel check missed (${consecutiveTunnelFails}/2, err=${extRes.err})`);
    if (!tunnelProc || consecutiveTunnelFails >= 2) {
      consecutiveTunnelFails = 0;
      const ok = await bootTunnelAndPublish();
      if (ok) lastEndpointPublishMs = Date.now();
    }
  }
}

await shutdown();
