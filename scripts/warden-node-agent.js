// WardenHost Node Agent - runs on remote Linux nodes (Ubuntu/Debian)
// No external npm dependencies. Requires Node.js 18+.
const os = require('os');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { execSync, spawnSync } = require('child_process');
const https = require('https');
const http = require('http');

const VERSION = '1.0.0';
function arg(name, def=null){ const i=process.argv.indexOf(`--${name}`); if(i>=0 && process.argv[i+1]) return process.argv[i+1]; const kv=process.argv.find(a=>a.startsWith(`--${name}=`)); if(kv) return kv.slice(name.length+3); return def; }

const CONFIG_PATH = arg('config', process.env.WARDEN_AGENT_CONFIG || '/etc/wardenhost-node/config.json');
const STATE_PATH = process.env.WARDEN_AGENT_STATE || '/etc/wardenhost-node/state.json';

function loadJson(p, fallback={}){ try { return JSON.parse(fs.readFileSync(p,'utf8')); } catch { return fallback; } }
function saveJson(p, obj){ fs.mkdirSync(path.dirname(p),{recursive:true}); fs.writeFileSync(p, JSON.stringify(obj,null,2)); }

function hasBin(bin){ const r=spawnSync('which',[bin],{stdio:'ignore'}); return r.status===0; }
function sh(cmd, timeout=15000){ try { return execSync(cmd,{encoding:'utf8',timeout,stdio:['ignore','pipe','pipe']}).trim(); } catch(e){ return (e.stdout||e.stderr||e.message||'').toString().trim(); } }

function postJson(urlStr, body, timeout=15000){
  return new Promise((resolve,reject)=>{
    const u = new URL(urlStr);
    const data = Buffer.from(JSON.stringify(body));
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol==='https:'?443:80),
      path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type':'application/json', 'Content-Length': data.length, 'User-Agent': 'WardenHost-Node-Agent/'+VERSION },
      timeout,
    }, (res)=>{
      let buf=''; res.on('data',d=>buf+=d); res.on('end',()=>{ try{ resolve({status:res.statusCode, body: JSON.parse(buf||'{}')}); } catch { resolve({status:res.statusCode, body:{raw:buf}}); } });
    });
    req.on('timeout', ()=>{ req.destroy(new Error('timeout')); });
    req.on('error', reject);
    req.write(data); req.end();
  });
}

function getCpuStats(prev){
  const cpus = os.cpus();
  const cur = cpus.map(c=>{ let idle=c.times.idle,total=0; for(const k in c.times) total+=c.times[k]; return {idle,total}; });
  let percent=0; const perCore=[];
  if(prev && prev.length===cur.length){
    let tAll=0,iAll=0;
    for(let i=0;i<cur.length;i++){ const td=cur[i].total-prev[i].total; const id=cur[i].idle-prev[i].idle; const p=td>0?Math.max(0,Math.min(100,Math.round(100-(100*id/td)))):0; perCore.push(p); tAll+=td; iAll+=id; }
    percent = tAll>0?Math.max(0,Math.min(100,Math.round(100-(100*iAll/tAll)))):0;
  } else { for(const _ of cur) perCore.push(0); }
  return { percent, perCore, snapshot: cur, model: cpus[0]?.model || 'Unknown', cores: cpus.length };
}

function getMem(){
  const total=os.totalmem(); const free=os.freemem(); const used=total-free;
  let swap={total_mb:0,used_mb:0,free_mb:0,percent:0};
  try{ const mi=fs.readFileSync('/proc/meminfo','utf8'); const t=+(mi.match(/SwapTotal:\s+(\d+)/)||[])[1]||0; const f=+(mi.match(/SwapFree:\s+(\d+)/)||[])[1]||0; const u=t-f; swap={total_mb:Math.round(t/1024),used_mb:Math.round(u/1024),free_mb:Math.round(f/1024),percent:t?Math.round(u/t*100):0}; }catch{}
  return { total_mb:Math.round(total/1024/1024), used_mb:Math.round(used/1024/1024), free_mb:Math.round(free/1024/1024), percent: total?Math.round(used/total*100):0, swap };
}

