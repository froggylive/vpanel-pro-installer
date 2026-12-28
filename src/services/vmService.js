const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn, execSync, spawnSync } = require('child_process');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const config = require('../lib/config');
const { collections, getNextId, settings } = require('../lib/db');
const logger = require('../lib/logger');
const { logActivity } = require('./activityService');

const VM_DIR = config.vmDir;
const RUNNING_PREFIX = 'qemu-system';

function ensureDirs() {
  for (const d of [VM_DIR, config.uploads.backup]) {
    fs.mkdirSync(d, { recursive: true });
  }
}
ensureDirs();

function vmDir(vm) {
  return path.join(VM_DIR, String(vm.id));
}

function hasBin(bin) {
  return spawnSync('which', [bin], { stdio: 'ignore' }).status === 0;
}

function getOsList() {
  let raw = settings.get('vm.os_list');
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { raw = []; } }
  const list = Array.isArray(raw) ? raw : [];
  try {
    const templateService = require('./templateService');
    const cached = templateService.cache || templateService._cache;
    if (cached && Array.isArray(cached.templates)) {
      for (const t of cached.templates) {
        if (!list.find(x => x[0] === t.name)) list.push([t.name, t.group || 'template', String(t.vmid||''), t.link||'', 'root', 'root']);
      }
    }
  } catch (_) {}
  return list;
}

function parseForwards(str) {
  const out = [];
  if (!str) return out;
  for (const part of String(str).split(',')) {
    const m = part.trim().match(/^(\d+):(\d+)$/);
    if (m) out.push({ host: parseInt(m[1], 10), guest: parseInt(m[2], 10) });
  }
  return out;
}

function inUsePort(port) {
  try {
    execSync(`ss -tln | grep -q ':${port} '`, { stdio: 'ignore' });
    return true;
  } catch (_) {
    return false;
  }
}

async function allocPort() {
  const min = parseInt(settings.get('vm.auto_port_min') || config.autoPortMin, 10);
  const max = parseInt(settings.get('vm.auto_port_max') || config.autoPortMax, 10);
  const vms = await collections.vms.find({}, { projection: { ssh_port: 1 } }).toArray();
  const used = new Set(vms.map((r) => r.ssh_port));
  for (let p = min; p <= max; p++) {
    if (!used.has(p) && !inUsePort(p)) return p;
  }
  throw new Error(`No free port in range ${min}-${max}. All ports in use.`);
}

async function allocVncPort() {
  const min = parseInt(settings.get('vm.vnc_port_min') || config.autoVncPortMin, 10);
  const max = parseInt(settings.get('vm.vnc_port_max') || config.autoVncPortMax, 10);
  if (min <= 5900) throw new Error('VNC port range must start above 5900');
  const vms = await collections.vms.find({}, { projection: { vnc_port: 1 } }).toArray();
  const used = new Set(vms.map((r) => r.vnc_port));
  for (let p = min; p <= max; p++) {
    if (!used.has(p) && !inUsePort(p)) return p;
  }
  throw new Error(`No free VNC port in range ${min}-${max}. All ports in use.`);
}

async function allocAgentPort() {
  const min = parseInt(settings.get('vm.agent_port_min') || config.autoAgentPortMin, 10);
  const max = parseInt(settings.get('vm.agent_port_max') || config.autoAgentPortMax, 10);
  const vms = await collections.vms.find({}, { projection: { agent_port: 1 } }).toArray();
  const used = new Set(vms.map((r) => r.agent_port));
  for (let p = min; p <= max; p++) {
    if (!used.has(p) && !inUsePort(p)) return p;
  }
  throw new Error(`No free agent port in range ${min}-${max}. All ports in use.`);
}

function genAgentToken() {
  return crypto.randomBytes(24).toString('hex');
}

async function ensureAgentPort(vm) {
  if (!vm.agent_port) {
    vm.agent_port = await allocAgentPort();
    await collections.vms.updateOne({ id: Number(vm.id) }, { $set: { agent_port: vm.agent_port, updated_at: now() } });
  }
  if (!vm.agent_token) {
    vm.agent_token = genAgentToken();
    await collections.vms.updateOne({ id: Number(vm.id) }, { $set: { agent_token: vm.agent_token, updated_at: now() } });
  }
  return vm;
}

async function ensureVncPort(vm) {
  if (vm.vnc_port) return vm.vnc_port;
  const port = await allocVncPort();
  await collections.vms.updateOne({ id: Number(vm.id) }, { $set: { vnc_port: port, updated_at: now() } });
  vm.vnc_port = port;
  return port;
}

