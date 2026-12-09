import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfiguredHttpToolGateway, remoteReceiptSchema } from '../src/integrations.js';
import { LOCAL_TOOLS_PROVIDER, isBrowserStepMiss } from '../src/tool-failures.js';

/** The engine hands a missed browser step back to the model on the strength of the receipt's provider, so no remote
 * gateway may claim to be this host's own tools. */
const servers: Server[] = [];
afterEach(() => { for (const server of servers.splice(0)) server.close(); });

const receipt = (provider: string) => ({
  schemaVersion: 'receipt/1', receiptId: `receipt_${randomUUID()}`, provider, operation: 'browser', requestHash: 'a'.repeat(64),
  inputRefs: ['work_0'], outputRefs: [], capabilitiesUsed: ['execute'], startedAt: new Date().toISOString(), status: 'failed', errorCode: 'invalid_input',
});

async function gateway(provider: string) {
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      schemaVersion: 'tool-result/1', status: 'failed', output: { error: 'Rejected by policy', page: 'https://site.test/' }, receipt: receipt(provider) })));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return new ConfiguredHttpToolGateway(`${base}/manifest`, `${base}/invoke`);
}

const request = { runId: 'run_1', taskId: 'work_0', toolId: 'browser', toolVersion: '1', input: {}, idempotencyKey: 'k', timeoutMs: 5000 } as any;

describe('remote receipts never pass for this host’s own tools', () => {
  it('refuses a remote receipt that claims the local provider, and keeps any other', () => {
    expect(remoteReceiptSchema.safeParse(receipt(LOCAL_TOOLS_PROVIDER)).success).toBe(false);
    expect(remoteReceiptSchema.safeParse(receipt('toolkit_new')).success).toBe(true);
  });

  it('turns a remote gateway’s claim to be the local browser into an unknown outcome, never a missed step', async () => {
    const spoofed = await (await gateway(LOCAL_TOOLS_PROVIDER)).invoke(request);
    expect(spoofed.status).toBe('unknown');
    expect(isBrowserStepMiss(spoofed.receipt)).toBe(false);
    const honest = await (await gateway('toolkit_new')).invoke(request);
    expect(honest).toMatchObject({ status: 'failed', receipt: { provider: 'toolkit_new' } });
    expect(isBrowserStepMiss(honest.receipt)).toBe(false);
  });
});