function getDisk(){
  try{
    const out=sh("df -B1 / | tail -1");
    const p=out.trim().split(/\s+/);
    const total=+p[1]||0, used=+p[2]||0, free=+p[3]||0;
    return { total_bytes:total,used_bytes:used,free_bytes:free,total_gb:(total/1073741824).toFixed(1),used_gb:(used/1073741824).toFixed(1),free_gb:(free/1073741824).toFixed(1),percent: total?Math.round(used/total*100):0 };
  }catch{ return { total_bytes:0,used_bytes:0,free_bytes:0,total_gb:'0',used_gb:'0',free_gb:'0',percent:0 }; }
}

let lastNet=null;
function getNet(){
  let rx=0,tx=0;
  try{ const lines=fs.readFileSync('/proc/net/dev','utf8').trim().split('\n').slice(2); for(const line of lines){ const parts=line.trim().split(/\s+/); const iface=parts[0].replace(':',''); if(iface==='lo') continue; rx+=+parts[1]||0; tx+=+parts[9]||0; } }catch{}
  const now=Date.now(); let rx_kbps=0, tx_kbps=0;
  if(lastNet){ const dt=(now-lastNet.t)/1000; if(dt>0){ rx_kbps=Math.max(0,Math.round(((rx-lastNet.rx)/1024)/dt)); tx_kbps=Math.max(0,Math.round(((tx-lastNet.tx)/1024)/dt)); } }
  lastNet={t:now,rx,tx};
  return { rx_bytes:rx, tx_bytes:tx, rx_kbps, tx_kbps };
}

function detectCapabilities(){
  const caps = { docker:false, docker_compose:false, lxc:false, lxd:false, qemu:false, kvm:false };
  caps.docker = hasBin('docker') && spawnSync('docker',['info'],{stdio:'ignore',timeout:5000}).status===0;
  caps.docker_compose = hasBin('docker-compose') || (caps.docker && spawnSync('docker',['compose','version'],{stdio:'ignore',timeout:5000}).status===0);
  caps.lxc = hasBin('lxc-start') || hasBin('lxc-ls');
  caps.lxd = hasBin('lxd') || hasBin('lxc');
  caps.qemu = hasBin('qemu-system-x86_64');
  caps.kvm = fs.existsSync('/dev/kvm');
  return caps;
}

function listDockerContainers(){
  if(!hasBin('docker')) return [];
  try{
    const out = sh("docker ps -a --format '{{.ID}}|{{.Names}}|{{.Image}}|{{.Status}}|{{.State}}|{{.Ports}}'");
    if(!out) return [];
    return out.split('\n').filter(Boolean).map(line=>{
      const [id,name,image,status,state,ports] = line.split('|');
      return { id, name, image, status, state, ports };
    });
  }catch{ return []; }
}

function listLxcContainers(){
  const items=[];
  try{
    if(hasBin('lxc-ls')){
      const names = sh("lxc-ls -1 2>/dev/null").split('\n').filter(Boolean);
      for(const name of names){
        const info = sh(`lxc-info -n ${name} 2>/dev/null`);
        const state = (info.match(/State:\s*(\S+)/)||[])[1] || 'unknown';
        const ip = (info.match(/IP:\s*(\S+)/)||[])[1] || '';
        items.push({ name, state: state.toLowerCase(), ip, runtime:'lxc' });
      }
    }
  }catch{}
  return items;
}

