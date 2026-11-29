import 'reflect-metadata';
import { describe, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Socket } from 'node:net';
import { chmod, lstat, mkdtemp, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import { readFileSync, lstatSync, realpathSync, openSync, fstatSync, readSync, closeSync, constants, type BigIntStats } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { tmpdir, userInfo } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

// This spec consumes the D runner's actual I context. It never creates or
// migrates a database, seeds a completed stage, starts an Engine peer, or
// sends a real Inngest event or MAX request. Ordinary component CI skips it;
// the D runner must explicitly select it and require its terminal marker.
const selected = process.env.EDX_MVP_RELEASE_CI === '1';
const ORG = 'org-modes', TARGET = 'max:-73052031470103';
const CHANNEL = 'mock-review-image-automatic', CAMPAIGN = 'mock-image-crossdb';
const DB = 'postmill_live_image_ci', CHAT = '-73052031470103';
const FAKE = 'https://gateway.example.invalid';
const ACTOR = 'ci-editor', OUTSIDER = 'mvp029-nonmember';
const sha = (v: string | Buffer) => createHash('sha256').update(v).digest('hex');
const hex = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const int64 = (s: unknown): s is string => typeof s === 'string' &&
  /^[1-9][0-9]{0,18}$/.test(s) && (s.length < 19 || s <= '9223372036854775807');

const boundary = vi.hoisted(() => ({ events: [] as any[], signed: 0 }));
vi.mock('@postmill-ai/nestjs-libraries/inngest/inngest.client', () => ({
  inngest: { send: async (event: unknown) => { boundary.events.push(event); } },
  isInngestEnabled: () => true,
}));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const read = ((path: any, ...args: any[]) => {
    if (typeof path === 'string' && path.startsWith('/run/secrets/')) {
      if (process.env.EDX_MVP_RELEASE_CI === '1') {
        if (path === '/run/secrets/postmill_editorial_request_hmac_hex') return 'a'.repeat(64);
        if (path === '/run/secrets/postmill_editorial_response_hmac_hex') return 'b'.repeat(64);
      }
      throw Error('MVP secret path refused');
    }
    return (actual.readFileSync as any)(path, ...args);
  }) as typeof actual.readFileSync;
  return { ...actual, readFileSync: read };
});
vi.mock('undici', async importOriginal => {
  const actual = await importOriginal<typeof import('undici')>();
  const fetch = (async (url: any, init: any) => {
    // Preserve the actual HTTP and HMAC implementation. Only its destination
    // is fenced and the number of real peer responses counted.
    if (process.env.EDX_MVP_RELEASE_CI !== '1' ||
        url !== 'http://127.0.0.1:8794/internal/editorial/v1/live-images/preview-check' ||
        init?.method !== 'POST' || init?.redirect !== 'error')
      throw Error('MVP unexpected HTTP destination');
    const response = await actual.fetch(url, init);
    boundary.signed++;
    return response;
  }) as typeof actual.fetch;
  return { ...actual, fetch };
});

