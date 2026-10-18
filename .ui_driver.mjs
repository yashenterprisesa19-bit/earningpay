// Driver: spawn the probe, wait for it to freeze, then pause its JS via the
// inspector protocol (works even when the event loop is blocked) and print the
// blocking stack.
import { spawn } from 'child_process';

const child = spawn(process.execPath, ['.ui_probe.mjs'], { stdio: ['ignore', 'pipe', 'pipe'] });
let inspectorUrl = null;
child.stdout.on('data', d => {
  const s = String(d);
  const m = s.match(/INSPECTOR (ws:\/\/\S+)/);
  if (m) inspectorUrl = m[1];
  process.stdout.write('[probe] ' + s);
});
child.stderr.on('data', d => process.stdout.write('[probe-err] ' + d));

for (let i = 0; i < 100 && !inspectorUrl; i++) await new Promise(r => setTimeout(r, 200));
if (!inspectorUrl) { console.log('inspector url never appeared'); child.kill('SIGKILL'); process.exit(2); }
console.log('inspector url:', inspectorUrl);

await new Promise(r => setTimeout(r, 25000));

const ws = new WebSocket(inspectorUrl);
let id = 0;
const send = (method, params = {}) => ws.send(JSON.stringify({ id: ++id, method, params }));
ws.onmessage = e => {
  const m = JSON.parse(String(e.data));
  if (m.method === 'Debugger.paused') {
    console.log('=== PAUSED STACK (top frames) ===');
    for (const f of m.params.callFrames.slice(0, 45)) {
      const loc = f.location || {};
      console.log(`${(f.functionName || '(anonymous)')}  ${(f.url || '').slice(0, 110)}:${(loc.lineNumber ?? 0) + 1}:${(loc.columnNumber ?? 0)}`);
    }
    console.log('=== reason:', m.params.reason, '===');
    try { ws.close(); } catch {}
    child.kill('SIGKILL');
    process.exit(0);
  }
};
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('ws connect failed')); });
console.log('connected; enabling debugger + pausing...');
send('Debugger.enable');
setTimeout(() => send('Debugger.pause'), 1000);
setTimeout(() => { console.log('NO PAUSED EVENT — loop appears healthy'); try { ws.close(); } catch {} child.kill('SIGKILL'); process.exit(2); }, 12000);