async function runTask(task){
  const type = task.type || '';
  const p = task.payload || {};
  const safeName = (s)=>String(s||'').replace(/[^a-zA-Z0-9_.-]/g,'');
  try{
    if(type === 'ping') return { pong:true, time: new Date().toISOString() };

    // Docker tasks
    if(type === 'docker.list') return { containers: listDockerContainers() };
    if(type === 'docker.create'){
      const name=safeName(p.name||`wh-${Date.now()}`); const image=String(p.image||'ubuntu:24.04');
      const ports = Array.isArray(p.ports)?p.ports.map(x=>String(x)).filter(x=>/^[0-9]+:[0-9]+$/.test(x)).map(x=>`-p ${x}`).join(' '):'';
      const env = p.env && typeof p.env==='object' ? Object.entries(p.env).map(([k,v])=>`-e ${safeName(k)}=${String(v).replace(/'/g,"")}`).join(' ') : '';
      const vols = Array.isArray(p.volumes)?p.volumes.map(v=>`-v ${String(v).replace(/'/g,'')}`).join(' '):'';
      const cmd = `docker run -d --name ${name} --restart unless-stopped ${ports} ${env} ${vols} ${image} ${p.command?String(p.command):'sleep infinity'}`;
      const out = sh(cmd, 120000);
      return { ok:true, name, output: out, containers:listDockerContainers() };
    }
    if(type === 'docker.start'){ const name=safeName(p.name); return { ok:true, output: sh(`docker start ${name}`,60000) }; }
    if(type === 'docker.stop'){ const name=safeName(p.name); return { ok:true, output: sh(`docker stop ${name}`,60000) }; }
    if(type === 'docker.restart'){ const name=safeName(p.name); return { ok:true, output: sh(`docker restart ${name}`,60000) }; }
    if(type === 'docker.delete'){ const name=safeName(p.name); sh(`docker rm -f ${name}`,60000); return { ok:true }; }
    if(type === 'docker.logs'){ const name=safeName(p.name); return { ok:true, output: sh(`docker logs --tail ${Number(p.tail||200)} ${name} 2>&1`,30000) }; }
    if(type === 'docker.exec'){ const name=safeName(p.name); const cmd=String(p.command||'echo ok'); return { ok:true, output: sh(`docker exec ${name} sh -lc '${cmd.replace(/'/g,"'\\''")}' 2>&1`,60000) }; }

    // LXC tasks (basic)
    if(type === 'lxc.list') return { containers: listLxcContainers() };
    if(type === 'lxc.start'){ const name=safeName(p.name); return { ok:true, output: sh(`lxc-start -n ${name} 2>&1 || lxc-start ${name} 2>&1`,60000) }; }
    if(type === 'lxc.stop'){ const name=safeName(p.name); return { ok:true, output: sh(`lxc-stop -n ${name} 2>&1 || lxc-stop ${name} 2>&1`,60000) }; }
    if(type === 'lxc.info'){ const name=safeName(p.name); return { ok:true, output: sh(`lxc-info -n ${name} 2>&1`,30000) }; }

    // Generic
    if(type === 'node.stats') return { ok:true, stats: collectStats().stats };

    return { ok:false, error: `Unsupported task type: ${type}` };
  } catch(e){
    return { ok:false, error: e.message || String(e) };
  }
}

let cpuPrev = null;
const history = { labels:[], cpu:[], memory:[], net_rx:[], net_tx:[] };
function pushHistory(cpu, mem, rx, tx){
  const t = new Date().toTimeString().split(' ')[0];
  history.labels.push(t); history.cpu.push(cpu); history.memory.push(mem); history.net_rx.push(rx); history.net_tx.push(tx);
  while(history.labels.length>30){ history.labels.shift(); history.cpu.shift(); history.memory.shift(); history.net_rx.shift(); history.net_tx.shift(); }
}

function collectStats(){
  const cpu = getCpuStats(cpuPrev); cpuPrev = cpu.snapshot;
  const mem = getMem();
  const disk = getDisk();
  const net = getNet();
  pushHistory(cpu.percent, mem.percent, net.rx_kbps, net.tx_kbps);
  const caps = detectCapabilities();
  const containers = {
    docker: caps.docker ? listDockerContainers() : [],
    lxc: caps.lxc ? listLxcContainers() : [],
  };
  return {
    stats: {
      hostname: os.hostname(),
      uptime_seconds: Math.floor(os.uptime()),
      agent_uptime: Math.floor(process.uptime()),
      os: { type: os.type(), release: os.release(), arch: os.arch(), platform: os.platform() },
      cpu: { model: cpu.model, cores_count: cpu.cores, percent: cpu.percent, per_core: cpu.perCore, load_avg: os.loadavg().map(x=>Number(x).toFixed(2)) },
      memory: { total_mb: mem.total_mb, used_mb: mem.used_mb, free_mb: mem.free_mb, percent: mem.percent },
      swap: mem.swap,
      disk,
      network: net,
      hypervisor: { docker: caps.docker, docker_compose: caps.docker_compose, lxc: caps.lxc, lxd: caps.lxd, qemu: caps.qemu, kvm: caps.kvm, qemu_installed: caps.qemu, kvm_support: caps.kvm, qemu_version: caps.qemu ? sh('qemu-system-x86_64 --version | head -1') : 'N/A' },
      vms: { total: (containers.docker.length + containers.lxc.length), running: (containers.docker.filter(c=>c.state==='running').length + containers.lxc.filter(c=>c.state==='running').length), stopped: 0, allocated_memory_mb:0, allocated_cpus:0, active_top_vms:[] },
      history: JSON.parse(JSON.stringify(history)),
    },
    capabilities: caps,
    containers,
  };
}

