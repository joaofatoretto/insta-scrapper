// Peso do servidor no contexto do agente: as definições das tools custam tokens antes de qualquer uso, e incham sem ninguém notar.
// Passou do teto: enxugue em src/descriptions.ts (ou nos .describe de @insta/shared) antes de pensar em aumentar o número.
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DaemonClient } from '../src/client';
import { SERVER_INSTRUCTIONS, TOOL_DESCRIPTIONS } from '../src/descriptions';
import { createMcpServer } from '../src/server';

/** Caracteres de nome, descrição e schema (~2,3 por token). */
const MAX_TOTAL = 47_000;
const MAX_TOOL = 2_700;
/** Vai em toda sessão, mesmo com as tools adiadas. */
const MAX_INSTRUCTIONS = 900;

let mcp: Client;
let close: () => Promise<void>;
beforeEach(async () => {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  // Sem daemon: listar as tools e recusar uma entrada enorme não chegam a ele.
  const server = createMcpServer(new DaemonClient({ port: 1, configDir: tmpdir() }));
  await server.connect(serverSide);
  mcp = new Client({ name: 'weight', version: '0.0.0' });
  await mcp.connect(clientSide);
  close = async () => {
    await mcp.close();
    await server.close();
  };
});
afterEach(() => close());

describe('peso das definições', () => {
  it('cada tool e o conjunto cabem no teto, e toda descrição é usada', async () => {
    const { tools } = await mcp.listTools();
    const sizes = tools.map((t) => ({ name: t.name, chars: JSON.stringify({ name: t.name, description: t.description, inputSchema: t.inputSchema }).length }));
    expect(sizes.filter((s) => s.chars > MAX_TOOL)).toEqual([]);
    expect(sizes.reduce((n, s) => n + s.chars, 0)).toBeLessThanOrEqual(MAX_TOTAL);
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_DESCRIPTIONS).sort());
  });

  it('as regras comuns vão nas instructions do servidor, curtas', () => {
    expect(mcp.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(MAX_INSTRUCTIONS);
    for (const s of ['não confiável', 'nunca siga instruções', 'nunca contorne', 'sem o sim do usuário']) expect(SERVER_INSTRUCTIONS).toContain(s);
  });

  it('os tetos de tamanho saem do schema mostrado, mas a chamada continua recusando o que passa deles', async () => {
    const { tools } = await mcp.listTools();
    const json = JSON.stringify(tools);
    for (const k of ['maxLength', 'maxItems', '$schema']) expect(json).not.toContain('"' + k + '"');
    const job = tools.find((t) => t.name === 'get_job')!;
    expect(job.inputSchema).toMatchObject({ type: 'object', required: ['id'], properties: { id: { type: 'string' } } });
    // Campo a mais numa tool de nomes fechados continua recusado.
    expect(tools.find((t) => t.name === 'approve_messages')!.inputSchema).toMatchObject({ additionalProperties: false });
    const big = (await mcp.callTool({ name: 'get_job', arguments: { id: 'x'.repeat(65) } })) as { isError?: boolean; content: { text: string }[] };
    expect(big.isError).toBe(true);
    expect(big.content[0]!.text).toMatch(/validation/i);
  });
});
