// Isolated, real Electron main-process restart acceptance. No provider credentials or install.
import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import electron from 'electron';

const stall = process.argv.includes('--stall');
const run = path.resolve(stall ? 'outputs/stall-restart' : 'outputs/handoff-restart', randomUUID());
await fs.mkdir(path.join(run, 'profile'), { recursive: true });
const fixture = path.join(run, 'fixture.cjs');
await build({ entryPoints: [stall ? 'scripts/fixtures/stall-restart.ts' : 'scripts/fixtures/handoff-restart.ts'], bundle: true, platform: 'node',
  format: 'cjs', packages: 'external', outfile: fixture });
const env = { ...process.env, CLF_BRIDGE_PORTS: '0' };
for (const key of Object.keys(env)) if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key];
async function stage(phase, ready) {
  const child = spawn(electron, [fixture, run, phase], { env, stdio: 'inherit', windowsHide: true });
  let exited = false;
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); });
  });
  const timeout = setTimeout(() => { if (!exited) child.kill(); }, 120000);
  try {
    if (ready) {
      while (!exited) {
        if (await fs.stat(path.join(run, ready)).then(() => true, () => false)) {
          assert.ok(child.kill(), 'Could not interrupt isolated Electron process');
          const outcome = await exit;
          assert.ok(outcome.code !== 0 || outcome.signal, 'Expected interrupted process, not a clean completion');
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error(phase + ' exited before its durable checkpoint: ' + JSON.stringify(await exit));
    }
    const outcome = await exit;
    assert.equal(outcome.code, 0, JSON.stringify(outcome));
    assert.equal(outcome.signal, null);
  } finally {
    clearTimeout(timeout);
    if (!exited) child.kill();
  }
}
let passed = false;
try {
  // Initialize the disposable OS-backed pairing gracefully before the two crash tests.
  if (stall) await stage('initialize');
  await stage('seed', 'seed-ready.json');
  await stage('recover', 'recover-ready.json');
  await stage('finish');
  const proof = JSON.parse(await fs.readFile(path.join(run, 'proof.json'), 'utf8'));
  assert.deepEqual(proof, stall ? { actualResult: 76, completedSteps: 3, reloads: 1, sends: 1,
    provider: 'deterministic fixture (not authenticated ChatGPT)' } : { destination: '33333333-3333-4333-8333-333333333333',
    actualResult: 76, completedSteps: 3, provider: 'deterministic fixture (not authenticated ChatGPT)' });
  console.log('PASS isolated ' + (stall ? 'stall' : 'handoff') + ' restart acceptance: ' + JSON.stringify(proof));
  passed = true;
} finally {
  // This path is newly created by this runner, never the installed application's profile.
  if (passed) await fs.rm(run, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    .catch(error => console.warn('Isolated fixture cleanup: ' + error.message));
  else console.error('Isolated failure diagnostics retained at ' + run);
}