function requireMvp(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error('MVP029: ' + reason);
}
function docker(...args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 15000, maxBuffer: 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function sql(container: string, database: 'editorial' | typeof DB, query: string) {
  return docker('exec', container, 'psql', '-X', '-w', '-qAt', '-v', 'ON_ERROR_STOP=1',
    '-U', 'postgres', '-d', database, '-c', query);
}
// Rootless evidence v1, equivalent to D/P/I read-only live checks.
const UID = 1001, RUNTIME = '/run/user/1001', SOCK = RUNTIME + '/docker.sock';
const HOST = 'unix://' + SOCK, ROOTDIR = '/home/ci-runner/.local/share/docker';
const DATA = '/var/lib/postgresql/data';
const OWNER = 'org.openai.edx.mvp029.owner', RUN = 'org.openai.edx.mvp029.run';
const MAX_JSON = 262144;
const overrides = ['DOCKER_CONTEXT','DOCKER_CONFIG','DOCKER_TLS','DOCKER_TLS_VERIFY',
  'DOCKER_CERT_PATH','DOCKER_API_VERSION','DOCKER_CUSTOM_HEADERS','DOCKER_MACHINE_NAME',
  'DOCKER_SSH_COMMAND','EDX_MVP_EVIDENCE'];
function match(x: unknown, pattern: RegExp): x is string {
  return typeof x === 'string' && pattern.test(x);
}
function record(x: unknown): x is Record<string, any> {
  return x !== null && typeof x === 'object' && !Array.isArray(x);
}
function keys(x: unknown, fields: string): asserts x is Record<string, any> {
  requireMvp(record(x) && isDeepStrictEqual(Object.keys(x).sort(), fields.split(' ').sort()),
    'unexpected evidence fields');
}
function equal(a: unknown, b: unknown): boolean { return isDeepStrictEqual(a, b); }

// JSON.parse alone silently accepts duplicate keys. Scan the validated
// JSON grammar before returning the parsed value, including escaped keys.
function strictJson(raw: Buffer | string, integerOnly = false): any {
  const text = typeof raw === 'string' ? raw : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
  const parsed = JSON.parse(text);
  let i = 0;
  function ws() { while (i < text.length && /[ \t\r\n]/.test(text[i])) i++; }
  function stringToken(): string {
    const start = i++;
    while (i < text.length) {
      const c = text[i++];
      if (c === '\\') i++;
      else if (c === '"') return JSON.parse(text.slice(start, i));
    }
    throw Error('MVP029: invalid JSON string');
  }
  function value(depth = 0) {
    requireMvp(depth <= 128, 'JSON nesting');
    ws();
    if (text[i] === '{') {
      i++; ws(); const seen = new Set<string>();
      if (text[i] === '}') { i++; return; }
      for (;;) {
        ws(); const key = stringToken();
        requireMvp(!seen.has(key), 'duplicate JSON key'); seen.add(key);
        ws(); i++; value(depth + 1); ws();
        if (text[i++] === '}') return;
      }
    }
    if (text[i] === '[') {
      i++; ws();
      if (text[i] === ']') { i++; return; }
      for (;;) { value(depth + 1); ws(); if (text[i++] === ']') return; }
    }
    if (text[i] === '"') { stringToken(); return; }
    const start = i;
    while (i < text.length && !/[,}\] \t\r\n]/.test(text[i])) i++;
    const token = text.slice(start, i);
    if (/^-?[0-9]/.test(token)) {
      const n = Number(token);
      requireMvp(Number.isFinite(n) && (!integerOnly ||
        (/^-?(?:0|[1-9][0-9]*)$/.test(token) && Number.isSafeInteger(n))), 'nonfinite/noncanonical JSON number');
    }
  }
  value(); ws(); requireMvp(i === text.length, 'JSON trailing input');
  return parsed;
}
function statIdentity(s: BigIntStats) {
  return [s.dev,s.ino,s.uid,s.gid,s.mode,s.nlink,s.size,s.mtimeNs,s.ctimeNs].map(String);
}
function privateJson(path: string | undefined, digest: unknown) {
  requireMvp(match(digest, hex) && typeof path === 'string' && isAbsolute(path) &&
    realpathSync(path) === path, 'private JSON path/hash');
  const parent = lstatSync(dirname(path), { bigint: true });
  requireMvp(parent.isDirectory() && parent.uid === 1001n && (parent.mode & 0o7777n) === 0o700n,
    'private JSON parent');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let before: BigIntStats, after: BigIntStats, raw: Buffer;
  try {
    before = fstatSync(fd, { bigint: true });
    requireMvp(before.isFile() && before.uid === 1001n && before.nlink === 1n &&
      (before.mode & 0o7777n) === 0o600n && before.size > 0n && before.size <= BigInt(MAX_JSON),
      'private JSON file');
    const bounded = Buffer.alloc(MAX_JSON + 1);
    let used = 0;
    while (used < bounded.length) {
      const n = readSync(fd, bounded, used, bounded.length - used, null);
      if (!n) break; used += n;
    }
    raw = bounded.subarray(0, used);
    after = fstatSync(fd, { bigint: true });
  } finally { closeSync(fd); }
  requireMvp(BigInt(raw.length) === before.size && equal(statIdentity(before), statIdentity(after)) &&
    equal(statIdentity(before), statIdentity(lstatSync(path, { bigint: true }))) && sha(raw) === digest,
    'private JSON identity/hash drift');
  return strictJson(raw, true);
}
function validateEvidence(e: any) {
  keys(e, 'schema_version daemon_id daemon_pid daemon_uid daemon_starttime run_nonce container_id image_id image_digest labels volumes socket runtime_dir host_attestation_sha256');
  requireMvp(e.schema_version === 1 && e.daemon_uid === UID && Number.isInteger(e.daemon_pid) &&
    e.daemon_pid > 0 && e.daemon_pid <= 2147483647 && match(e.daemon_starttime,/^[1-9][0-9]*$/) &&
    typeof e.daemon_id === 'string' && !!e.daemon_id.trim() && match(e.run_nonce,/^[0-9a-f]{32}$/) &&
    match(e.container_id,hex) && match(e.image_id,/^sha256:[0-9a-f]{64}$/) &&
    match(e.image_digest,/^[^\s@]+@sha256:[0-9a-f]{64}$/) && match(e.host_attestation_sha256,hex), 'evidence identity');
  const labels = { [OWNER]: 'ci-runner', [RUN]: e.run_nonce };
  requireMvp(equal(e.labels, labels), 'run labels');
  for (const [entry, path] of [[e.socket,SOCK],[e.runtime_dir,RUNTIME]]) {
    keys(entry, 'path dev ino uid mode');
    requireMvp(entry.path === path && entry.uid === UID &&
      ['dev','ino'].every(k => match(entry[k],/^(?:0|[1-9][0-9]*)$/)) && match(entry.mode,/^[0-7]{4}$/) &&
      (path !== RUNTIME || entry.mode === '0700'), 'path evidence');
  }
  requireMvp(Array.isArray(e.volumes) && e.volumes.length === 1, 'one named PG volume');
  const v = e.volumes[0];
  keys(v, 'name driver mountpoint destination rw labels');
  requireMvp(match(v.name,/^[A-Za-z0-9][A-Za-z0-9_.-]{1,127}$/) && v.driver === 'local' &&
    typeof v.mountpoint === 'string' && isAbsolute(v.mountpoint) && realpathSync(v.mountpoint) === v.mountpoint &&
    v.destination === DATA && v.rw === true && equal(v.labels,labels), 'volume evidence');
  return e;
}
function command(exe: string, args: string[], timeout = 10000, raw = false) {
  // No shell, no CLI or inherited environment overrides.
  try { const out = execFileSync(exe,args,{encoding:'utf8',timeout,maxBuffer:1024*1024,
    stdio:['ignore','pipe','pipe']}); return raw ? out : out.trim(); }
  catch { throw Error('MVP029: read-only command/helper failed or timed out'); }
}
function one(...args: string[]) {
  const rows = strictJson(command('docker',args));
  requireMvp(Array.isArray(rows) && rows.length === 1 && record(rows[0]), 'Docker inspect cardinality');
  return rows[0];
}
function observePath(e: any, socket: boolean) {
  requireMvp(realpathSync(e.path) === e.path,'socket/runtime symlink');
  const st = lstatSync(e.path,{bigint:true});
  const mode = Number(st.mode & 0o7777n);
  requireMvp((socket ? st.isSocket() : st.isDirectory()) &&
    equal({path:e.path,dev:String(st.dev),ino:String(st.ino),uid:Number(st.uid),mode:mode.toString(8).padStart(4,'0')},e),
    'socket/runtime identity drift');
  const bits = (n: number) => [4,2,1].map((b,i)=>n & b ? 'rwx'[i] : '-').join('');
  const expected = ['user::'+bits((mode>>6)&7),'group::'+bits((mode>>3)&7),'other::'+bits(mode&7)].sort();
  const actual = command('getfacl',['-cpn','--',e.path]).split('\n').map(s=>s.trim()).filter(Boolean).sort();
  requireMvp(equal(actual,expected) && equal(statIdentity(st),statIdentity(lstatSync(e.path,{bigint:true}))),
    'unexpected ACL or socket/runtime drift');
}
function daemon(e: any) {
  const root = '/proc/'+e.daemon_pid;
  const start = () => {
    const raw = readFileSync(root+'/stat','utf8'), end = raw.lastIndexOf(')');
    requireMvp(raw.split(' ',1)[0] === String(e.daemon_pid) && end > 0,'daemon PID');
    return raw.slice(end+2).trim().split(/\s+/)[19];
  };
  requireMvp(start() === e.daemon_starttime,'daemon PID reused');
  const uids = readFileSync(root+'/status','utf8').split('\n').filter(l=>l.startsWith('Uid:'))
    .map(l=>l.trim().split(/\s+/).slice(1));
  requireMvp(equal(uids,[['1001','1001','1001','1001']]) && lstatSync(root).uid===UID &&
    readFileSync(root+'/comm','utf8').trim()==='dockerd','daemon owner/process');
  const info = strictJson(command('docker',['info','--format','{{json .}}']));
  requireMvp(info.ID===e.daemon_id && info.DockerRootDir===ROOTDIR && Array.isArray(info.SecurityOptions) &&
    info.SecurityOptions.includes('name=rootless') && start()===e.daemon_starttime,'daemon identity drift');
}
function liveHost(e: any) {
  observePath(e.runtime_dir,false); observePath(e.socket,true);
  requireMvp(command('docker',['context','show'])==='default','context mismatch');
  const ctx=one('context','inspect','default');
  requireMvp(ctx.Name==='default' && ctx.Endpoints.docker.Host===HOST,'configured/effective endpoint disagreement');
  daemon(e);
}
function liveContainer(e: any) {
  const item=one('inspect','--type','container',e.container_id), h=item.HostConfig, labels=item.Config.Labels;
  const empty=(v:any)=>v===null || v===undefined || (Array.isArray(v)&&v.length===0) ||
    (record(v)&&Object.keys(v).length===0);
  requireMvp(item.Id===e.container_id && item.Image===e.image_id && item.State.Running===true && record(labels) &&
    Object.entries(e.labels).every(([k,v])=>labels[k]===v) && h.NetworkMode==='none' && h.Privileged===false &&
    h.PublishAllPorts===false && empty(h.PortBindings) && empty(h.Binds) &&
    ['VolumesFrom','Tmpfs','Devices','DeviceRequests','CapAdd'].every(k=>empty(h[k])) &&
    ['PidMode','IpcMode','UTSMode','UsernsMode'].every(k=>h[k]!=='host') &&
    record(item.NetworkSettings.Networks) && equal(Object.keys(item.NetworkSettings.Networks),['none']) &&
    Object.values(item.NetworkSettings.Ports ?? {}).every(v=>v===null),'container isolation drift');
  const image=one('image','inspect',e.image_id);
  requireMvp(image.Id===e.image_id && Array.isArray(image.RepoDigests) && image.RepoDigests.includes(e.image_digest) &&
    record(image.Config.Volumes) && equal(Object.keys(image.Config.Volumes),[DATA]),'image/destination drift');
  const v=e.volumes[0], mounts=item.Mounts;
  requireMvp(realpathSync(v.mountpoint)===v.mountpoint && Array.isArray(mounts) && mounts.length===1,'volume mount count/path');
  const m=mounts[0];
  requireMvp(m.Type==='volume' && m.Name===v.name && m.Driver==='local' && m.Source===v.mountpoint &&
    m.Destination===DATA && m.RW===true,'volume mapping drift');
  const vol=one('volume','inspect',v.name);
  requireMvp(vol.Name===v.name && vol.Driver==='local' && vol.Scope==='local' && vol.Mountpoint===v.mountpoint &&
    equal(vol.Labels,v.labels) && (vol.Options===null || equal(vol.Options,{})),'volume identity drift');
}
function isolatedContainer() {
  const env=process.env;
  requireMvp(process.platform==='linux' && process.getuid?.()===UID && process.geteuid?.()===UID &&
    userInfo().username==='ci-runner' && env.GITHUB_ACTIONS==='true' && env.RUNNER_NAME==='home-ci-01' &&
    env.RUNNER_ENVIRONMENT==='self-hosted' && env.RUNNER_OS==='Linux' && env.EDX_MVP_ISOLATED==='1' &&
    env.DOCKER_HOST===HOST && !overrides.some(k=>env[k]),'home rootless Actions required');
  requireMvp(match(env.GITHUB_RUN_ID,/^[1-9][0-9]*$/) && match(env.GITHUB_RUN_ATTEMPT,/^[1-9][0-9]*$/) &&
    match(env.GITHUB_JOB,/^[A-Za-z0-9_-]+$/) && env.GITHUB_REPOSITORY==='AREN-876/max-editorial-engine','job identity');
  const e=validateEvidence(privateJson(env.EDX_MVP_EVIDENCE_FILE,env.EDX_MVP_EVIDENCE_SHA256));
  // Refuse an unpinned or dirty D checkout before the first database command.
  checkedDacSource();
  requireMvp(e.container_id===env.EDX_MVP_CONTAINER && e.container_id===env.EDX_MVP_CONTAINER_ID,'full container ID required');
  // Full attestation contents, age and authorization remain D-owned.
  const a=privateJson(env.EDX_MVP_HOST_ATTESTATION_FILE,e.host_attestation_sha256);
  requireMvp(record(a) && a.schema_version===1,'host attestation envelope');
  liveHost(e); liveContainer(e); liveHost(e);
  requireMvp(sql(e.container_id,DB,"SELECT current_setting('server_version_num')::int BETWEEN 170000 AND 179999")==='t',
    'PostgreSQL 17 required');
  return e;
}

