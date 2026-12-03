import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryRunRepository } from '../src/adapters/in-memory-run-repository.js';
import { DockerSandbox, SandboxUnreachable } from '../src/docker-sandbox.js';
import type { ToolGateway } from '../src/integrations.js';
import { CombinedToolGateway, LocalToolGateway } from '../src/local-tools.js';
import { digest } from '../src/runtime/digest.js';
import { AgentEngine } from '../src/runtime/engine.js';
import type { ModelAdapter } from '../src/runtime/model.js';

// What happened on 2026-12-01: the default sandbox host refused SSH, listing tools asked it for its image, and every Run
// with tools failed before it was created, including routines that only search and fetch web pages.
const image = `sha256:${'a'.repeat(64)}`;
const refused = () => new SandboxUnreachable('instabox', 'git@instabox: Permission denied (publickey).\n');
const model = (): ModelAdapter => ({ pin: { model: 'fixture', endpoint: 'http://127.0.0.1', promptVersion: 'fixture/1' }, complete: vi.fn() });
const remote: ToolGateway = {
  listTools: async () => [{ id: 'web-search', version: '1', capabilities: ['read', 'network'], inputSchema: {}, outputSchema: {} }],
  invoke: async () => { throw new Error('unused'); },
};

let root: string, filename: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'aeeis-sandbox-outage-')); filename = join(root, 'tools.json'); });
afterEach(async () => { vi.restoreAllMocks(); await rm(root, { recursive: true, force: true }); });

describe('tool listing while a sandbox host is down', () => {
  let gateway: LocalToolGateway;
  beforeEach(async () => {
    await writeFile(filename, JSON.stringify({ schemaVersion: 'local-tools/1', workspaceRoot: 'work', stateDirectory: 'state', tools: ['shell', 'python', 'web-fetch'], defaultAllowedTools: ['shell', 'web-fetch'], webHosts: ['example.com'] }));
    gateway = await LocalToolGateway.load(filename);
  });
  afterEach(async () => { await gateway.close(); });

  it('lists every tool without reaching the host, with the same digest whatever the host does', async () => {
    const identity = vi.spyOn(DockerSandbox.prototype, 'imageId').mockRejectedValue(refused());
    const combined = new CombinedToolGateway([gateway, remote]);
    const down = await combined.listTools();
    expect(down.map(tool => `${tool.id}@${tool.version}`)).toEqual(['shell@3', 'python@3', 'web-fetch@1', 'web-search@1']);
    identity.mockResolvedValue(image);
    const up = await combined.listTools();
    identity.mockResolvedValue(`sha256:${'b'.repeat(64)}`);
    expect(digest(await combined.listTools())).toBe(digest(down));
    expect(digest(up)).toBe(digest(down));
    expect(identity).not.toHaveBeenCalled();
  });

  it('creates a Run with only web tools, and refuses one that asks for shell with the host named', async () => {
    const identity = vi.spyOn(DockerSandbox.prototype, 'imageId').mockRejectedValue(refused());
    const repository = new InMemoryRunRepository(), tools = new CombinedToolGateway([gateway, remote]);
    const engine = new AgentEngine(repository, { model: model(), tools });
    const run = await engine.create({ goal: '搜一下今天的新闻', allowedTools: ['web-search@1', 'web-fetch@1'] });
    expect(run.approvedTools?.map(tool => tool.id)).toEqual(['web-search', 'web-fetch']);
    expect(identity).not.toHaveBeenCalled();
    // Execution compares the manifest digest with the one approved; it must not flap when the host comes back.
    identity.mockResolvedValue(image);
    expect(digest(await tools.listTools())).toBe(run.toolManifestDigest);

    identity.mockRejectedValue(refused());
    await expect(engine.create({ goal: '跑个脚本', allowedTools: ['web-fetch@1', 'shell'] }))
      .rejects.toThrow(/Sandbox host "default" is unavailable, so shell cannot run right now: .*instabox/);
    expect((await repository.list()).map(item => item.id)).toEqual([run.id]);

    identity.mockResolvedValue(image);
    const shell = await engine.create({ goal: '跑个脚本', allowedTools: ['shell'] });
    expect(shell.toolManifestDigest).toBe(run.toolManifestDigest);
  });
});

describe('the code-tool check uses the host the user is assigned to', () => {
  it('lets a user on a working host run shell while the default host is down', async () => {
    await writeFile(filename, JSON.stringify({
      schemaVersion: 'local-tools/1', workspaceRoot: 'work', stateDirectory: 'state', tools: ['shell', 'web-fetch'], defaultAllowedTools: [], webHosts: [],
      hosts: { instabox: { ssh: 'instabox' }, vps: { ssh: 'vps' } }, assign: { default: 'instabox', principals: { 'team-a/alice': 'vps' } },
    }));
    const gateway = await LocalToolGateway.load(filename);
    gateway.principalOf = async () => undefined;
    try {
      const reached: string[] = [];
      vi.spyOn(DockerSandbox.prototype, 'imageId').mockImplementation(async function (this: DockerSandbox) {
        const host = (this as unknown as { config: { ssh: string } }).config.ssh; reached.push(host);
        if (host === 'instabox') throw refused();
        return image;
      });
      await gateway.checkTools(['shell'], { tenantId: 'team-a', owner: 'alice' });
      await expect(gateway.checkTools(['shell'], { tenantId: 'team-a', owner: 'bob' })).rejects.toThrow('Sandbox host "instabox" is unavailable, so shell cannot run right now');
      await gateway.checkTools(['web-fetch', 'web-search'], { tenantId: 'team-a', owner: 'bob' });
      expect(reached).toEqual(['vps', 'instabox']);
    } finally { await gateway.close(); }
  });
});
