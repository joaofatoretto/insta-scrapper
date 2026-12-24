// Uma campanha inventada e a página de revisão aberta, para os testes da sessão 6.4. Sem extensão ligada nada pode sair.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Method, REVIEW_PATH } from '@insta/shared';
import type { CampaignGetResult } from '@insta/shared';
import { Campaigns, Leads } from '../src/index';
import { httpRequest, rpcCall, startTestDaemon } from '../src/testing';
import type { DaemonOptions } from '../src/index';
import { tempDir } from './comments-setup';
import { user } from './ig-builders';

const NAMES = ['Ana', 'Bia', 'Caio', 'Davi', 'Eva', 'Fábio', 'Gil', 'Hugo'];
const TOPICS = ['cerâmica', 'violão', 'bordado', 'marcenaria', 'jardinagem', 'aquarela', 'panificação', 'fotografia'];
export const person = (i: number) => ({ id: String(2_000_000_010 + i), username: 'pessoa' + i + '_exemplo', fullName: NAMES[i]! + ' Exemplo' });
export const textOf = (i: number) => 'Oi, ' + NAMES[i] + '! Adorei seus vídeos de ' + TOPICS[i] + '. Posso te mostrar uma ideia?';

/** Uma pasta com os arquivos que o build deixaria, vazios. Quem usa chama teardown (comments-setup) no fim. */
export function fakeDir(): string {
  const dir = tempDir();
  for (const f of ['index.html', 'app.js', 'style.css', 'icon.svg']) writeFileSync(join(dir, f), '/* ' + f + ' */');
  return dir;
}

export async function openReview(opts: { people?: number; reviewDir?: string; daemon?: Partial<DaemonOptions>; names?: Record<number, { fullName: string; biography: string }> } = {}) {
  const td = await startTestDaemon({ reviewDir: opts.reviewDir ?? fakeDir(), ...opts.daemon });
  const { store } = td.daemon;
  store.upsertAccount('9000000001', 'conta_teste_a');
  const leads = new Leads(store);
  const n = opts.people ?? 3;
  const who = Array.from({ length: n }, (_, i) => person(i));
  who.forEach((p, i) => {
    store.upsertUser(user(p.id, p.username, { fullName: p.fullName, followerCount: 1_200, ...opts.names?.[i] }));
    leads.save(p.id, { interaction: 'manual' });
  });
  const box = new Campaigns(store);
  const made = box.create({ name: 'Teste', baseText: 'Oi {nome}! Vi seu trabalho e queria te mostrar uma ideia.', leads: who.map((p) => p.id), accountId: '9000000001' });
  if (!made.ok) throw new Error(made.message);
  who.forEach((p, i) => {
    const w = box.write(made.campaign, p.id, textOf(i));
    if (!w.ok) throw new Error(w.message);
  });
  const rpc = async (method: string, params: unknown = {}): Promise<any> => (await rpcCall(td.port, td.token, method, params)).json;
  const holder = randomBytes(8).toString('hex');
  const hold = (on = true) => rpc(Method.review_hold, { holder, on });
  await hold();
  const origin = 'http://127.0.0.1:' + td.port;
  /** Um pedido como o navegador o manda da própria página; headers sobrescreve. */
  const post = (name: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    httpRequest(td.port, { method: 'POST', path: REVIEW_PATH + '/api/' + name, headers: { Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const session = async (): Promise<string> => (await post('session')).json.result.token;
  const token = await session();
  const op = async (name: string, body: unknown = {}): Promise<any> => (await post(name, body, { Authorization: 'Bearer ' + token })).json;
  const drafts = async (): Promise<CampaignGetResult> => (await op('messages', { campaign: made.campaign.id, show: 'draft', offset: 0 })).result;
  const counts = async () => (await rpc(Method.campaign_get, { campaign: 'Teste' })).result.campaign.counts;
  return { td, store, leads, box, campaign: made.campaign.id, rpc, hold, origin, post, session, token, op, drafts, counts };
}
export type Review = Awaited<ReturnType<typeof openReview>>;