// D owns the probe, image pin, gate, cleanup and its transitive Python code.
// Only fixed reviewed paths in D's exact checkout, no arbitrary executable.
const DAC_PATH='tests/integration/mvp029/dac_probe.py';
function checkedDacSource() {
  const root=process.env.EDX_MVP_D_ROOT, digest=process.env.EDX_MVP_DAC_SHA256;
  requireMvp(typeof root==='string' && isAbsolute(root) && realpathSync(root)===root && match(digest,hex),
    'D checkout/helper pin');
  const git=(...args:string[])=>command('git',['-C',root,...args]);
  requireMvp(git('rev-parse','--show-toplevel')===root,'D checkout identity');
  const head=git('rev-parse','HEAD');
  requireMvp(match(head,/^[0-9a-f]{40}$/),'D checkout head');
  const files=[DAC_PATH,'tests/integration/mvp029/contract.py','tests/integration/mvp029/rootless_guard.py',
    'tests/integration/mvp029/qualification_gate.json','tests/integration/mvp029/manifest.json'];
  for (const rel of files) {
    const path=join(root,rel), st=lstatSync(path);
    requireMvp(realpathSync(path)===path && st.isFile() && !st.isSymbolicLink(),'D source path');
    const raw=readFileSync(path);
    const blob=createHash('sha1').update('blob '+raw.length+'\0').update(raw).digest('hex');
    requireMvp(git('rev-parse',head+':'+rel)===blob,'D source differs from checkout');
    if(rel===DAC_PATH) requireMvp(sha(raw)===digest,'DAC helper SHA256 mismatch');
  }
  requireMvp(git('rev-parse','HEAD')===head &&
    git('status','--porcelain','--untracked-files=all','--','tests/integration/mvp029')==='', 'D checkout changed');
  return {root,head,helper:join(root,DAC_PATH),digest};
}
function relayIdentity(root:string) {
  requireMvp(isAbsolute(root) && realpathSync(root)===root && !/[,\n]/.test(root),'DAC relay root');
  const dir=lstatSync(root,{bigint:true}), sock=lstatSync(join(root,'.s.PGSQL.5432'),{bigint:true});
  requireMvp(dir.isDirectory() && dir.uid===1001n && (dir.mode&0o7777n)===0o700n &&
    sock.isSocket() && sock.uid===1001n && sock.nlink===1n && (sock.mode&0o7777n)===0o600n,'DAC private relay');
  return [dir.dev,dir.ino,sock.dev,sock.ino].map(String);
}
function verifyDacOutput(output:string,e:any) {
  const lines=output.replace(/\r?\n$/, '').split(/\r?\n/);
  requireMvp(lines.length===2 && lines[1]==='EDITORIAL_MVP029_DAC_DENIAL_OK','DAC marker/output');
  const result=strictJson(lines[0],true);
  keys(result,'schema_version status cleanup_verified run_nonce probe_container_id');
  requireMvp(result.schema_version===1 && result.status==='EACCES' && result.cleanup_verified===true &&
    result.run_nonce===e.run_nonce && match(result.probe_container_id,hex) && result.probe_container_id!==e.container_id,
    'DAC denial/cleanup proof');
}
function probeDac(e:any,root:string) {
  const before=relayIdentity(root), src=checkedDacSource();
  const evidenceFile=process.env.EDX_MVP_EVIDENCE_FILE;
  requireMvp(equal(validateEvidence(privateJson(evidenceFile,process.env.EDX_MVP_EVIDENCE_SHA256)),e),
    'DAC evidence changed');
  // Fixed argv. D helper independently enforces reviewed gate and actual
  // host/PG identity, distinct mapped UID, EACCES, exact owned teardown.
  // Timeout or unknown result is HOLD; D reconciles its exact probe ID.
  const output=command('python3',['-I',src.helper,'--evidence-file',evidenceFile!,'--relay-root',root],120000,true);
  verifyDacOutput(output,e);
  requireMvp(equal(relayIdentity(root),before) && equal(checkedDacSource(),src),'DAC source/relay identity drift');
}
function inside(parent: string, path: string) {
  const rel = relative(parent, path);
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}
async function handoff() {
  const file = process.env.EDX_MVP_RELEASE_HANDOFF;
  const uid = process.getuid?.();
  requireMvp(uid !== undefined && uid !== 0 && file && isAbsolute(file), 'owned handoff required');
  const st = await lstat(file);
  const roots = await Promise.all([tmpdir(), process.env.RUNNER_TEMP || tmpdir()].map(p => realpath(p)));
  requireMvp(await realpath(file) === file && roots.some(p => inside(p, file)) && st.isFile() &&
    !st.isSymbolicLink() && st.uid === uid && st.nlink === 1 && (st.mode & 0o7777) === 0o600 &&
    st.size > 0 && st.size <= 65536, 'handoff file not isolated');
  const parent = await lstat(dirname(file));
  requireMvp(parent.isDirectory() && !parent.isSymbolicLink() && parent.uid === uid &&
    (parent.mode & 0o7777) === 0o700, 'handoff parent not private');
  const h = JSON.parse(readFileSync(file, 'utf8'));
  requireMvp(h && Object.keys(h).sort().join(',') ===
    'native_pin,private_root,profile_sha256,receipt,scope,source_post_id,state,task_id', 'handoff schema');
  requireMvp(int64(h.task_id) && /^[0-9a-f]{32}$/.test(h.source_post_id) && hex.test(h.profile_sha256) &&
    int64(h.scope?.channel_id), 'handoff identity');
  expect(h.scope).toEqual({ org_id: ORG, integration_id: CHANNEL, campaign_id: CAMPAIGN,
    channel_id: h.scope.channel_id, profile_ref: 'review-ci@v77', is_test: true, image_mode: 'automatic' });
  expect(h.state).toMatchObject({ final_approved: true, rejected: false, text_status: 'approved',
    image_mode: 'automatic', image_compatible: true, image_intent: null, text_request_id: null,
    publishable: false, dispatch_authorized: false, binding: { org_id: ORG, task_id: h.task_id,
      post_id: h.source_post_id, profile_ref: 'review-ci@v77', integration_id: CHANNEL, is_test: true } });
  requireMvp(int64(h.state.seq) && uuid.test(h.native_pin?.plan_id) &&
    uuid.test(h.native_pin?.native_file_id) && hex.test(h.native_pin?.asset_sha256), 'handoff native pin');
  expect(h.receipt).toMatchObject({ status: 'recorded', file_id: h.native_pin.native_file_id,
    publishable: false, dispatch_authorized: false });
  requireMvp(typeof h.private_root === 'string' && isAbsolute(h.private_root) &&
    await realpath(h.private_root) === h.private_root && roots.some(p => inside(p, h.private_root)),
    'private root not runner-owned');
  return h;
}