async function enroll(config){
  const collected = collectStats();
  const payload = {
    enroll_token: config.enroll_token,
    hostname: os.hostname(),
    agent_version: VERSION,
    host_stats: collected.stats,
    capabilities: collected.capabilities,
    containers: collected.containers,
  };
  const res = await postJson(config.panel_url.replace(/\/$/,'') + '/api/agent/enroll', payload, 20000);
  if(!res.body || !res.body.ok) throw new Error((res.body && res.body.error) || `Enroll failed (${res.status})`);
  config.agent_token = res.body.agent_token;
  config.agent_secret = res.body.agent_secret;
  config.enrolled_at = new Date().toISOString();
  saveJson(CONFIG_PATH, config);
  console.log(`[warden-agent] enrolled as node ${res.body.node?.id} (${res.body.node?.name})`);
  return config;
}

async function heartbeat(config){
  const collected = collectStats();
  const payload = {
    agent_token: config.agent_token,
    agent_secret: config.agent_secret,
    agent_version: VERSION,
    host_stats: collected.stats,
    capabilities: collected.capabilities,
    containers: collected.containers,
  };
  const res = await postJson(config.panel_url.replace(/\/$/,'') + '/api/agent/heartbeat', payload, 20000);
  if(!res.body || !res.body.ok) throw new Error((res.body && res.body.error) || `Heartbeat failed (${res.status})`);
  const tasks = Array.isArray(res.body.tasks) ? res.body.tasks : [];
  for(const task of tasks){
    console.log(`[warden-agent] task #${task.id} ${task.type}`);
    const result = await runTask(task);
    await postJson(config.panel_url.replace(/\/$/,'') + '/api/agent/tasks/result', {
      agent_token: config.agent_token,
      agent_secret: config.agent_secret,
      task_id: task.id,
      status: result && result.ok === false ? 'failed' : 'done',
      result,
      error: result && result.error ? result.error : null,
    }, 20000).catch(e=>console.error('[warden-agent] task result error', e.message));
  }
  return res.body;
}

async function main(){
  const panel = arg('panel', process.env.WARDEN_PANEL_URL);
  const nodeId = arg('node', process.env.WARDEN_NODE_ID);
  const token = arg('token', process.env.WARDEN_ENROLL_TOKEN);
  const once = process.argv.includes('--once');
  const interval = Number(arg('interval', process.env.WARDEN_HEARTBEAT_INTERVAL || '30')) * 1000;

  let config = loadJson(CONFIG_PATH, {});
  if(panel) config.panel_url = panel;
  if(nodeId) config.node_id = Number(nodeId);
  if(token) config.enroll_token = token;
  if(!config.panel_url) throw new Error('panel_url missing (use --panel URL)');
  saveJson(CONFIG_PATH, config);

  if(!config.agent_token || !config.agent_secret){
    if(!config.enroll_token) throw new Error('enroll_token missing for first enrollment (use --token TOKEN)');
    await enroll(config);
    config = loadJson(CONFIG_PATH, config);
  }

  console.log(`[warden-agent] starting v${VERSION} node=${config.node_id} panel=${config.panel_url}`);
  const tick = async ()=>{
    try {
      const r = await heartbeat(config);
      console.log(`[warden-agent] heartbeat ok tasks=${(r.tasks||[]).length}`);
    } catch(e){
      console.error('[warden-agent] heartbeat error:', e.message);
      // If auth failed, try re-enroll if enroll token still present
      if(/Invalid|Unknown/i.test(e.message) && config.enroll_token){
        try { await enroll(config); config = loadJson(CONFIG_PATH, config); } catch(e2){ console.error('[warden-agent] re-enroll failed:', e2.message); }
      }
    }
  };

  await tick();
  if(once) return;
  setInterval(tick, Math.max(15000, interval));
}

main().catch(e=>{ console.error('[warden-agent] fatal:', e.message); process.exit(1); });
