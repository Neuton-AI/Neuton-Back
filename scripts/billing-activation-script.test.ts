import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import test from 'node:test';

function runScript(env: { BILLING_ACTIVATION_CONFIRM?: string; PADDLE_CHECKOUT_ENVIRONMENT?: string }) {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, NEUTON_SKIP_ENV_FILES: '1' };
  if (env.BILLING_ACTIVATION_CONFIRM === undefined) delete childEnv.BILLING_ACTIVATION_CONFIRM;
  else childEnv.BILLING_ACTIVATION_CONFIRM = env.BILLING_ACTIVATION_CONFIRM;
  if (env.PADDLE_CHECKOUT_ENVIRONMENT === undefined) delete childEnv.PADDLE_CHECKOUT_ENVIRONMENT;
  else childEnv.PADDLE_CHECKOUT_ENVIRONMENT = env.PADDLE_CHECKOUT_ENVIRONMENT;
  return new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/activate-billing.ts'], {
      env: childEnv, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true,
    });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => { stderr += chunk; });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, stderr }));
  });
}

test('billing activation refuses to run without confirmation or while live checkout is selected', async () => {
  const unconfirmed = await runScript({ BILLING_ACTIVATION_CONFIRM: undefined, PADDLE_CHECKOUT_ENVIRONMENT: undefined });
  assert.equal(unconfirmed.code, 1);
  assert.match(unconfirmed.stderr, /BILLING_ACTIVATION_CONFIRM=1/);

  const live = await runScript({ BILLING_ACTIVATION_CONFIRM: '1', PADDLE_CHECKOUT_ENVIRONMENT: 'live' });
  assert.equal(live.code, 1);
  assert.match(live.stderr, /pointed at live/);
});