// Transport only: D's network-none PG namespace stays unchanged.
// No host TCP listener, published port, bind mount or auth-rule change.
// Trust applies ONLY inside the disposable container. The host boundary is
// the runner-owned 0700 directory and 0600 Unix-domain socket (same UID and
// privileged administrator remain trusted, as for the private JPEG store).
function remoteNcCount(container: string) {
  const count = docker('exec', container, 'sh', '-ec',
    'command -v nc >/dev/null; n=0; for f in /proc/[0-9]*/comm; do ' +
    'if read -r name 2>/dev/null < "$f"; then case "$name" in ' +
    'nc|netcat|nc.openbsd|nc.traditional) n=$((n+1));; esac; fi; done; printf "%s\n" "$n"');
  requireMvp(/^[0-9]+$/.test(count), 'nc process inventory');
  return Number(count);
}
async function relay(container: string) {
  const uid = process.getuid?.();
  requireMvp(uid !== undefined && uid !== 0, 'non-root relay owner required');
  // D must have independently verified its fresh container/ephemeral mounts
  // and actual home runner context. Refuse an absent nc or a stale relay.
  requireMvp(remoteNcCount(container) === 0, 'nc missing or pre-existing remote relay');
  const root = await mkdtemp(join(await realpath(tmpdir()), 'mvp029-pg-'));
  const rootIdentity = await lstat(root);
  const socketPath = join(root, '.s.PGSQL.5432');
  const sockets = new Set<Socket>(), children = new Set<ChildProcessWithoutNullStreams>();
  let closing = false, listenerFailed = false;
  const server = createServer(socket => {
    if (closing || sockets.size >= 4) { socket.destroy(); return; }
    sockets.add(socket);
    const child = spawn('docker', ['exec', '-i', container, 'nc', '127.0.0.1', '5432'],
      { stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    child.stderr.resume(); // no PG/driver diagnostics or bytes in logs
    const destroy = () => { socket.destroy(); child.stdin.end(); };
    socket.on('error', destroy);
    socket.setTimeout(120000, destroy);
    socket.on('close', () => { sockets.delete(socket); child.stdin.end(); });
    child.on('error', destroy);
    child.stdin.on('error', () => socket.destroy());
    child.stdout.on('error', destroy);
    child.on('close', () => { children.delete(child); socket.destroy(); });
    socket.pipe(child.stdin); child.stdout.pipe(socket);
  });
  server.on('error', () => { listenerFailed = true; });
  async function assertRoot() {
    const st = await lstat(root);
    requireMvp(await realpath(root) === root && st.isDirectory() && !st.isSymbolicLink() &&
      st.uid === uid && (st.mode & 0o7777) === 0o700 &&
      st.dev === rootIdentity.dev && st.ino === rootIdentity.ino, 'private relay directory');
  }
  async function assertSocket() {
    await assertRoot();
    const st = await lstat(socketPath);
    requireMvp(server.listening && !listenerFailed && server.address() === socketPath &&
      st.isSocket() && !st.isSymbolicLink() && st.uid === uid && st.nlink === 1 &&
      (st.mode & 0o7777) === 0o600, 'private relay socket');
  }
  async function close() {
    closing = true;
    const exited = Promise.all([...children].map(child =>
      new Promise<void>(resolve => { child.once('close', () => resolve()); })));
    for (const socket of sockets) socket.destroy();
    for (const child of children) child.stdin.end();
    const listenerClosed = server.listening ? new Promise<boolean>(resolve =>
      server.close(err => resolve(!err))) : Promise.resolve(true);
    try {
      // Let EOF close nc first; killing only the local Docker CLI does not
      // prove the remote process stopped. On timeout verify remotely, never
      // signal an unknown/reused container PID or retry a DB operation.
      if (!await Promise.race([exited.then(() => true), sleep(1500, false, { ref: false })]))
        for (const child of children) child.kill();
      const stopped = await Promise.race([
        Promise.all([exited, listenerClosed]).then(([, ok]) => ok),
        sleep(5000, false, { ref: false }),
      ]);
      requireMvp(stopped && !server.listening && sockets.size === 0 && children.size === 0,
        'local relay cleanup');
      const deadline = Date.now() + 5000;
      let remote = remoteNcCount(container);
      while (remote !== 0 && Date.now() < deadline) {
        await sleep(100);
        remote = remoteNcCount(container);
      }
      requireMvp(remote === 0 && !listenerFailed, 'remote relay cleanup or listener failure');
    } finally {
      // Node unlinks its Unix socket on close. rmdir must fail if anything
      // remains; do not recursively remove a substituted directory.
      await assertRoot();
      await rmdir(root);
      const absent = await lstat(socketPath).then(() => false, (err: NodeJS.ErrnoException) => err.code === 'ENOENT');
      requireMvp(absent, 'leftover relay socket');
    }
  }
  try {
    await assertRoot();
    requireMvp(Buffer.byteLength(socketPath) < 108, 'Unix socket path too long');
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ path: socketPath, readableAll: false, writableAll: false }, () => {
        server.off('error', reject); resolve();
      });
    });
    await chmod(socketPath, 0o600);
    await assertSocket();
    // Prisma v6 uses a directory in the host QUERY parameter. The actual
    // pinned client must demonstrate connection via this relay, not fallback
    // TCP: assertActive + cluster/database identity precede every fixture write.
    const url = 'postgresql://postgres@localhost:5432/' + DB +
      '?host=' + encodeURIComponent(root) + '&sslmode=disable&connection_limit=1&connect_timeout=5';
    return { url, root, assertActive: async () => {
      await assertSocket();
      requireMvp(children.size > 0 && remoteNcCount(container) > 0, 'Prisma did not traverse private relay');
    }, close };
  } catch (error) {
    await close();
    throw error;
  }
}

