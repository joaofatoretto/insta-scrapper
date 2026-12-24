// O servidor compilado (dist/index.js) por stdio, como o Claude Code o roda: env INSTA_PORT e INSTA_CONFIG_DIR, stdout só com o protocolo.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { EXTENSION_ID, LOCAL_HARD_CAPS } from '@insta/shared';
import { connectFakeExtension, fakeTabStatus, rpcCall, startTestDaemon } from '@insta/daemon/testing';
import type { TestDaemon } from '@insta/daemon/testing';
import { afterEach, describe, expect, it } from 'vitest';

const DIST = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'index.js');
// Aba logada com a conta inventada dos testes (id e handle): ig_status a mostra, sem dicas.
const TAB = fakeTabStatus();

let td: TestDaemon | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  await td?.close();
  client = td = undefined;
});

async function spawnServer(port: number, configDir: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [DIST],
    env: { PATH: process.env.PATH ?? '', INSTA_PORT: String(port), INSTA_CONFIG_DIR: configDir },
    stderr: 'pipe',
  });
  const c = new Client({ name: 'stdio-test', version: '0.0.0' });
  await c.connect(transport);
  return c;
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? '');

describe('servidor MCP compilado por stdio', () => {
  it('o dist existe (o globalSetup compila antes dos testes)', () => {
    expect(existsSync(DIST), 'dist/index.js ausente: rode pnpm --filter @insta/mcp build').toBe(true);
  });

  it('ig_status pelo dist com o daemon real e uma extensão conectada', async () => {
    td = await startTestDaemon({ extensionId: EXTENSION_ID });
    await connectFakeExtension(td.port, { token: td.token, origin: 'chrome-extension://' + EXTENSION_ID, handlers: { ig_status: () => TAB } });
    client = await spawnServer(td.port, td.configDir);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(['ig_status', 'ig_limits', 'get_job', 'list_jobs', 'cancel_job', 'resume_job', 'get_profile', 'list_posts', 'get_post', 'ig_search', 'similar_accounts', 'get_tagged', 'get_comments', 'engaged_audience', 'get_likers', 'get_followers', 'get_following', 'enrich_users', 'filter_users', 'save_leads', 'list_leads', 'lead', 'tag_lead', 'note_lead', 'set_status', 'export_leads', 'draft_dm', 'send_approved', 'engage', 'create_campaign', 'create_follow_up', 'write_messages', 'campaign_status', 'approve_messages', 'pause_campaign', 'resume_campaign', 'campaign_report', 'check_inbox', 'read_thread', 'suppress', 'download_media', 'export_to_video_script']);
    const r = await client.callTool({ name: 'ig_status', arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(JSON.parse(textOf(r))).toEqual({ extensionConnected: true, ...TAB, breaker: { open: false } });
  });

  it('ig_limits de ponta a ponta pelo dist: depois de dois navigates, page_view com 2 usados e o que resta certo', async () => {
    td = await startTestDaemon({ extensionId: EXTENSION_ID });
    const NAV = { method: 'click', ms: 300, totalMs: 1_500, pageId: 'abcdef0123456789abcdef0123456789' };
    await connectFakeExtension(td.port, { token: td.token, origin: 'chrome-extension://' + EXTENSION_ID, handlers: { navigate: () => NAV } });
    for (const url of ['https://www.instagram.com/perfil_inventado/', 'https://www.instagram.com/explore/']) {
      expect((await rpcCall(td.port, td.token, 'navigate', { url })).json.ok).toBe(true);
    }
    client = await spawnServer(td.port, td.configDir);
    const r = await client.callTool({ name: 'ig_limits', arguments: {} });
    expect(r.isError).toBeFalsy();
    const out = textOf(r);
    const cap = LOCAL_HARD_CAPS.page_view; // a config permissiva dos testes usa os tetos absolutos
    expect(out).toContain('page_view: hora 2/' + cap.perHour + ' (resta ' + (cap.perHour - 2) + ') | dia 2/' + cap.perDay + ' (resta ' + (cap.perDay - 2) + ')');
    expect(out).toContain('like: hora 0/' + LOCAL_HARD_CAPS.like.perHour);
    expect(out).toContain('connections_scroll: hora 0/' + LOCAL_HARD_CAPS.connections_scroll.perHour);
    expect(out).toContain('pessoas de seguidores e seguindo: dia 0/500 (resta 500)');
    expect(out).toContain('Horário ativo: dia inteiro (sem janela; fuso UTC)');
    expect(out).toContain('Disjuntor: fechado');
    expect(out).not.toContain('perfil_inventado');
  });

  it('list_jobs e get_job pelo dist: o job criado pelo /rpc aparece e termina', async () => {
    td = await startTestDaemon({ extensionId: EXTENSION_ID });
    // Sem extensão: o profile_probe pausa com EXTENSION_NOT_CONNECTED (nada toca no Instagram).
    const started = await rpcCall(td.port, td.token, 'job_start', { type: 'profile_probe', params: { url: 'https://www.instagram.com/perfil_inventado/' } });
    const id = started.json.result.job.id as string;
    client = await spawnServer(td.port, td.configDir);
    const list = JSON.parse(textOf(await client.callTool({ name: 'list_jobs', arguments: {} })));
    expect(list.jobs.map((j: { id: string }) => j.id)).toEqual([id]);
    const got = JSON.parse(textOf(await client.callTool({ name: 'get_job', arguments: { id, wait_s: 5, rev: 0, fields: ['status'] } })));
    expect(got.job).toMatchObject({ id, type: 'profile_probe', status: 'paused', pauseReason: 'EXTENSION_NOT_CONNECTED' });
    expect(got.job.hint).toContain('Carregue a extensão');
  });

  it('daemon fora do ar: DAEMON_DOWN', async () => {
    td = await startTestDaemon({ extensionId: EXTENSION_ID });
    const { port, configDir } = td;
    await td.daemon.close();
    client = await spawnServer(port, configDir);
    const r = await client.callTool({ name: 'ig_status', arguments: {} });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('DAEMON_DOWN');
  });
});