function hasKvm() {
  if (process.env.NO_KVM === '1' || process.env.NOKVM === '1') return false;
  try {
    if (!fs.existsSync('/dev/kvm')) return false;
    fs.accessSync('/dev/kvm', fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch (_) {
    return false;
  }
}
function hasLxc() {
  try { execSync('which lxc-start >/dev/null 2>&1 && which lxc-info >/dev/null 2>&1'); return true; } catch (_) { return false; }
}

function buildQemuArgs(vm) {
  const dir = vmDir(vm);
  const img = vm.img_file || path.join(dir, 'disk.qcow2');
  const seed = vm.seed_file || path.join(dir, 'seed.iso');
  const fwds = parseForwards(vm.port_forwards);
  const virt = String(vm.virt || 'qemu').toLowerCase();
  const kvmAvailable = hasKvm();
  const wantKvm = virt === 'kvm';
  if (wantKvm && !kvmAvailable) throw new Error('KVM was selected but /dev/kvm is not available on this node. Use QEMU, or enable KVM on the host.');
  const accelMode = wantKvm ? 'kvm' : 'tcg';
  const configuredCpu = String(vm.cpu_model || '').trim();
  // TCG cannot efficiently emulate modern Intel features; use TCG-friendly Intel default.
  const cpuType = configuredCpu || (accelMode === 'kvm' ? 'host' : 'IvyBridge');
  const diskCache = String(vm.disk_cache || 'writeback').trim() || 'writeback';

  const args = [
    '-m', String(vm.memory),
    '-smp', `${vm.cpus},sockets=1,cores=${vm.cpus},threads=1`,
    '-cpu', cpuType,
    '-machine', `type=q35,accel=${accelMode}${kvmAvailable ? '' : ',usb=off'}`,
    '-global', 'isa-fdc.fdtypeA=none',
    '-drive', `file=${img},format=qcow2,if=none,id=drive0,cache=${diskCache},discard=unmap,aio=threads`,
    '-device', 'virtio-blk-pci,drive=drive0,bootindex=1',
    '-drive', `file=${seed},format=raw,if=none,id=seed0,cache=writeback,readonly=on`,
    '-device', 'virtio-blk-pci,drive=seed0',
    '-boot', 'order=c',
    '-device', 'virtio-net-pci,netdev=n0',
    '-netdev', `user,id=n0,hostfwd=tcp::${vm.ssh_port}-:22${vm.agent_port ? `,hostfwd=tcp::${vm.agent_port}-:9090` : ''}`,
    '-object', 'rng-random,filename=/dev/urandom,id=rng0',
    '-device', 'virtio-rng-pci,rng=rng0',
    '-rtc', 'base=utc,clock=host',
    '-device', 'virtio-balloon-pci',
  ];

  let ni = 1;
  for (const f of fwds) {
    args.push('-device', `virtio-net-pci,netdev=n${ni}`);
    args.push('-netdev', `user,id=n${ni},hostfwd=tcp::${f.host}-:${f.guest}`);
    ni++;
  }

  if (vm.vnc_port) {
    args.push('-vnc', `127.0.0.1:${vm.vnc_port - 5900}`);
    if (vm.gui_mode && process.env.DISPLAY) {
      args.push('-display', 'gtk');
    }
  } else if (vm.gui_mode && process.env.DISPLAY) {
    args.push('-display', 'gtk');
  } else {
    args.push('-display', 'none');
  }

  args.push(
    '-serial', `file:${path.join(dir, 'boot.log')}`,
    '-vga', 'virtio',
    '-pidfile', path.join(dir, 'qemu.pid'),
    '-daemonize',
  );

  return args;
}

function getBootLog(vm) {
  const dir = vmDir(vm);
  let content = '';
  const bootLog = path.join(dir, 'boot.log');
  const qemuLog = path.join(dir, 'qemu.log');
  if (fs.existsSync(bootLog)) {
    try {
      const data = fs.readFileSync(bootLog, 'utf8');
      if (data && data.trim()) content += data;
    } catch (_) {}
  }
  if (fs.existsSync(qemuLog)) {
    try {
      const qdata = fs.readFileSync(qemuLog, 'utf8');
      if (qdata && qdata.trim()) {
        content = (content ? content + '\n\n=== QEMU System Output ===\n' : '') + qdata;
      }
    } catch (_) {}
  }
  return content || '[Boot Log] No boot output recorded yet. Start the server to stream boot logs.';
}

function clearBootLog(vm) {
  const dir = vmDir(vm);
  const bootLog = path.join(dir, 'boot.log');
  const qemuLog = path.join(dir, 'qemu.log');
  try {
    if (fs.existsSync(bootLog)) fs.writeFileSync(bootLog, '', 'utf8');
    if (fs.existsSync(qemuLog)) fs.writeFileSync(qemuLog, '', 'utf8');
    return true;
  } catch (_) {
    return false;
  }
}

function pidOf(vm) {
  const file = path.join(vmDir(vm), 'qemu.pid');
  try {
    const pid = parseInt(fs.readFileSync(file, 'utf8').trim(), 10);
    if (pid > 0) return pid;
  } catch (_) {}
  return null;
}

const _lxcRunCache = new Map(); // id -> {at,val}
function isRunning(vm) {
  if (String(vm.virt||'qemu') === 'lxc' || String(vm.virt||'') === 'docker') {
    const id = Number(vm.id);
    const c = _lxcRunCache.get(id);
    if (c && (Date.now() - c.at) < 5000) return c.val;
    let val = false;
    try {
      const backend = lxcBackendFor(vm);
      if (backend === 'docker') {
        const out = runCmd(`docker inspect -f '{{.State.Running}}' ${lxcName(vm)}`, {timeout:5000});
        val = out === 'true';
      } else {
        const out = runCmd(`lxc-info -n ${lxcName(vm)} -sH`, {timeout:5000}).trim().toUpperCase();
        val = out === 'RUNNING';
      }
    } catch(_){}
    _lxcRunCache.set(id, { at: Date.now(), val });
    return val;
  }
  const pid = pidOf(vm);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (_) {
    return false;
  }
}

function statusOf(vm) {
  if (vm && vm.suspended) return 'suspended';
  return isRunning(vm) ? 'running' : 'stopped';
}

async function dbVms() {
  const vms = await collections.vms.find().toArray();
  if (!vms.length) return [];
  const userIds = [...new Set(vms.map((v) => v.owner_id))];
  const users = await collections.users.find({ id: { $in: userIds } }).toArray();
  const userMap = new Map(users.map((u) => [u.id, u]));
  return vms.map((v) => {
    const u = userMap.get(v.owner_id);
    return {
      ...v,
      owner_name: u ? (u.username || u.name) : 'Unknown',
      owner_username: u ? u.username : 'Unknown',
      owner_email: u ? u.email : '',
    };
  });
}

function serializeVm(row) {
  if (!row) return null;
  let forwards = [];
  try { forwards = JSON.parse(row.port_forwards || '[]'); } catch (_) {}
  const rawUuid = row.uuid || `vm-${String(row.id).padStart(8, '0')}`;
  const out = {
    ...row,
    virt: String(row.virt || 'qemu').toLowerCase(),
    uuid: rawUuid,
    uuidShort: rawUuid.slice(0, 8),
    port_forwards: forwards,
    gui_mode: !!row.gui_mode,
    start_on_boot: !!row.start_on_boot,
    suspended: !!row.suspended,
    status: statusOf(row),
    dir: vmDir(row),
  };
  delete out.agent_token;
  return out;
}

async function getVm(id) {
  if (!id) return null;
  const row = await collections.vms.findOne({ id: Number(id) });
  return serializeVm(row);
}

async function canAccess(user, vm, perm = null) {
  if (!vm || !user) return false;
  if (user.role === 'admin' || user.root_admin) return true;
  if (vm.owner_id === user.id) return true;
  const sub = await collections.subusers.findOne({ vm_id: Number(vm.id), user_id: Number(user.id) });
  if (!sub) return false;
  if (!perm) return true;
  let perms = [];
  try { perms = typeof sub.permissions === 'string' ? JSON.parse(sub.permissions) : (sub.permissions || []); } catch (_) {}
  return perms.includes(perm) || perms.includes('*');
}

async function setDbStatus(id, status) {
  await collections.vms.updateOne(
    { id: Number(id) },
    { $set: { status, updated_at: new Date().toISOString() } }
  );
}

function now() {
  return new Date().toISOString();
}

async function download(url, dest) {
  logger.info(`[vm] downloading ${url}`);
  return new Promise((resolve, reject) => {
    const tmp = dest + '.tmp';
    const child = spawn('wget', ['-q', '--show-progress', '-O', tmp, url], { stdio: 'inherit' });
    child.on('close', (code) => {
      if (code === 0) {
        fs.renameSync(tmp, dest);
        resolve(dest);
      } else {
        reject(new Error(`wget failed with code ${code}`));
      }
    });
    child.on('error', reject);
  });
}

function agentSeedPayload(vm) {
  const script = fs.readFileSync(path.join(config.root, 'scripts/vpanel-agent.py'), 'utf8');
  const unit = [
    '[Unit]',
    'Description=vPanel VM Agent',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    'ExecStart=/usr/local/bin/vpanel-agent',
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=multi-user.target',
  ].join('\n');
  const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
  return [
    `echo '${b64(script)}' | base64 -d > /usr/local/bin/vpanel-agent && chmod 755 /usr/local/bin/vpanel-agent`,
    `echo '${vm.agent_token}' > /etc/vpanel-agent.token && chmod 600 /etc/vpanel-agent.token`,
    `printf '%s' '${b64(unit)}' | base64 -d > /etc/systemd/system/vpanel-agent.service`,
    'systemctl daemon-reload || true',
    'systemctl enable --now vpanel-agent 2>/dev/null || (nohup /usr/local/bin/vpanel-agent >/var/log/vpanel-agent.log 2>&1 &) || true',
  ];
}

function writeSeed(vm) {
  const dir = vmDir(vm);
  const passHash = spawnSync('openssl', ['passwd', '-6', vm.password], { encoding: 'utf8' }).stdout.trim();
  fs.writeFileSync(
    path.join(dir, 'user-data'),
    `#cloud-config
output:
  all: '| tee -a /dev/ttyS0 /dev/console'
hostname: ${vm.hostname || vm.name}
ssh_pwauth: true
disable_root: false
users:
  - name: ${vm.username}
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    lock_passwd: false
    passwd: ${passHash}
chpasswd:
  list: |
    root:${vm.password}
    ${vm.username}:${vm.password}
  expire: false
package_update: true
write_files:
  - path: /etc/ssh/sshd_config.d/60-vpanel.conf
    owner: root:root
    permissions: '0644'
    content: |
      PermitRootLogin yes
      PasswordAuthentication yes
      KbdInteractiveAuthentication yes
runcmd:
  - sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config || true
  - sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config || true
  - sed -i 's/^KbdInteractiveAuthentication.*/KbdInteractiveAuthentication yes/' /etc/ssh/sshd_config || true
  - systemctl restart sshd 2>/dev/null || service ssh restart 2>/dev/null || true
${agentSeedPayload(vm).map((c) => '  - ' + c).join('\n')}
`
  );
  fs.writeFileSync(
    path.join(dir, 'meta-data'),
    `instance-id: iid-${vm.uuid || vm.name}\nlocal-hostname: ${vm.hostname || vm.name}\n`
  );
  const r = spawnSync('cloud-localds', [path.join(dir, 'seed.iso'), path.join(dir, 'user-data'), path.join(dir, 'meta-data')], { encoding: 'utf8' });
  if (r.status !== 0) {
    throw new Error(`cloud-localds failed: ${r.stderr || r.stdout}`);
  }
}

async function create({ user, data }) {
  const osList = getOsList();
  const osEntry = osList.find((o) => o[0] === data.os) || osList[0];
  const vmName = String(data.name || '').trim().replace(/\s+/g, '-');
  if (!vmName || !/^[a-zA-Z0-9_-]+$/.test(vmName)) {
    throw new Error('VM name can only contain letters, numbers, hyphens, underscores');
  }
  const exists = await collections.vms.findOne({ name: vmName, owner_id: user.id });
  if (exists) throw new Error(`VM "${vmName}" already exists`);

  const hostname = String(data.hostname || vmName).replace(/\s+/g, '-');
  const username = String(data.username || osEntry[4] || 'root').toLowerCase();
  const password = String(data.password || 'vpanel' + Math.random().toString(36).slice(2, 8));
  const diskSize = String(data.disk_size || settings.get('vm.default_disk') || '20G').toUpperCase();
  const memory = parseInt(data.memory || settings.get('vm.default_memory') || '2048', 10);
  const cpus = parseInt(data.cpus || settings.get('vm.default_cpus') || '2', 10);
  const sshPort = data.ssh_port ? parseInt(data.ssh_port, 10) : await allocPort();
  if (isNaN(sshPort) || sshPort < 23 || sshPort > 65535) throw new Error('Invalid SSH port');
  if (inUsePort(sshPort)) throw new Error(`Port ${sshPort} is already in use`);
  const vncPort = await allocVncPort();
  const agentPort = await allocAgentPort();
  const agentToken = genAgentToken();
  const guiMode = data.gui_mode === true || data.gui_mode === '1' || data.gui_mode === 'true';
  const forwards = Array.isArray(data.port_forwards) ? data.port_forwards : [];

  const id = await getNextId('vms');
  const dir = path.join(VM_DIR, String(id));
  fs.mkdirSync(dir, { recursive: true });

  const allowedCpuModels = new Set(['', 'host', 'qemu64', 'max', 'kvm64', 'Broadwell', 'Cascadelake-Server', 'EPYC', 'EPYC-Rome', 'EPYC-Milan', 'Haswell', 'IvyBridge', 'SandyBridge', 'Skylake-Server', 'Westmere']);
  const requestedCpu = String(data.cpu_model || '').trim();
  const cpuModel = allowedCpuModels.has(requestedCpu) ? requestedCpu : ''; // auto
  const allowedVirt = new Set(['kvm','qemu','lxc','docker']);
  const virt = allowedVirt.has(String(data.virt || 'qemu').toLowerCase()) ? String(data.virt || 'qemu').toLowerCase() : 'qemu';
  const vm = {
    id,
    uuid: uuidv4(),
    owner_id: user.id,
    name: vmName,
    os_type: osEntry[1] || '',
    codename: osEntry[2] || '',
    img_url: osEntry[3] || '',
    hostname,
    username,
    password,
    disk_size: diskSize,
    memory,
    cpus,
    cpu_model: cpuModel,
    virt,
    node_id: data.node_id ? Number(data.node_id) : null,
    node_name: data.node_name || null,
    ssh_port: sshPort,
    vnc_port: vncPort,
    agent_port: agentPort,
    agent_token: agentToken,
    gui_mode: guiMode ? 1 : 0,
    port_forwards: JSON.stringify(forwards),
    img_file: path.join(dir, 'disk.qcow2'),
    seed_file: path.join(dir, 'seed.iso'),
    start_on_boot: data.start_on_boot ? 1 : 0,
    startup_command: data.startup_command || '',
    status: 'stopped',
    notes: data.notes || '',
    created_at: now(),
    updated_at: now(),
  };

  await collections.vms.insertOne(vm);

  if (virt === 'lxc' || virt === 'docker') {
    // Container: no qcow2/seed image. Provisioned on start.
    try { fs.mkdirSync(path.join(dir, 'rootfs'), { recursive: true }); } catch(_){}
    const rtLabel = virt === 'docker' ? 'docker' : (hasNativeLxc() ? 'native-lxc' : (hasDocker() ? 'docker-fallback' : 'unavailable'));
    try { fs.appendFileSync(path.join(dir,'boot.log'), `[vPanel] ${virt.toUpperCase()} container created. It will be provisioned on first start (backend: ${rtLabel}).\r\n`, 'utf8'); } catch(_){}
    await setDbStatus(id, 'stopped');
    await logActivity({ user_id: user.id, vm_id: id, event: 'vm:create', details: { name: vmName, port: sshPort, virt } });
  } else {
    const img = vm.img_file;
    if (!fs.existsSync(img)) {
      if (data.upload_image && data.upload_image.originalname && data.upload_image.size) {
        fs.copyFileSync(data.upload_image.path, img);
        logger.info('[vm] using uploaded image');
        const info = spawnSync('qemu-img', ['info', '--output=json', img], { encoding: 'utf8' });
        let fmt = null;
        try { fmt = JSON.parse(info.stdout).format; } catch (_) {}
        if (fmt && fmt !== 'qcow2') {
          logger.info(`[vm] uploaded image format is ${fmt}; converting to qcow2`);
          const tmp = img + '.conv';
          const conv = spawnSync('qemu-img', ['convert', '-O', 'qcow2', img, tmp], { encoding: 'utf8' });
          if (conv.status !== 0) throw new Error('Failed to convert uploaded image: ' + (conv.stderr || ''));
          fs.unlinkSync(img);
          fs.renameSync(tmp, img);
        }
      } else {
        if (!hasBin('wget')) throw new Error('wget is required to download cloud images');
        const r = spawnSync('qemu-img', ['info', img], { encoding: 'utf8' });
        if (!fs.existsSync(img) || r.status !== 0) {
          logger.info(`[vm] downloading base image for ${osEntry[0]}`);
          await download(vm.img_url, img);
        }
      }
    }

    const resize = spawnSync('qemu-img', ['resize', img, diskSize], { encoding: 'utf8' });
    if (resize.status !== 0) {
      logger.warn('[vm] resize failed (image may be unformatted): ' + (resize.stderr || ''));
    }

    writeSeed(vm);
    await setDbStatus(id, 'stopped');
    await logActivity({ user_id: user.id, vm_id: id, event: 'vm:create', details: { name: vmName, port: sshPort } });
  }

  return getVm(id);
}

function lxcName(vm){ return `vp-lxc-${vm.id}`; }
let _lxcRuntimeCache = { at: 0, val: undefined };

function hasBin(bin){ try { execSync(`which ${bin} >/dev/null 2>&1`, {stdio:'ignore',timeout:3000}); return true; } catch { return false; } }
function runCmd(cmd, opts={}){
  return execSync(cmd, { encoding:'utf8', stdio:['ignore','pipe','pipe'], timeout: opts.timeout||120000, ...opts }).trim();
}

function hasDocker(){
  try { execSync('which docker >/dev/null 2>&1 && docker info >/dev/null 2>&1', {stdio:'ignore',timeout:5000}); return true; } catch { return false; }
}
function hasNativeLxc(){
  return hasBin('lxc-create') && hasBin('lxc-start') && hasBin('lxc-info') && hasBin('lxc-attach');
}
function lxcRuntime(){
  const now = Date.now();
  if (_lxcRuntimeCache.val !== undefined && (now - _lxcRuntimeCache.at) < 60000) return _lxcRuntimeCache.val;
  let val = null;
  // Prefer native LXC for real VPS provisioning; Docker is separate option
  if (hasNativeLxc()) val = 'lxc';
  else if (hasDocker()) val = 'docker';
  _lxcRuntimeCache = { at: now, val };
  return val;
}

function lxcBackendFor(vm){
  const virt = String(vm.virt||'qemu').toLowerCase();
  if (virt === 'docker') return 'docker';
  if (virt !== 'lxc') return lxcRuntime() || 'lxc';
  // legacy: if a docker container exists for this VM, keep using docker
  const name = lxcName(vm);
  try { if (hasDocker()) { runCmd(`docker inspect ${name} >/dev/null 2>&1`, {timeout:5000}); return 'docker'; } } catch(_){}
  if (hasNativeLxc()) return 'lxc';
  if (hasDocker()) return 'docker';
  return 'lxc';
}

function lxcOsMap(vm){
  const osType = String(vm.os_type||'ubuntu').toLowerCase();
  const code = String(vm.codename||'').toLowerCase();
  const name = String(vm.name||'').toLowerCase();
  // Map to lxc-download template (distro, release)
  if (osType.includes('debian') || code.includes('bookworm') || code.includes('bullseye') || code.includes('trixie')){
    if (code.includes('trixie') || code.includes('13')) return {distro:'debian', release:'trixie'};
    if (code.includes('bullseye') || code.includes('11')) return {distro:'debian', release:'bullseye'};
    return {distro:'debian', release:'bookworm'};
  }
  if (osType.includes('alpine')) return {distro:'alpine', release:'3.20'};
  if (osType.includes('fedora')) return {distro:'fedora', release:'41'};
  if (osType.includes('centos')) return {distro:'centos', release:'9-Stream'};
  if (osType.includes('alma')) return {distro:'almalinux', release:'9'};
  if (osType.includes('rocky')) return {distro:'rockylinux', release:'9'};
  if (osType.includes('oracle')) return {distro:'oracle', release:'9'};
  if (osType.includes('opensuse') || osType.includes('suse')) return {distro:'opensuse', release:'15.6'};
  if (osType.includes('arch')) return {distro:'archlinux', release:'current'};
  // ubuntu default
  if (code.includes('20.04') || code.includes('focal')) return {distro:'ubuntu', release:'focal'};
  if (code.includes('22.04') || code.includes('jammy')) return {distro:'ubuntu', release:'jammy'};
  return {distro:'ubuntu', release:'noble'};
}

function lxcDiskImgPath(vm){ return path.join(vmDir(vm), 'disk.img'); }
function lxcRootfsPath(vm){ return `/var/lib/lxc/${lxcName(vm)}/rootfs`; }

function lxcDiskSizeBytes(vm){
  const raw = String(vm.disk_size || '20G').toUpperCase().trim();
  const m = raw.match(/^([0-9]+)\s*([GM])$/);
  if (!m) return 20 * 1024 * 1024 * 1024;
  const n = parseInt(m[1],10);
  return m[2] === 'G' ? n*1024*1024*1024 : n*1024*1024;
}

function ensureLxcDisk(vm){
  const img = lxcDiskImgPath(vm);
  const rootfs = lxcRootfsPath(vm);
  fs.mkdirSync(rootfs, {recursive:true});
  if (!fs.existsSync(img)){
    const bytes = lxcDiskSizeBytes(vm);
    // sparse file
    runCmd(`truncate -s ${bytes} ${JSON.stringify(img)}`, {timeout:30000});
    runCmd(`mkfs.ext4 -F -m 0 ${JSON.stringify(img)}`, {timeout:120000});
  }
  // mount if not mounted
  try {
    const mounted = runCmd(`findmnt -n -o TARGET --target ${JSON.stringify(rootfs)}`, {timeout:5000});
    if (mounted.trim() === rootfs) return {img, rootfs, mounted:true};
  } catch(_){}
  runCmd(`mount -o loop ${JSON.stringify(img)} ${JSON.stringify(rootfs)}`, {timeout:30000});
  return {img, rootfs, mounted:true};
}

function unmountLxcDisk(vm){
  const rootfs = lxcRootfsPath(vm);
  try {
    const mounted = runCmd(`findmnt -n -o TARGET --target ${JSON.stringify(rootfs)}`, {timeout:5000});
    if (mounted.trim() === rootfs) runCmd(`umount ${JSON.stringify(rootfs)}`, {timeout:30000});
  } catch(_){}
}

function lxcConfigPath(name){ return `/var/lib/lxc/${name}/config`; }

function writeNativeLxcConfig(vm){
  const name = lxcName(vm);
  const dir = vmDir(vm);
  const rootfs = lxcRootfsPath(vm);
  const cfgPath = lxcConfigPath(name);
  const mem = Math.max(128, parseInt(vm.memory,10)||2048);
  const cpus = Math.max(1, parseInt(vm.cpus,10)||2);
  const swap = Math.max(0, parseInt(vm.swap,10)||0);
  const cpuStr = (typeof vm.cores === 'string' && vm.cores.trim()) ? vm.cores.trim() : `0-${Math.max(0,cpus-1)}`;
  const lines = [
    `lxc.include = /usr/share/lxc/config/common.conf`,
    `lxc.include = /usr/share/lxc/config/userns.conf`,
    `lxc.arch = linux64`,
    `lxc.rootfs.path = dir:${rootfs}`,
    `lxc.uts.name = ${String(vm.hostname||vm.name).replace(/[^a-zA-Z0-9.-]/g,'')}`,
    `lxc.apparmor.profile = unconfined`,
    `lxc.seccomp.profile =`,
    `lxc.cgroup2.memory.max = ${mem * 1024 * 1024}`,
    `lxc.cgroup2.memory.swap.max = ${swap * 1024 * 1024}`,
    `lxc.cgroup2.cpu.max = ${cpus * 100000} 100000`,
    `lxc.cgroup2.cpuset.cpus = ${cpuStr}`,
    `lxc.net.0.type = veth`,
    `lxc.net.0.link = lxcbr0`,
    `lxc.net.0.flags = up`,
    `lxc.net.0.hwaddr = 00:16:3e:${(vm.id%255).toString(16).padStart(2,'0')}:${((vm.id*7)%255).toString(16).padStart(2,'0')}:${((vm.id*13)%255).toString(16).padStart(2,'0')}`,
    `lxc.net.0.ipv4.address = 10.0.3.${100 + (Number(vm.id)%150)}/24`,
    `lxc.net.0.ipv4.gateway = 10.0.3.1`,
    `lxc.start.auto = 0`,
    `lxc.environment = PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
  ];
  // remove old include of userns.conf if not supported (harmless) - keep simple
  // write config
  fs.mkdirSync(path.dirname(cfgPath), {recursive:true});
  fs.writeFileSync(cfgPath, lines.join('\n') + '\n');
  return cfgPath;
}
function dockerImageForVm(vm){
  const osType = String(vm.os_type||'ubuntu').toLowerCase();
  if (osType.includes('alpine')) return 'alpine:3.20';
  if (osType.includes('debian')) return 'debian:12';
  if (osType.includes('rocky')) return 'rockylinux:9';
  if (osType.includes('alma')) return 'almalinux:9';
  if (osType.includes('fedora')) return 'fedora:41';
  if (osType.includes('centos')) return 'centos:stream9';
  if (osType.includes('arch')) return 'archlinux:latest';
  return 'ubuntu:24.04';
}
function ensureLxcContainer(vm){
  const rt = lxcBackendFor(vm);
  const name = lxcName(vm);
  const dir = vmDir(vm);
  fs.mkdirSync(dir, { recursive:true });

  if (rt === 'docker') {
    let exists = false;
    try { runCmd(`docker inspect ${name} >/dev/null 2>&1`); exists = true; } catch(_){}
    fs.mkdirSync(path.join(dir,'rootfs'), { recursive:true });
    fs.mkdirSync(path.join(dir,'cloud-init'), { recursive:true });
    if (!exists) {
      const img = dockerImageForVm(vm);
      let localImg = img;
      const hasLocal = (t)=>{ try{ runCmd(`docker image inspect ${t} >/dev/null 2>&1`,{timeout:10000}); return true; }catch(_){ return false; } };
      if (!hasLocal(img)) {
        try { runCmd(`docker pull ${img}`, {timeout:300000}); } catch(e){
          const fallbacks = ['ubuntu:24.04','ubuntu:22.04','debian:12','alpine:3.20','alpine:latest'];
          localImg = fallbacks.find(hasLocal);
          if (!localImg) {
            throw new Error(`Cannot pull Docker image ${img} and no local fallback image exists. Pre-pull an image (e.g. docker pull ubuntu:24.04) or fix node internet/registry access. Original error: ${(e.stderr||e.message||e).toString().slice(0,300)}`);
          }
          logger.warn(`[lxc] pull failed for ${img}, using local fallback ${localImg}`);
        }
      }
      const mem = Math.max(128, parseInt(vm.memory,10)||512);
      const cpus = Math.max(1, parseInt(vm.cpus,10)||1);
      const sshPort = parseInt(vm.ssh_port,10);
      const forwards = parseForwards(vm.port_forwards);
      let ports = `-p ${sshPort}:22`;
      for (const f of forwards) ports += ` -p ${parseInt(f.host,10)}:${parseInt(f.guest,10)}`;
      const cmd = `docker create --name ${name} --hostname ${String(vm.hostname||vm.name).replace(/[^a-zA-Z0-9.-]/g,'')} --memory=${mem}m --cpus=${cpus} --restart unless-stopped ${ports} -v ${path.join(dir,'rootfs')}:/data ${localImg} /bin/sh -c "sleep infinity"`;
      runCmd(cmd, {timeout:300000});
      setDbStatus(vm.id,'stopped');
    }
    return { runtime:'docker', name };
  }

  // Native LXC
  if (!hasNativeLxc()) throw new Error('Native LXC is not available on this node. Install lxc/lxc-templates and ensure the host supports LXC (not inside an unprivileged Docker container).');
  const lxcDir = `/var/lib/lxc/${name}`;
  const rootfs = `${lxcDir}/rootfs`;
  fs.mkdirSync(lxcDir, {recursive:true});
  // ensure disk image and mount at the LXC rootfs path
  const img = lxcDiskImgPath(vm);
  if (!fs.existsSync(img)){
    const bytes = lxcDiskSizeBytes(vm);
    runCmd(`truncate -s ${bytes} ${JSON.stringify(img)}`, {timeout:30000});
    runCmd(`mkfs.ext4 -F -m 0 ${JSON.stringify(img)}`, {timeout:120000});
  }
  // mount loop image at LXC rootfs
  fs.mkdirSync(rootfs, {recursive:true});
  try {
    const mounted = runCmd(`findmnt -n -o TARGET --target ${JSON.stringify(rootfs)}`, {timeout:5000}).trim();
    if (mounted !== rootfs) runCmd(`mount -o loop ${JSON.stringify(img)} ${JSON.stringify(rootfs)}`, {timeout:30000});
  } catch(_) {
    runCmd(`mount -o loop ${JSON.stringify(img)} ${JSON.stringify(rootfs)}`, {timeout:30000});
  }

  // create container if not present
  let exists = false;
  try { runCmd(`lxc-info -n ${name} >/dev/null 2>&1`, {timeout:10000}); exists = fs.existsSync(lxcConfigPath(name)); } catch(_){}
  if (!exists) {
    const osMap = lxcOsMap(vm);
    // lxc-create with download template populates rootfs
    try {
      runCmd(`lxc-create -n ${name} -t download -- --dist ${osMap.distro} --release ${osMap.release} --arch amd64`, {timeout:600000});
    } catch(e){
      // cleanup partial rootfs but keep mount
      throw new Error(`LXC template install failed (${osMap.distro}/${osMap.release}): ${(e.stderr||e.message||e).toString().slice(0,400)}`);
    }
  }

  // write/refresh config with limits
  writeNativeLxcConfig(vm);

  // ensure ssh/user setup on first boot marker
  const marker = path.join(dir, '.lxc-provisioned');
  if (!fs.existsSync(marker)) {
    // basic provisioning via chroot on rootfs
    try {
      const usern = String(vm.username||'root').replace(/[^a-zA-Z0-9_-]/g,'');
      const pass = String(vm.password||'').replace(/'/g,"");
      const host = String(vm.hostname||vm.name).replace(/[^a-zA-Z0-9.-]/g,'');
      const chrootScript = [
        `set -e`,
        `echo '${host}' > /etc/hostname || true`,
        `mkdir -p /run/sshd`,
        `(apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y openssh-server sudo curl ca-certificates >/dev/null 2>&1) || true`,
        `(apk add --no-cache openssh sudo curl ca-certificates bash >/dev/null 2>&1) || true`,
        `(yum install -y openssh-server sudo curl ca-certificates >/dev/null 2>&1) || true`,
        `ssh-keygen -A >/dev/null 2>&1 || true`,
        `if [ "${usern}" != "root" ] && [ -n "${usern}" ]; then id ${usern} >/dev/null 2>&1 || useradd -m -s /bin/bash ${usern} || adduser -D -s /bin/sh ${usern} || true; echo '${usern}:${pass}' | chpasswd || true; usermod -aG sudo ${usern} >/dev/null 2>&1 || true; fi`,
        `echo 'root:${pass}' | chpasswd || true`,
        `sed -i "s/^#*PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config 2>/dev/null || true`,
        `sed -i "s/^#*PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config 2>/dev/null || true`,
        `mkdir -p /etc/ssh/sshd_config.d && printf 'PermitRootLogin yes\\nPasswordAuthentication yes\\n' > /etc/ssh/sshd_config.d/60-vpanel.conf`,
        `systemctl enable ssh >/dev/null 2>&1 || systemctl enable sshd >/dev/null 2>&1 || true`,
      ].join('; ');
      runCmd(`chroot ${JSON.stringify(rootfs)} /bin/sh -lc ${JSON.stringify(chrootScript)}`, {timeout:300000});
      fs.writeFileSync(marker, new Date().toISOString());
    } catch(e) {
      logger.warn('[lxc] native provisioning warning: ' + e.message);
    }
  }

  setDbStatus(vm.id, 'stopped');
  return { runtime:'lxc', name };
}
function lxcContainerIp(vm){
  const name = lxcName(vm);
  try {
    const ip = runCmd(`lxc-info -n ${name} -iH`, {timeout:5000}).trim().split(/\s+/)[0];
    if (ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;
  } catch(_){}
  return `10.0.3.${100 + (Number(vm.id)%150)}`;
}

function applyLxcNat(vm){
  const ip = lxcContainerIp(vm);
  const sshPort = parseInt(vm.ssh_port,10);
  if (!sshPort) return;
  // idempotent-ish: delete then add
  const rules = [
    `PREROUTING -t nat -p tcp --dport ${sshPort} -j DNAT --to-destination ${ip}:22`,
    `OUTPUT -t nat -p tcp --dport ${sshPort} -j DNAT --to-destination ${ip}:22`,
    `POSTROUTING -t nat -s ${ip}/32 -j MASQUERADE`,
    `FORWARD -p tcp -d ${ip} --dport 22 -j ACCEPT`,
    `FORWARD -s ${ip} -j ACCEPT`,
  ];
  for(const r of rules){
    try { runCmd(`iptables -D ${r}`, {timeout:5000}); } catch(_){}
    try { runCmd(`iptables -A ${r}`, {timeout:5000}); } catch(e){ logger.warn('[lxc] iptables add failed: '+r+' :: '+e.message); }
  }
}

function removeLxcNat(vm){
  const ip = lxcContainerIp(vm);
  const sshPort = parseInt(vm.ssh_port,10);
  if (!sshPort) return;
  const rules = [
    `PREROUTING -t nat -p tcp --dport ${sshPort} -j DNAT --to-destination ${ip}:22`,
    `OUTPUT -t nat -p tcp --dport ${sshPort} -j DNAT --to-destination ${ip}:22`,
    `FORWARD -p tcp -d ${ip} --dport 22 -j ACCEPT`,
    `FORWARD -s ${ip} -j ACCEPT`,
  ];
  for(const r of rules){ try { runCmd(`iptables -D ${r}`, {timeout:5000}); } catch(_){ } }
}

async function startLxc(vm, user){
  const rt = lxcBackendFor(vm);
  if (!rt) throw new Error('No LXC/container runtime available on this node. Install Docker/LXC or use KVM/QEMU.');
  ensureLxcContainer(vm);
  const name = lxcName(vm);
  const dir = vmDir(vm);
  const bootLogPath = path.join(dir,'boot.log');
  try { fs.appendFileSync(bootLogPath, `\r\n=== [vPanel] Starting container "${vm.name}" (${rt}) at ${new Date().toISOString()} ===\r\n`, 'utf8'); } catch(_){ }

  if (rt === 'docker') {
    try { runCmd(`docker start ${name}`, {timeout:120000}); } catch(e){ throw new Error('Docker start failed: '+(e.stderr||e.message)); }
    const usern = String(vm.username||'root').replace(/[^a-zA-Z0-9_-]/g,'');
    const pass = String(vm.password||'').replace(/'/g,"'\\''");
    const boot = `set -e; (command -v apt-get >/dev/null && apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y openssh-server sudo >/dev/null 2>&1 || true); (command -v apk >/dev/null && apk add --no-cache openssh sudo >/dev/null 2>&1 || true); (command -v yum >/dev/null && yum install -y openssh-server sudo >/dev/null 2>&1 || true); mkdir -p /run/sshd /var/run/sshd; ssh-keygen -A >/dev/null 2>&1 || true; if [ "${usern}" != "root" ]; then id ${usern} >/dev/null 2>&1 || useradd -m -s /bin/bash ${usern} || adduser -D -s /bin/sh ${usern} || true; echo '${usern}:${pass}' | chpasswd || true; usermod -aG sudo ${usern} >/dev/null 2>&1 || true; fi; echo 'root:${pass}' | chpasswd || true; sed -i "s/^#*PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config 2>/dev/null || true; sed -i "s/^#*PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config 2>/dev/null || true; (service ssh start >/dev/null 2>&1 || service sshd start >/dev/null 2>&1 || /usr/sbin/sshd >/dev/null 2>&1 || true); echo LXC_READY`;
    try { runCmd(`docker exec ${name} /bin/sh -c '${boot}'`, {timeout:300000}); } catch(e){ logger.warn('[lxc] bootstrap warning: '+e.message); }
    try { fs.appendFileSync(bootLogPath, `[vPanel] Container started. SSH mapped to host port ${vm.ssh_port}.\r\n`, 'utf8'); } catch(_){}
    setDbStatus(vm.id,'running');
    logActivity({ user_id: user ? user.id : null, vm_id: vm.id, event: 'vm:start' });
    return { ok:true };
  }

  // Native LXC
  // ensure disk mounted
  const rootfs = `/var/lib/lxc/${name}/rootfs`;
  fs.mkdirSync(rootfs, {recursive:true});
  try {
    const mounted = runCmd(`findmnt -n -o TARGET --target ${JSON.stringify(rootfs)}`, {timeout:5000}).trim();
    if (mounted !== rootfs) runCmd(`mount -o loop ${JSON.stringify(lxcDiskImgPath(vm))} ${JSON.stringify(rootfs)}`, {timeout:30000});
  } catch(_) {
    try { runCmd(`mount -o loop ${JSON.stringify(lxcDiskImgPath(vm))} ${JSON.stringify(rootfs)}`, {timeout:30000}); } catch(e){ logger.warn('[lxc] mount warning: '+e.message); }
  }
  writeNativeLxcConfig(vm);
  try { runCmd(`lxc-start -n ${name}`, {timeout:120000}); } catch(e){ throw new Error('LXC start failed: '+(e.stderr||e.message||e).toString().slice(0,400)); }
  // NAT for SSH
  try { applyLxcNat(vm); } catch(e){ logger.warn('[lxc] nat warning: '+e.message); }
  // bootstrap ssh inside container (best effort)
  try {
    const usern = String(vm.username||'root').replace(/[^a-zA-Z0-9_-]/g,'');
    const pass = String(vm.password||'').replace(/'/g,"");
    const boot = `set -e; (apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y openssh-server sudo curl >/dev/null 2>&1) || true; (apk add --no-cache openssh sudo bash curl >/dev/null 2>&1) || true; mkdir -p /run/sshd; ssh-keygen -A >/dev/null 2>&1 || true; if [ "${usern}" != "root" ] && [ -n "${usern}" ]; then id ${usern} >/dev/null 2>&1 || useradd -m -s /bin/bash ${usern} || adduser -D -s /bin/sh ${usern} || true; echo '${usern}:${pass}' | chpasswd || true; fi; echo 'root:${pass}' | chpasswd || true; sed -i "s/^#*PermitRootLogin.*/PermitRootLogin yes/" /etc/ssh/sshd_config 2>/dev/null || true; sed -i "s/^#*PasswordAuthentication.*/PasswordAuthentication yes/" /etc/ssh/sshd_config 2>/dev/null || true; mkdir -p /etc/ssh/sshd_config.d && printf 'PermitRootLogin yes\nPasswordAuthentication yes\n' > /etc/ssh/sshd_config.d/60-vpanel.conf; (systemctl enable --now ssh >/dev/null 2>&1 || systemctl enable --now sshd >/dev/null 2>&1 || service ssh start >/dev/null 2>&1 || /usr/sbin/sshd >/dev/null 2>&1 || true); echo LXC_READY`;
    runCmd(`lxc-attach -n ${name} -- /bin/sh -lc ${JSON.stringify(boot)}`, {timeout:300000});
  } catch(e){ logger.warn('[lxc] bootstrap warning: '+e.message); }
  try { fs.appendFileSync(bootLogPath, `[vPanel] Native LXC container started. SSH port ${vm.ssh_port} -> ${lxcContainerIp(vm)}:22. Disk=${vm.disk_size} Mem=${vm.memory}MB CPUs=${vm.cpus}\r\n`, 'utf8'); } catch(_){}
  setDbStatus(vm.id,'running');
  logActivity({ user_id: user ? user.id : null, vm_id: vm.id, event: 'vm:start' });
  return { ok:true };
}

async function start(vm, { user = null } = {}) {
  if (isRunning(vm)) return { ok: true, message: 'already running' };
  if (String(vm.virt||'qemu') === 'lxc' || String(vm.virt||'') === 'docker') return startLxc(vm, user);
  if (!fs.existsSync(vm.img_file)) throw new Error(`Image file not found: ${vm.img_file}`);
  if (!fs.existsSync(vm.seed_file)) {
    writeSeed(vm);
  }
  await ensureVncPort(vm);
  await ensureAgentPort(vm);
  const dir = vmDir(vm);
  const bootLogPath = path.join(dir, 'boot.log');
  const sessionHeader = `\r\n=== [vPanel] Starting VM "${vm.name}" at ${new Date().toISOString()} ===\r\n\r\n`;
  try {
    fs.appendFileSync(bootLogPath, sessionHeader, 'utf8');
  } catch (_) {}
  const logFile = fs.openSync(path.join(dir, 'qemu.log'), 'a');
  const args = buildQemuArgs(vm);
  logger.info(`[vm] starting ${vm.name}: qemu-system-x86_64 ${args.join(' ')}`);
  const child = spawn('qemu-system-x86_64', args, { stdio: ['ignore', logFile, logFile] });
  child.on('error', (e) => {
    logger.error('[vm] qemu spawn error: ' + e.message);
    setDbStatus(vm.id, 'stopped');
  });
  child.on('exit', () => {
    fs.closeSync(logFile);
    setDbStatus(vm.id, 'stopped');
  });
  await new Promise((r) => setTimeout(r, 1500));
  setDbStatus(vm.id, 'running');
  logActivity({ user_id: user ? user.id : null, vm_id: vm.id, event: 'vm:start' });
  return { ok: true };
}

function stop(vm, { user = null, force = false } = {}) {
  if (String(vm.virt||'qemu') === 'lxc' || String(vm.virt||'') === 'docker') {
    const name = lxcName(vm);
    try {
      const backend = lxcBackendFor(vm);
      if (backend === 'docker') {
        runCmd(`docker ${force ? 'kill' : 'stop'} ${name}`, {timeout:120000});
      } else {
        runCmd(`lxc-stop -n ${name} ${force ? '-k' : ''}`.trim(), {timeout:120000});
        try { removeLxcNat(vm); } catch(_){}
        try { unmountLxcDisk(vm); } catch(_){}
      }
    } catch(e){ logger.warn('[lxc] stop error: '+e.message); }
    setDbStatus(vm.id, 'stopped');
    logActivity({ user_id: user ? user.id : null, vm_id: vm.id, event: force ? 'vm:kill' : 'vm:stop' });
    return { ok: true };
  }
  const pid = pidOf(vm);
  if (!pid) {
    setDbStatus(vm.id, 'stopped');
    return { ok: true, message: 'not running' };
  }
  try {
    process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
    if (!force) {
      const end = Date.now() + 5000;
      while (Date.now() < end && isRunning(vm)) {
        execSync('sleep 0.2', { stdio: 'ignore' });
      }
    }
    if (isRunning(vm)) process.kill(pid, 'SIGKILL');
  } catch (e) {
    logger.warn('[vm] stop error: ' + e.message);
  }
  try { fs.unlinkSync(path.join(vmDir(vm), 'qemu.pid')); } catch (_) {}
  setDbStatus(vm.id, 'stopped');
  logActivity({ user_id: user ? user.id : null, vm_id: vm.id, event: force ? 'vm:kill' : 'vm:stop' });
  return { ok: true };
}

async function restart(vm, user) {
  stop(vm, { user });
  await new Promise((r) => setTimeout(r, 1500));
  return start(vm, { user });
}

async function remove(vm, user) {
  if (isRunning(vm)) await stop(vm, { user, force: true });
  if (String(vm.virt||'qemu') === 'lxc' || String(vm.virt||'') === 'docker') {
    const name = lxcName(vm);
    try {
      const backend = lxcBackendFor(vm);
      if (backend === 'docker') {
        runCmd(`docker rm -f ${name}`, {timeout:120000});
      } else {
        try { runCmd(`lxc-stop -n ${name} -k`, {timeout:60000}); } catch(_){}
        try { removeLxcNat(vm); } catch(_){}
        try { unmountLxcDisk(vm); } catch(_){}
        try { runCmd(`lxc-destroy -n ${name}`, {timeout:60000}); } catch(_){}
        // also try to unmount rootfs path if still mounted
        try { runCmd(`umount /var/lib/lxc/${name}/rootfs`, {timeout:15000}); } catch(_){}
      }
    } catch(e){ logger.warn('[lxc] remove error: '+e.message); }
  }
  try {
    fs.rmSync(vmDir(vm), { recursive: true, force: true });
  } catch (e) {
    logger.warn('[vm] cleanup error: ' + e.message);
  }
  await collections.backups.deleteMany({ vm_id: Number(vm.id) });
  await collections.schedules.deleteMany({ vm_id: Number(vm.id) });
  await collections.subusers.deleteMany({ vm_id: Number(vm.id) });
  await collections.activity_logs.deleteMany({ vm_id: Number(vm.id) });
  await collections.vms.deleteOne({ id: Number(vm.id) });
  await logActivity({ user_id: user ? user.id : null, vm_id: vm.id, event: 'vm:delete', details: { name: vm.name } });
  return { ok: true };
}

async function update(vm, data, user) {
  const fields = [
    'name', 'hostname', 'username', 'password', 'memory', 'cpus', 'cpu_model', 'virt', 'disk_size',
    'gui_mode', 'port_forwards', 'start_on_boot', 'startup_command', 'notes',
    'owner_id', 'description', 'external_id', 'exp_date', 'threads', 'swap',
    'suspended', 'node_id', 'node_name'
  ];
  const $set = {};
  for (const f of fields) {
    if (data[f] !== undefined) {
      if (f === 'port_forwards' && Array.isArray(data[f])) $set[f] = JSON.stringify(data[f]);
      else if (f === 'gui_mode' || f === 'start_on_boot') $set[f] = data[f] ? 1 : 0;
      else if (f === 'owner_id') $set[f] = parseInt(data[f], 10);
      else if (f === 'cpu_model') {
        const allowedCpuModels = new Set(['', 'host', 'qemu64', 'max', 'kvm64', 'Broadwell', 'Cascadelake-Server', 'EPYC', 'EPYC-Rome', 'EPYC-Milan', 'Haswell', 'IvyBridge', 'SandyBridge', 'Skylake-Server', 'Westmere']);
        $set[f] = allowedCpuModels.has(String(data[f]||'').trim()) ? String(data[f]||'').trim() : '';
      }
      else if (f === 'virt') {
        const allowedVirt = new Set(['kvm','qemu','lxc','docker']);
        $set[f] = allowedVirt.has(String(data[f]||'qemu').toLowerCase()) ? String(data[f]||'qemu').toLowerCase() : 'qemu';
      }
      else $set[f] = data[f];
    }
  }
  if (Object.keys($set).length) {
    $set.updated_at = now();
    await collections.vms.updateOne({ id: Number(vm.id) }, { $set });
  }
  const needSeed = ['hostname', 'username', 'password'].some((f) => data[f] !== undefined);
  if (needSeed) writeSeed(vm);
  await logActivity({ user_id: user ? user.id : null, vm_id: vm.id, event: 'vm:update', details: data });
  return getVm(vm.id);
}

async function transferOwner(vm, newOwnerId, actor) {
  const targetUser = await collections.users.findOne({ id: Number(newOwnerId) });
  if (!targetUser) throw new Error('Target user not found');
  await collections.vms.updateOne({ id: Number(vm.id) }, { $set: { owner_id: targetUser.id, updated_at: now() } });
  await logActivity({ user_id: actor ? actor.id : null, vm_id: vm.id, event: 'vm:transfer_owner', details: { from: vm.owner_id, to: targetUser.id, target_username: targetUser.username } });
  return getVm(vm.id);
}

async function resizeDisk(vm, newSize, user) {
  if (isRunning(vm)) throw new Error('Cannot resize disk while VM is running. Stop the VM first.');
  if (!/^[0-9]+[GM]$/i.test(newSize)) throw new Error('Disk size must be like 50G or 512M');
  const r = spawnSync('qemu-img', ['resize', vm.img_file, newSize], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(r.stderr || 'Failed to resize disk');
  await collections.vms.updateOne({ id: Number(vm.id) }, { $set: { disk_size: newSize.toUpperCase(), updated_at: now() } });
  await logActivity({ user_id: user ? user.id : null, vm_id: vm.id, event: 'vm:resize', details: { newSize } });
  return getVm(vm.id);
}

async function reinstall(vm, { os, user = null } = {}) {
  if (isRunning(vm)) await stop(vm, { user, force: true });
  const osList = getOsList();
  const osEntry = osList.find((o) => o[0] === os) || osList[0];
  const dir = vmDir(vm);
  const img = vm.img_file || path.join(dir, 'disk.qcow2');
  try { if (fs.existsSync(img)) fs.unlinkSync(img); } catch (_) {}
  await setDbStatus(vm.id, 'installing');
  try {
    await download(osEntry[3], img);
    const diskSize = String(vm.disk_size || settings.get('vm.default_disk') || '20G').toUpperCase();
    spawnSync('qemu-img', ['resize', img, diskSize], { encoding: 'utf8' });
    const $set = {
      os_type: osEntry[1] || vm.os_type,
      codename: osEntry[2] || vm.codename,
      img_url: osEntry[3] || vm.img_url,
      updated_at: now(),
      status: 'stopped',
    };
    await collections.vms.updateOne({ id: Number(vm.id) }, { $set });
    const fresh = await getVm(vm.id);
    writeSeed(fresh);
    clearBootLog(fresh);
    await logActivity({ user_id: user ? user.id : null, vm_id: vm.id, event: 'vm:reinstall', details: { os: osEntry[0] } });
    return getVm(vm.id);
  } catch (e) {
    await setDbStatus(vm.id, 'stopped');
    throw e;
  }
}

function usage() {
  return {
    qemu: hasBin('qemu-system-x86_64'),
    cloudLocalds: hasBin('cloud-localds'),
    wget: hasBin('wget'),
    kvm: hasKvm(),
    lxc: !!lxcRuntime(),
    docker: hasDocker(),
  };
}

const _statsCache = new Map();
const STATS_TTL_MS = 5000;

function readProcStat(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const m = raw.match(/^\d+\s+\(.+\)\s+\S+\s+(.*)$/);
    if (!m) return null;
    const parts = m[1].trim().split(/\s+/);
    // after comm/state: ppid(0) pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime(10) stime(11) ...
    const utime = parseInt(parts[10], 10) || 0;
    const stime = parseInt(parts[11], 10) || 0;
    const starttime = parseInt(parts[18], 10) || 0;
    return { utime, stime, starttime };
  } catch (_) { return null; }
}

function procUptimeSeconds() {
  try { return parseFloat(fs.readFileSync('/proc/uptime', 'utf8').split(/\s+/)[0]) || 0; } catch (_) { return 0; }
}
function clkTck() { try { return parseInt(execSync('getconf CLK_TCK', { encoding: 'utf8' }).trim(), 10) || 100; } catch (_) { return 100; } }
const CLK_TCK = clkTck();

function uptimeSeconds(vm) {
  const pid = pidOf(vm);
  if (!pid) return 0;
  const st = readProcStat(pid);
  if (!st || !st.starttime) return 0;
  const up = procUptimeSeconds() - (st.starttime / CLK_TCK);
  return Math.max(0, Math.floor(up));
}

function memUsage(vm) {
  if (String(vm.virt||'qemu') === 'lxc' || String(vm.virt||'') === 'docker') {
    try {
      const backend = lxcBackendFor(vm);
      const name = lxcName(vm);
      if (backend === 'docker') {
        const out = runCmd(`docker stats --no-stream --format '{{.MemUsage}}' ${name}`, {timeout:10000});
        const m = String(out).split('/')[0].trim().match(/([0-9.]+)\s*([KMGT]?i?B)/i);
        if (m) { const n=parseFloat(m[1]); const u=m[2].toUpperCase().replace('I',''); const mult=u==='B'?1:u==='KB'?1024:u==='MB'?1024**2:u==='GB'?1024**3:1; return Math.round(n*mult); }
      } else {
        // native lxc cgroup2
        const candidates = [
          `/sys/fs/cgroup/lxc.payload.${name}/memory.current`,
          `/sys/fs/cgroup/lxc/${name}/memory.current`,
        ];
        for (const p of candidates) { try { const v = fs.readFileSync(p,'utf8').trim(); if (v && v !== 'max') return parseInt(v,10)||0; } catch(_){} }
        try { const out = runCmd(`lxc-cgroup -n ${name} memory.current`, {timeout:5000}).trim(); if (out && out !== 'max') return parseInt(out,10)||0; } catch(_){}
      }
    } catch(_){}
    return 0;
  }
  const pid = pidOf(vm);
  if (!pid) return 0;
  try {
    const raw = fs.readFileSync(`/proc/${pid}/statm`, 'utf8').trim().split(/\s+/);
    const residentPages = parseInt(raw[1], 10) || 0;
    return residentPages * 4096;
  } catch (_) { return 0; }
}

function totalDiskUsage() {
  try {
    const out = execSync(`du -sb ${VM_DIR}`, { encoding: 'utf8' });
    return parseInt(out.split('\t')[0], 10) || 0;
  } catch (_) { return 0; }
}

async function startOnBootAll() {
  const rawVms = await collections.vms.find({ start_on_boot: 1 }).toArray();
  const vms = rawVms.map(serializeVm);
  for (const vm of vms) {
    try { await start(vm); } catch (e) { logger.error('[vm] autostart failed ' + vm.name + ': ' + e.message); }
  }
}

const _lxcCpuCache = new Map();
function cpuUsage(vm) {
  if (String(vm.virt||'qemu') === 'lxc' || String(vm.virt||'') === 'docker') {
    try {
      const backend = lxcBackendFor(vm);
      const name = lxcName(vm);
      if (backend === 'docker') {
        const out = runCmd(`docker stats --no-stream --format '{{.CPUPerc}}' ${name}`, {timeout:10000});
        const m = String(out).match(/([0-9.]+)/); return m?Math.round(parseFloat(m[1])*10)/10:0;
      } else {
        // cgroup2 cpu.stat usage_usec
        let usageUsec = null;
        const candidates = [
          `/sys/fs/cgroup/lxc.payload.${name}/cpu.stat`,
          `/sys/fs/cgroup/lxc/${name}/cpu.stat`,
        ];
        for (const p of candidates) { try { const t = fs.readFileSync(p,'utf8'); const m=t.match(/usage_usec\s+(\d+)/); if(m){ usageUsec=parseInt(m[1],10); break; } } catch(_){} }
        if (usageUsec == null) {
          try { const t = runCmd(`lxc-cgroup -n ${name} cpu.stat`, {timeout:5000}); const m=t.match(/usage_usec\s+(\d+)/); if(m) usageUsec=parseInt(m[1],10); } catch(_){}
        }
        if (usageUsec != null) {
          const now = Date.now();
          const prev = _lxcCpuCache.get(name);
          _lxcCpuCache.set(name, { usageUsec, now });
          if (prev) {
            const du = usageUsec - prev.usageUsec;
            const dt = (now - prev.now) * 1000; // usec
            if (dt > 0 && du >= 0) return Math.max(0, Math.round((du / dt) * 100 * 10) / 10);
          }
        }
      }
    } catch(_){}
    return 0;
  }
  const pid = pidOf(vm);
  if (!pid) return 0;
  const st = readProcStat(pid);
  if (!st) return 0;
  const totalTicks = st.utime + st.stime;
  const nowMs = Date.now();
  const prev = _statsCache.get(pid);
  _statsCache.set(pid, { totalTicks, nowMs });
  if (!prev) return 0;
  const dtTicks = totalTicks - prev.totalTicks;
  const dtMs = nowMs - prev.nowMs;
  if (dtMs <= 0 || dtTicks < 0) return 0;
  const cpuSeconds = dtTicks / CLK_TCK;
  const elapsedSeconds = dtMs / 1000;
  const pct = (cpuSeconds / elapsedSeconds) * 100;
  return Math.max(0, Math.round(pct * 10) / 10);
}

function diskActualUsage(vm) {
  if (String(vm.virt||'qemu') === 'lxc' || String(vm.virt||'') === 'docker') {
    try {
      const backend = lxcBackendFor(vm);
      const name = lxcName(vm);
      if (backend === 'docker') {
        const out = runCmd(`docker ps -a --no-trunc --format '{{.Size}}' --filter name=^/${name}$`, {timeout:10000});
        const m = String(out).match(/^([0-9.]+)\s*([KMGT]?B)/i);
        if (m) {
          const n=parseFloat(m[1]); const u=m[2].toUpperCase();
          const mult = u==='B'?1:u==='KB'?1024:u==='MB'?1024**2:u==='GB'?1024**3:u==='TB'?1024**4:1;
          return Math.round(n*mult);
        }
      } else {
        // native lxc: report actual used bytes on the mounted/quota-limited rootfs
        const rootfs = `/var/lib/lxc/${name}/rootfs`;
        try {
          const out = runCmd(`df -B1 ${JSON.stringify(rootfs)} | tail -1`, {timeout:5000});
          const parts = out.trim().split(/\s+/);
          // filesystem 1B-blocks used avail use% mounted
          const used = parseInt(parts[2],10);
          if (!isNaN(used) && used > 0) return used;
        } catch(_){}
        // fallback: image file size on host
        const img = lxcDiskImgPath(vm);
        if (fs.existsSync(img)) return fs.statSync(img).size;
      }
    } catch(_){}
    return 0;
  }
  try {
    if (vm.img_file && fs.existsSync(vm.img_file)) {
      return fs.statSync(vm.img_file).size;
    }
  } catch (_) {}
  return 0;
}

function liveStats(vm) {
  const id = Number(vm.id);
  const cached = _statsCache.get(`stats:${id}`);
  if (cached && (Date.now() - cached.at) < STATS_TTL_MS) return cached.val;

  const running = isRunning(vm);
  const pid = running ? pidOf(vm) : null;
  const uptime = running ? uptimeSeconds(vm) : 0;
  const memUsedBytes = running ? memUsage(vm) : 0;
  const cpuPct = running ? cpuUsage(vm) : 0;
  const totalMemBytes = (parseInt(vm.memory, 10) || 1024) * 1024 * 1024;
  const memPct = totalMemBytes > 0 ? Math.min(100, Math.round((memUsedBytes / totalMemBytes) * 100)) : 0;
  const diskBytes = diskActualUsage(vm);
  let totalDiskBytes = 20 * 1024 * 1024 * 1024;
  if (vm.disk_size) {
    const m = String(vm.disk_size).trim().match(/^(\d+)([GMK]?)$/i);
    if (m) {
      const num = parseInt(m[1], 10);
      const unit = (m[2] || 'G').toUpperCase();
      if (unit === 'G') totalDiskBytes = num * 1024 * 1024 * 1024;
      else if (unit === 'M') totalDiskBytes = num * 1024 * 1024;
      else if (unit === 'K') totalDiskBytes = num * 1024;
    }
  }
  const diskPct = totalDiskBytes > 0 ? Math.min(100, Math.round((diskBytes / totalDiskBytes) * 100)) : 0;

  const val = {
    id: vm.id,
    name: vm.name,
    status: running ? 'running' : 'stopped',
    running,
    pid,
    uptime,
    cpu: {
      percent: cpuPct,
      cpus: vm.cpus || 1,
    },
    memory: {
      used_bytes: memUsedBytes,
      used_mb: Math.round(memUsedBytes / 1024 / 1024),
      total_mb: vm.memory,
      percent: memPct,
    },
    disk: {
      allocated: vm.disk_size,
      actual_bytes: diskBytes,
      actual_mb: Math.round(diskBytes / 1024 / 1024),
      percent: diskPct,
    },
    ports: {
      ssh: vm.ssh_port,
      vnc: vm.vnc_port,
      agent: vm.agent_port,
    },
    updated_at: new Date().toISOString(),
  };
  _statsCache.set(`stats:${id}`, { at: Date.now(), val });
  return val;
}

module.exports = {
  VM_DIR, vmDir, dbVms, getVm, create, start, stop, restart, remove, update,
  resizeDisk, reinstall, isRunning, statusOf, serializeVm, canAccess, allocPort, allocVncPort, allocAgentPort,
  parseForwards, usage, uptimeSeconds, memUsage, cpuUsage, diskActualUsage, liveStats, totalDiskUsage, startOnBootAll, getOsList, getBootLog, clearBootLog, hasKvm, hasLxc, lxcRuntime, hasDocker, transferOwner,
};