describe.skipIf(!selected)('MVP029 same-task actual Postmill release and worker (fake MAX only)', () => {
  it('uses the existing final I receipt, authenticated native queue, one occurrence and real CAS', async () => {
    const rootlessEvidence = isolatedContainer();
    const container = rootlessEvidence.container_id as string;
    const h = await handoff();
    const pid = h.source_post_id as string, task = h.task_id as string;
    const channel = h.scope.channel_id as string;
    const identityQuery = "SELECT system_identifier::text||':'||(SELECT oid::text FROM pg_database WHERE datname=current_database()) AS identity FROM pg_control_system()";
    const identity = sql(container, DB, identityQuery);
    requireMvp(/^[0-9]+:[0-9]+$/.test(identity), 'cluster identity');
    const evidence = JSON.parse(sql(container, 'editorial',
      "SELECT json_build_object('state',core.review_snapshot(t.id),'digest',encode(p.content_hash,'hex')," +
      "'source_ok',core.rss_task_dispatch_guard(t.id) IS NULL AND core.image_live_source_allowed(t.id)) " +
      "FROM core.editorial_tasks t JOIN core.profile_revisions p USING(profile_ref) WHERE t.id=" + task +
      " AND t.channel_id=" + channel + " AND t.profile_ref='review-ci@v77'"));
    expect(evidence).toEqual({ state: h.state, digest: h.profile_sha256, source_ok: true });

    const transport = await relay(container);
    let db: import('@prisma/client').PrismaClient | undefined;
    let uploads: string | undefined;
    try {
      // Only this test process sees these synthetic flags/credentials.
      for (const name of ['REDIS_URL', 'STRIPE_PUBLISHABLE_KEY', 'PAYPAL_CLIENT_ID',
        'APPLE_IAP_BUNDLE_ID', 'GOOGLE_PLAY_PACKAGE_NAME']) vi.stubEnv(name, undefined);
      vi.stubEnv('DATABASE_URL', transport.url);
      vi.stubEnv('JWT_SECRET', 'mvp029-synthetic-jwt-key-only');
      vi.stubEnv('FRONTEND_URL', 'http://127.0.0.1');
      for (const flag of ['SESSION','RELEASE','LIVE_IMAGE_RELEASE','LIVE_IMAGE_IMPORT',
        'LIVE_IMAGE_REVIEW','LIVE_IMAGE_PREVIEW','LIVE_IMAGE_HUMAN'])
        vi.stubEnv('EDITORIAL_TEST_' + flag + '_ENABLED', 'true');
      vi.stubEnv('EDITORIAL_TEST_ORG_ID', ORG);
      vi.stubEnv('EDITORIAL_TEST_MAX_TARGET', TARGET);
      vi.stubEnv('EDITORIAL_TEST_MOCK_IMAGE_IMPORT_ENABLED', 'false');
      vi.stubEnv('EDITORIAL_TEST_LIVE_IMAGE_RELEASE_WORKER_ENABLED', '1');
      vi.stubEnv('STORYGO_GATEWAY_ENABLED', '1');
      vi.stubEnv('STORYGO_GATEWAY_BASE_URL', FAKE);
      vi.stubEnv('STORYGO_GATEWAY_SERVICE_KEY', 'mvp029-synthetic-gateway-key-32chars');
      vi.stubEnv('STORYGO_GATEWAY_ALLOWED_CHANNELS', CHAT);
      vi.stubGlobal('fetch', async () => { throw Error('MVP unexpected global fetch'); });
      boundary.events.length = 0; boundary.signed = 0;

      const { PrismaClient } = await import('@prisma/client');
      const { PostsRepository } = await import('./posts.repository');
      const { PostsService } = await import('./posts.service');
      const { RolesRepository } = await import('../roles/roles.repository');
      const { RolesService } = await import('../roles/roles.service');
      const { RbacSeeder } = await import('../../seeds/rbac-seeder');
      const { AuditRepository } = await import('../audit/audit.repository');
      const { AuditService } = await import('../audit/audit.service');
      const { IntegrationRepository } = await import('../integrations/integration.repository');
      const { IntegrationService } = await import('../integrations/integration.service');
      const { EditorialPrivateImageStore } = await import('./editorial-private-image');
      const { EditorialLiveImageService } = await import('@postmill-ai/backend/services/editorial/editorial-live-image.service');
      const { EditorialReleaseService } = await import('@postmill-ai/backend/services/editorial/editorial-release.service');
      const { EditorialReleaseController } = await import('@postmill-ai/backend/api/routes/editorial-release.controller');
      const { OrgRbacGuard } = await import('@postmill-ai/backend/services/auth/rbac/org-rbac.guard');
      const { CsrfMiddleware } = await import('@postmill-ai/backend/services/auth/csrf.middleware');
      const { Reflector } = await import('@nestjs/core');
      const { PostActivity } = await import('@postmill-ai/nestjs-libraries/inngest/activities/post.activity');
      const { checkEditorialLivePreview } = await import('./editorial-signed-transport');
      const { MaxProvider } = await import('@postmill-ai/provider-max');
      const { setSocialFetchPorts } = await import('@postmill-ai/provider-kernel');
      const { maxStoryParts } = await import('@postmill-ai/provider-kernel/domains/max-story');
      const { v5: uuidv5 } = await import('uuid');
      db = new PrismaClient({ datasources: { db: { url: transport.url } } });
      const prisma = db;
      const cluster = await prisma.$queryRawUnsafe<Array<{identity: string}>>(identityQuery);
      expect(cluster).toEqual([{ identity }]); // verify exact container, before any write
      await transport.assertActive();
      probeDac(rootlessEvidence, transport.root);
      await transport.assertActive();
      const versions = await prisma.$queryRaw<Array<{n: bigint}>>`SELECT count(*) AS n FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`;
      expect(versions[0].n).toBe(61n);
      expect(await prisma.editorialRelease.count()).toBe(0);
      expect(await prisma.maxDeliveryOccurrence.count()).toBe(0);
      expect(await prisma.maxDeliveryAttempt.count()).toBe(0);
      expect(await prisma.post.count()).toBe(1);

      const source = await prisma.post.findUniqueOrThrow({ where: { id: pid } });
      expect(source).toMatchObject({ organizationId: ORG, integrationId: CHANNEL, campaignId: CAMPAIGN,
        editorialTaskId: task, editorialProfileRef: 'review-ci@v77', state: 'DRAFT' });
      const org = await prisma.organization.findUniqueOrThrow({ where: { id: ORG } });
      const integration = await prisma.integration.findUniqueOrThrow({ where: { id: CHANNEL } });
      expect(integration).toMatchObject({ organizationId: ORG, internalId: TARGET,
        providerIdentifier: 'max', providerVersion: 'v1', token: 'not-a-real-token', disabled: false });

      const port = { model: prisma, $queryRaw: prisma.$queryRaw.bind(prisma) } as any;
      const unused = Object.freeze({}) as never;
      const native = new PostsRepository(port, port, port, port, port, port, port, port, { model: prisma } as any);
      const roles = new RolesService(new RolesRepository(port, port, port, port),
        new AuditService(new AuditRepository(port)));
      const audit = new AuditService(new AuditRepository(port));
      const ctx = await native.readLiveImageContext(ORG, pid, task, TARGET) as any;
      expect(ctx).toMatchObject({ scope: h.scope, state: h.state, status: 'idle',
        publishable: false, dispatch_authorized: false,
        media: { file_id: h.native_pin.native_file_id, sha256: h.native_pin.asset_sha256,
          asset: { plan_id: h.native_pin.plan_id, sha256: h.native_pin.asset_sha256 } } });
      const view = await native.readEditorialHuman(ORG, pid, task, TARGET) as any;
      expect(view.review).toMatchObject({ status: 'idle', last_confirmed_state: h.state });
      expect(view.review_acknowledged).toBe(true);
      const wire = { orgId: ORG, requestKeyHex: 'a'.repeat(64), responseKeyHex: 'b'.repeat(64),
        allowLiveImageRead: true, allowLiveImageReview: true, allowLiveImagePreview: true };
      const request = { org_id: ORG, task_id: task, channel_id: channel, state: h.state };
      expect(await checkEditorialLivePreview(request, h.native_pin, wire)).toBe(true);
      expect(await checkEditorialLivePreview(request, { ...h.native_pin, native_file_id: randomUUID() }, wire)).toBe(false);

      uploads = await mkdtemp(join(tmpdir(), 'mvp029-empty-uploads-'));
      const originalOpen = EditorialPrivateImageStore.open.bind(EditorialPrivateImageStore);
      const store = await originalOpen(h.private_root, uploads);
      const privateBytes = await store.read(ctx.media.path, ctx.media.size_bytes);
      expect(sha(privateBytes)).toBe(h.native_pin.asset_sha256);
      // Actual secure open/read/decode remains active; only fixture root is injected.
      vi.spyOn(EditorialPrivateImageStore, 'open').mockImplementation(() => originalOpen(h.private_root, uploads!));

      // Test-only human membership, not prior editorial stage or occurrence data.
      // Migrate-deploy installs the tables, not runtime seed rows. On an empty
      // disposable DB use the existing canonical seeder, not invented grants.
      const roleCount = await prisma.appRole.count();
      const permissionCount = await prisma.permission.count();
      if (roleCount === 0 && permissionCount === 0) await new RbacSeeder(prisma as never).seed();
      const editor = await prisma.appRole.findFirstOrThrow({ where: { key: 'editor', isSystem: true, organizationId: null } });
      expect(await prisma.user.count({ where: { id: { in: [ACTOR, OUTSIDER] } } })).toBe(0);
      const actor = await prisma.user.create({ data: { id: ACTOR, email: 'mvp029-editor@example.invalid', providerName: 'LOCAL' } });
      const outsider = await prisma.user.create({ data: { id: OUTSIDER, email: 'mvp029-outsider@example.invalid', providerName: 'LOCAL' } });
      await prisma.userOrganization.create({ data: { userId: ACTOR, organizationId: ORG, roleId: editor.id } });
      expect((await roles.getEffectivePermissions(ORG, ACTOR))?.permissions).toContain('posts:manage');
      expect(await roles.getEffectivePermissions(ORG, OUTSIDER)).toBeNull();

      // Strict fake transport: no arbitrary URL, method, retry, or generic send.
      let publicationId = '', occurrenceId = '', workerSigned = 0;
      const uploadId = 'a8db6639-7ba0-42b7-8587-dd39d630c91b';
      const calls: string[] = [];
      const gateway = async (url: string, init: any) => {
        calls.push(url);
        expect(init.method).toBe('POST');
        expect(init.redirect).toBe('error');
        expect(new Headers(init.headers).get('authorization')).toBe('Bearer mvp029-synthetic-gateway-key-32chars');
        const journal = await prisma.maxDeliveryOccurrence.findUniqueOrThrow({ where: { id: occurrenceId } });
        expect(journal).toMatchObject({ postId: publicationId, state: 'STARTED', attempt: 1 });
        const attempt = await prisma.maxDeliveryAttempt.findUniqueOrThrow({
          where: { occurrenceId_number: { occurrenceId, number: 1 } } });
        const operationId = uuidv5('postmill:max:occurrence:' + occurrenceId, uuidv5.URL);
        expect(attempt.target).toMatchObject({ storygoOperationId: operationId, storyPhotoSha256: sha(privateBytes) });
        const reply = (data: unknown, status = 200) =>
          new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
        if (url === FAKE + '/gateway/v1/media' && calls.length === 1) {
          expect(boundary.signed - workerSigned).toBe(3);
          expect(Buffer.isBuffer(init.body) && init.body.includes(privateBytes)).toBe(true);
          expect(init.body.toString()).toContain('filename="story.jpg"');
          return reply({ upload_id: uploadId, sha256: sha(privateBytes), bytes: privateBytes.length,
            mime_type: 'image/jpeg', expires_at: Math.floor(Date.now() / 1000) + 600 }, 201);
        }
        requireMvp(url === FAKE + '/gateway/v1/publications' && calls.length === 2, 'unexpected fake MAX request');
        expect(boundary.signed - workerSigned).toBe(4);
        const post = await prisma.post.findUniqueOrThrow({ where: { id: publicationId } });
        const story = maxStoryParts(post.content, JSON.parse(post.settings!).continuationText);
        const body = JSON.parse(init.body);
        expect(Object.hasOwn(body, 'image') || Object.hasOwn(body, 'base64')).toBe(false);
        expect(JSON.stringify(body).includes(privateBytes.toString('base64'))).toBe(false);
        expect(body).toEqual({ type: 'story', channel_id: CHAT, external_post_id: publicationId,
          operation_id: operationId, revision: occurrenceId, title: story.title, parts: story.parts, upload_id: uploadId });
        expect(new Headers(init.headers).get('idempotency-key')).toBe(operationId);
        expect(JSON.stringify(body).includes('editorial-private:')).toBe(false);
        expect(JSON.stringify(body).includes(privateBytes.toString('base64'))).toBe(false);
        return reply({ operation_id: operationId, channel_id: CHAT, state: 'PUBLISHED',
          message_id: 'mid.synthetic-ci', error: null });
      };
      class BodyError extends Error {
        constructor(_a: string, _b: string, _c: unknown, message: string) { super(message); }
      }
      setSocialFetchPorts({ undiciFetch: gateway as any, safeFetch: gateway, ssrfSafeDispatcher: { synthetic: true },
        getVpnDispatcher: () => undefined, isSafePublicHttpsUrl: async url =>
          url === FAKE || url.startsWith(FAKE + '/'), BadBodyError: BodyError as any,
        RefreshTokenError: BodyError as any, timer: async () => undefined,
        sharp: () => { throw Error('MVP unexpected image transform'); },
        readOrFetch: async () => { throw Error('MVP unexpected media fetch'); } });
      const provider = new MaxProvider();
      const manager = { getSocialIntegrationUnchecked: () => provider,
        getSocialIntegration: async (id: string, ownerOrg: string, version: string) => {
          requireMvp(id === 'max' && ownerOrg === ORG && version === 'v1', 'provider scope');
          return provider;
        } };
      vi.spyOn(provider, 'post').mockImplementation(async () => { throw Error('MVP ordinary provider fallback'); });
      const integrations = new IntegrationService(new IntegrationRepository(port, port, port, port),
        unused, manager as never, unused, unused, unused, audit);
      const posts = new PostsService(native, unused, manager as never, integrations, unused, unused,
        unused, unused, unused, unused, unused, audit, unused);
      const images = new EditorialLiveImageService(native, unused);
      const release = new EditorialReleaseService(native, posts, roles, audit,
        { enabled: true, testOrgId: ORG, targetInternalId: TARGET }, images);
      const controller = new EditorialReleaseController(release);
      const guard = new OrgRbacGuard(new Reflector(), roles, audit);
      const csrf = new CsrfMiddleware();
      const req = (user: typeof actor, headers: Record<string, string> = { 'x-csrf-token': 'mvp029-csrf' }) => ({
        user, org, authSource: 'cookie', method: 'POST', path: '/editorial/release',
        cookies: { auth: 'mvp029-synthetic-session', csrf_token: 'mvp029-csrf' }, headers,
      });
      const canRelease = (request: ReturnType<typeof req>) => guard.canActivate({
        switchToHttp: () => ({ getRequest: () => request }),
        getHandler: () => EditorialReleaseController.prototype.release,
        getClass: () => EditorialReleaseController,
      } as never);
      const csrfNext = vi.fn(), csrfStatus = vi.fn();
      const deniedResponse = { status: (status: number) => { csrfStatus(status); return { json: () => undefined }; } };
      csrf.use(req(actor, {}) as never, deniedResponse as never, csrfNext);
      expect(csrfStatus).toHaveBeenCalledExactlyOnceWith(403);
      expect(csrfNext).not.toHaveBeenCalled();
      csrf.use(req(actor) as never, deniedResponse as never, csrfNext);
      expect(csrfNext).toHaveBeenCalledTimes(1);
      await expect(canRelease(req(outsider))).rejects.toMatchObject({ status: 403 });
      expect(await canRelease(req(actor))).toBe(true);

      // Real grid lookup and SQL clock. Do not fast-forward or rewrite dates.
      const scheduled = new Date(Math.ceil((Date.now() + 25000) / 60000) * 60000);
      await prisma.integration.update({ where: { id: CHANNEL }, data: {
        postingTimes: JSON.stringify([{ time: scheduled.getUTCHours() * 60 + scheduled.getUTCMinutes() }]),
      } });
      const preview = await controller.preview(req(actor) as never, org, actor, pid, task);
      expect(preview).toMatchObject({ ready: true, allowed_actions: ['queue'],
        next_slot: { integrationId: CHANNEL, publishAt: scheduled.toISOString() } });
      const command = { command_id: randomUUID(), action: 'queue', publish_at: scheduled.toISOString() };
      expect(() => controller.release(req(actor, { authorization: 'Bearer not-a-real-key' }) as never,
        org, actor, pid, task, command)).toThrow();
      await expect(controller.release(req(outsider) as never, org, outsider, pid, task, command))
        .rejects.toMatchObject({ status: 403 });
      await expect(controller.release(req(actor) as never, org, actor, pid, task,
        { command_id: randomUUID(), action: 'publish_now', publish_at: null })).rejects.toMatchObject({ status: 400 });
      expect(await prisma.editorialRelease.count()).toBe(0);
      expect(boundary.events).toEqual([]);

      const accepted = await controller.release(req(actor) as never, org, actor, pid, task, command);
      expect(accepted).toMatchObject({ created: true, status: 'native_dispatch_requested', source_post_id: pid,
        mode: 'queue', publish_at: scheduled.toISOString(), max_delivery_confirmed: false });
      publicationId = accepted.publication_post_id;
      expect(publicationId).toMatch(/^[a-f0-9]{32}$/);
      expect(publicationId).not.toBe(pid);
      const recorded = await prisma.editorialRelease.findUniqueOrThrow({ where: { sourcePostId: pid } });
      expect(recorded).toMatchObject({ publicationPostId: publicationId, commandId: command.command_id,
        actorId: ACTOR, mode: 'queue', confirmedSeq: h.state.seq, publishAt: scheduled });
      const events = boundary.events.filter(x => x.name === 'post/publish');
      expect(events).toHaveLength(1);
      occurrenceId = events[0].data.maxOccurrenceId;
      expect(occurrenceId).toMatch(/^max_[a-f0-9]{64}$/);
      expect(events[0].data).toMatchObject({ postId: publicationId, organizationId: ORG, maxDeliveryAttempt: 1 });
      expect(await prisma.maxDeliveryOccurrence.count()).toBe(1);
      expect(await prisma.maxDeliveryAttempt.count()).toBe(0);
      expect(calls).toEqual([]);
      const replay = await controller.release(req(actor) as never, org, actor, pid, task, command);
      expect(replay).toMatchObject({ created: false, status: 'already_recorded', publication_post_id: publicationId });
      expect(boundary.events.filter(x => x.name === 'post/publish')).toHaveLength(1);
      expect(await prisma.editorialRelease.count()).toBe(1);

      const activity = new PostActivity(posts, unused, manager as never, integrations, unused,
        unused, unused, { getVpnSelectionForIntegration: async () => null } as never,
        unused, unused, unused, native);
      const pub = await prisma.post.findUniqueOrThrow({ where: { id: publicationId }, include: { integration: true } });
      expect(pub).toMatchObject({ state: 'QUEUE', editorialTaskId: null, editorialProfileRef: null,
        image: '[]', publishDate: scheduled, integrationId: CHANNEL });
      // Existing worker flag denial must not touch the native journal or fake MAX.
      vi.stubEnv('EDITORIAL_TEST_LIVE_IMAGE_RELEASE_WORKER_ENABLED', '0');
      await expect(activity.postSocial(pub.integration, [pub], occurrenceId, 1)).rejects.toThrow();
      vi.stubEnv('EDITORIAL_TEST_LIVE_IMAGE_RELEASE_WORKER_ENABLED', '1');
      expect(await prisma.maxDeliveryAttempt.count()).toBe(0);
      expect(calls).toEqual([]);
      const remaining = scheduled.getTime() - Date.now();
      requireMvp(remaining <= 90000, 'unexpected schedule wait');
      if (remaining > 0) await sleep(remaining + 1000);
      const due = await prisma.$queryRaw<Array<{due: boolean}>>`SELECT clock_timestamp() >= ${scheduled}::timestamptz AS due`;
      expect(due[0].due).toBe(true);
      const plan = await posts.planMaxOccurrence(publicationId, ORG, occurrenceId);
      expect(plan).toMatchObject({ current: { id: occurrenceId, state: 'READY', attempt: 0 },
        next: null, deferred: false });
      workerSigned = boundary.signed;
      const result = await activity.postSocial(pub.integration, [pub], occurrenceId, 1);
      expect(result).toEqual([{ id: publicationId, postId: 'mid.synthetic-ci', releaseURL: '', status: 'completed' }]);
      expect(calls).toEqual([FAKE + '/gateway/v1/media', FAKE + '/gateway/v1/publications']);
      expect(boundary.signed - workerSigned).toBe(4);
      expect(provider.post).not.toHaveBeenCalled();
      expect(await prisma.maxDeliveryOccurrence.findUniqueOrThrow({ where: { id: occurrenceId } }))
        .toMatchObject({ state: 'CONFIRMED', attempt: 1, receipt: result[0] });
      expect(await prisma.maxDeliveryAttempt.count({ where: { occurrenceId } })).toBe(1);
      expect(await prisma.post.findUniqueOrThrow({ where: { id: publicationId } }))
        .toMatchObject({ state: 'PUBLISHED', releaseId: 'mid.synthetic-ci' });
      expect(await prisma.post.findUniqueOrThrow({ where: { id: pid } })).toEqual(source);
      const repeated = await activity.postSocial(pub.integration, [pub], occurrenceId, 1).then(
        value => ({ value }), error => ({ error }));
      // A refused fresh snapshot throws the native non-retryable error;
      // a known not_claimed disposition returns []. Neither grants a send.
      if ('error' in repeated) expect(repeated.error).toMatchObject({ name: 'BadBodyError',
        message: 'Editorial live release requires operator review' });
      else expect(repeated.value).toEqual([]);
      expect(calls).toHaveLength(2);
      expect(await prisma.maxDeliveryOccurrence.findUniqueOrThrow({ where: { id: occurrenceId } }))
        .toMatchObject({ state: 'CONFIRMED', attempt: 1, receipt: result[0] });
      expect(await prisma.maxDeliveryAttempt.count()).toBe(1);
      expect(await prisma.maxDeliveryOccurrence.count()).toBe(1);
      expect(await readdir(uploads)).toEqual([]);
      expect(sha(await store.read(ctx.media.path, ctx.media.size_bytes))).toBe(h.native_pin.asset_sha256);
    } finally {
      try { await db?.$disconnect(); }
      finally {
        try { await transport.close(); }
        finally {
          vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
          if (uploads) await rm(uploads, { recursive: true, force: true });
        }
      }
    }
    // A component marker only. D owns canonical 029 decision, restore and
    // negative variants in independent disposable databases.
    console.log('EDITORIAL_MVP029_POSTMILL_RELEASE_ROUTE_OK');
  }, 480000); // Proposed D outer budget 600s; DAC remains bounded to 120s.
});
