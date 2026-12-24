// A página de revisão num Chromium de verdade (headless, perfil temporário novo, sem rede externa), servida pelo daemon do teste com o build de verdade: o que
// um navegador deixa outra página fazer, e o que cada tecla decide. Pula sozinho (com aviso) se não houver Chromium. Nunca usa um perfil do usuário nem abre o
// Instagram. Fala CDP pelo WebSocket do Node, como packages/extension/test/hook-browser.test.ts.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Method } from '@insta/shared';
import { teardown } from './comments-setup';
import { followUpTextOf, openReview, person, textOf } from './review-setup';
import type { Review } from './review-setup';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

function findChrome(): string | null {
  const env = process.env.INSTA_TEST_CHROME;
  if (env) return existsSync(env) ? env : null;
  if (process.platform !== 'linux') return null;
  const pw = join(homedir(), '.cache', 'ms-playwright');
  const dirs = existsSync(pw) ? readdirSync(pw).sort().reverse() : [];
  return [
    ...dirs.filter((d) => d.startsWith('chromium_headless_shell-')).map((d) => join(pw, d, 'chrome-headless-shell-linux64', 'chrome-headless-shell')),
    ...dirs.filter((d) => /^chromium-\d+$/.test(d)).map((d) => join(pw, d, 'chrome-linux64', 'chrome')),
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].find((p) => existsSync(p)) ?? null;
}
const CHROME = findChrome();
if (!CHROME) console.warn('[review-browser.test] Chromium não encontrado: teste de navegador pulado (defina INSTA_TEST_CHROME).');

/** Uma aba, com o que ela pediu à rede e o que reclamou. */
class Tab {
  #id = 0;
  readonly #pending = new Map<number, (m: any) => void>();
  readonly urls: string[] = [];
  readonly problems: string[] = [];
  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener('message', (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id !== undefined) this.#pending.get(m.id)?.(m);
      else if (m.method === 'Network.requestWillBeSent') this.urls.push(m.params.request.url);
      else if (m.method === 'Runtime.exceptionThrown') this.problems.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
      else if (m.method === 'Log.entryAdded') this.problems.push(m.params.entry.text);
    });
  }
  static async open(port: number, url: string): Promise<Tab> {
    const { webSocketDebuggerUrl } = (await (await fetch('http://127.0.0.1:' + port + '/json/new?about:blank', { method: 'PUT' })).json()) as { webSocketDebuggerUrl: string };
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', () => reject(new Error('CDP não conectou')));
    });
    const tab = new Tab(ws);
    for (const d of ['Runtime', 'Network', 'Page', 'Log']) await tab.send(d + '.enable');
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1200, height: 640, deviceScaleFactor: 1, mobile: false });
    await tab.send('Page.navigate', { url });
    return tab;
  }
  send(method: string, params: object = {}): Promise<any> {
    const id = ++this.#id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.#pending.set(id, (m) => (m.error ? reject(new Error(m.error.message)) : resolve(m.result))));
  }
  async run<T>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  text = (css: string): Promise<string | null> => this.run('document.querySelector(' + JSON.stringify(css) + ')?.textContent ?? null');
  states = (): Promise<string[]> => this.run('[...document.querySelectorAll(".card")].map((c) => c.dataset.state)');
  /** Uma tecla; times > 1 = segurada (as outras vêm como repetição). */
  async key(key: string, { shift = false, times = 1 } = {}): Promise<void> {
    const code = key.length === 1 ? 'Key' + key.toUpperCase() : key;
    const base = { key: shift ? key.toUpperCase() : key, code, modifiers: shift ? 8 : 0, windowsVirtualKeyCode: key === 'Enter' ? 13 : key.toUpperCase().charCodeAt(0) };
    for (let i = 0; i < times; i++) await this.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, ...(key === 'Enter' ? { text: '\r' } : {}), autoRepeat: i > 0 });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }
  close = () => this.ws.close();
}

describe.skipIf(!CHROME)('a página de revisão num navegador', () => {
  let chrome: ChildProcess;
  let port = 0;
  let dir = '';
  let r: Review | undefined;
  const tabs: Tab[] = [];
  const later = (ms = 450) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'insta-review-page-'));
    const src = join(import.meta.dirname, '../review-page');
    await build({ entryPoints: { app: join(src, 'app.ts') }, outdir: dir, bundle: true, platform: 'browser', format: 'iife', target: 'chrome123', charset: 'utf8', logLevel: 'silent' });
    for (const f of ['index.html', 'style.css', 'icon.svg']) copyFileSync(join(src, f), join(dir, f));
    chrome = spawn(CHROME!, ['--headless', '--no-sandbox', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', '--user-data-dir=' + join(dir, 'perfil'), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    port = await new Promise<number>((resolve, reject) => {
      let err = '';
      chrome.stderr!.on('data', (d: Buffer) => {
        err += d.toString();
        const m = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(err);
        if (m) resolve(Number(m[1]));
      });
      chrome.once('exit', () => reject(new Error('o Chromium saiu')));
    });
  });
  afterEach(async () => {
    for (const t of tabs.splice(0)) t.close();
    await r?.td.close();
    r = undefined;
    await teardown();
  });
  afterAll(async () => {
    if (chrome.exitCode === null) {
      const gone = new Promise((resolve) => chrome.once('exit', resolve));
      chrome.kill();
      await gone;
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** before: o que muda no banco antes de a página abrir; cards: quantos rascunhos ela mostra então. */
  async function open({ before, cards, ...opts }: Parameters<typeof openReview>[0] & { before?: (r: Review) => void; cards?: number } = {}): Promise<{ s: Review; tab: Tab }> {
    const s = (r = await openReview({ reviewDir: dir, ...opts }));
    before?.(s);
    const tab = await Tab.open(port, s.origin + '/revisao');
    tabs.push(tab);
    await expect.poll(async () => (await tab.states()).length, { timeout: 15_000 }).toBe(cards ?? opts.people ?? 3);
    await later();
    return { s, tab };
  }

  it('o que vem do Instagram é só texto: nada roda, nada é buscado fora, nenhum link vivo', async () => {
    const evil = '<img src="https://exemplo.com/x.png" onerror="window.__xss=1"><script>window.__xss=1</script>';
    const { s, tab } = await open({ names: { 0: { fullName: evil, biography: evil + ' https://exemplo.com/clique' } } });
    expect(await tab.text('.card h3')).toBe(evil);
    expect(await tab.text('.card .bio')).toContain('https://exemplo.com/clique');
    expect(await tab.run('[typeof window.__xss, document.querySelectorAll(".shell img, .shell script, .shell a, iframe").length, document.cookie, localStorage.length, location.href]')).toEqual(['undefined', 0, '', 0, s.origin + '/revisao']);
    expect(tab.urls.filter((u) => !u.startsWith(s.origin + '/revisao'))).toEqual([]);
    expect(tab.problems).toEqual([]);
    // A sessão não fica em nada que sobreviva à página nem em algo que ela mostre.
    const kept = await tab.run<string>('JSON.stringify([{ ...sessionStorage }, document.documentElement.outerHTML, Object.keys(window)])');
    expect(kept).not.toMatch(/[0-9a-f]{64}/);
  });

  it('A aprova a escolhida e passa à próxima; segurar ou tocar duas vezes não decide sobre a seguinte; Z desfaz', async () => {
    const { s, tab } = await open();
    await tab.key('a', { times: 6 });
    await expect.poll(tab.states).toEqual(['approved', 'draft', 'draft']);
    expect(await tab.text('.card[aria-current] h3')).toBe(person(1).fullName);
    await later();
    await tab.key('r');
    await tab.key('a');
    await expect.poll(tab.states).toEqual(['approved', 'skipped', 'draft']);
    await later();
    expect(await s.counts()).toMatchObject({ approved: 1, draft: 1, skipped: 1 });
    await tab.key('z');
    await expect.poll(tab.states).toEqual(['approved', 'draft', 'draft']);
    await tab.key('z');
    await expect.poll(tab.states).toEqual(['draft', 'draft', 'draft']);
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 3 });
    expect(tab.problems).toEqual([]);
  });

  it('um texto que mudou depois de mostrado não é aprovado: a tela mostra o novo, e só outra decisão o aprova', async () => {
    const { s, tab } = await open();
    const other = 'Ana, este texto foi trocado com a página aberta.';
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(0).id, text: other }] });
    await tab.key('a');
    await expect.poll(() => tab.text('.card .cardnote')).toContain('O texto mudou');
    expect(await tab.text('.card .bubble')).toBe(other);
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 3 });
    await tab.key('k');
    await later();
    await tab.key('a');
    await expect.poll(async () => (await s.counts()).approved).toBe(1);
  });

  it('aprovar em lote pergunta, e só alcança o que apareceu na tela', async () => {
    const { s, tab } = await open({ people: 8 });
    const label = await tab.text('[data-k="all"]');
    const n = Number(/as (\d+)/.exec(label!)?.[1] ?? (label!.includes('a que apareceu') ? 1 : 0));
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(8);
    await tab.key('a', { shift: true });
    expect(await tab.run('document.querySelector("dialog").open')).toBe(true);
    // Um texto trocado fora da tela, com a pergunta aberta, não entra nem atrapalha.
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(7).id, text: 'Hugo, este texto chegou depois da pergunta.' }] });
    expect(await s.counts()).toMatchObject({ approved: 0 });
    // Cada nome vem com o texto que vai, e um Enter a mais só volta.
    expect(await tab.text('dialog .names')).toContain(textOf(0));
    expect(await tab.text('dialog .names')).not.toContain(textOf(7));
    await tab.key('Enter');
    await expect.poll(() => tab.run('document.querySelector("dialog").open')).toBe(false);
    expect(await s.counts()).toMatchObject({ approved: 0 });
    await tab.key('a', { shift: true });
    await tab.run('document.querySelector("dialog .main").click()');
    await expect.poll(async () => (await s.counts()).approved).toBe(n);
    await expect.poll(tab.states).toEqual(Array.from({ length: 8 }, (_, i) => (i < n ? 'approved' : 'draft')));
  });

  it('o texto novo que entra no lugar do recusado também espera: um toque duplo não o aprova', async () => {
    const { s, tab } = await open({ people: 1 });
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(0).id, text: 'Ana, trocado sem ninguém ver.' }] });
    await tab.key('a');
    await expect.poll(() => tab.text('.card .bubble')).toBe('Ana, trocado sem ninguém ver.');
    await tab.key('a');
    await later();
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 1 });
    await tab.key('a');
    await expect.poll(async () => (await s.counts()).approved).toBe(1);
  });

  it('um clique duplo decide sobre uma pessoa só, mesmo com a próxima vindo para baixo do ponteiro', async () => {
    const { s, tab } = await open({ people: 6 });
    for (let i = 0; i < 3; i++) {
      const [x, y] = await tab.run<[number, number]>('(() => { const r = document.querySelector(".card[aria-current] [data-k=approve]").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
      for (const clickCount of [1, 2]) {
        for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });
        await later(60);
      }
      await later();
      expect((await s.counts()).approved, 'clique ' + i).toBe(i + 1);
    }
  });

  it('A não aprova uma mensagem que ainda não apareceu: mostra, e só a próxima tecla vale', async () => {
    const { s, tab } = await open({ people: 5, before: (r) => {
      for (const i of [0, 1, 2]) r.store.db.sql.prepare("UPDATE messages SET status = 'uncertain', code = 'SEND_UNCERTAIN', sending_at = updated_at WHERE user_id = ?").run(person(i).id);
    }, cards: 2 });
    expect(await tab.text('[data-k="all"]')).toBeNull();
    await tab.key('a');
    await later();
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 2 });
    await tab.key('a');
    await expect.poll(async () => (await s.counts()).approved).toBe(1);
  });

  it('um envio incerto: segurar Enter não responde à própria pergunta, que diz de quem é', async () => {
    const { s, tab } = await open({ people: 2, before: (r) => void r.store.db.sql.prepare("UPDATE messages SET status = 'uncertain', code = 'SEND_UNCERTAIN', sending_at = updated_at WHERE user_id = ?").run(person(0).id), cards: 1 });
    await tab.run('document.querySelector("[data-k^=no-]").focus()');
    await tab.key('Enter', { times: 8 });
    await later();
    expect(await s.counts()).toMatchObject({ uncertain: 1, failed: 0 });
    if (!(await tab.run<boolean>('document.querySelector("dialog").open'))) await tab.run('document.querySelector("[data-k^=no-]").click()');
    expect(await tab.text('dialog')).toContain(person(0).fullName);
    expect(await tab.run('document.activeElement.textContent')).toBe('Voltar');
    await tab.run('document.querySelector("dialog .main").click()');
    await expect.poll(async () => (await s.counts()).failed).toBe(1);
    expect(await tab.run('[...document.querySelectorAll("button")].some((b) => /enviar de novo|reenviar/i.test(b.textContent))')).toBe(false);
  });

  it('editada e aprovada por outro caminho: a tela mostra o texto que vale, não o que ela tinha', async () => {
    const { s, tab } = await open();
    const { entries } = await s.drafts();
    const id = entries[0]!.messageId!;
    const other = 'Ana, o texto aprovado foi este outro.';
    const edited = (await s.op('edit', { id, text: other })).result;
    await s.op('approve', { campaign: s.campaign, reviews: [edited.review], ids: [id] });
    await tab.key('a');
    await expect.poll(() => tab.text('.card .bubble')).toBe(other);
    await expect.poll(tab.states).toEqual(['approved', 'draft', 'draft']);
    expect(await tab.text('.card .cardnote')).toContain('o que vale é este');
    // E, já aprovada na tela, mudar de novo por fora também aparece.
    await s.op('edit', { id, text: 'Ana, terceira versão.' });
    await expect.poll(() => tab.text('.card .bubble'), { timeout: 10_000 }).toBe('Ana, terceira versão.');
    expect(await tab.states()).toEqual(['draft', 'draft', 'draft']);
  });

  it('um salvamento sem resposta: a tela não diz que falhou nem trava, e mostra o que ficou gravado', async () => {
    const { s, tab } = await open();
    await tab.run('(() => { const real = window.fetch; window.fetch = async (u, i) => { const r = await real(u, i); if (String(u).endsWith("/edit")) { window.fetch = real; throw new TypeError("x"); } return r; }; })()');
    await tab.key('e');
    await tab.run('document.activeElement.select()');
    await tab.send('Input.insertText', { text: 'Ana, salvo sem resposta.' });
    await tab.run('document.querySelector(".save").click()');
    await expect.poll(() => tab.text('.msg .cardnote')).toContain('pode ter sido salvo');
    await expect.poll(() => tab.text('.alert h2'), { timeout: 15_000 }).toBeNull();
    await tab.key('Escape');
    await expect.poll(() => tab.text('.card .bubble')).toBe('Ana, salvo sem resposta.');
    expect((await s.drafts()).entries[0]!.text).toBe('Ana, salvo sem resposta.');
    await later();
    await tab.key('a');
    await expect.poll(async () => (await s.counts()).approved).toBe(1);
  });

  it('um rascunho que está na tela sai da fila quando a pessoa entra na supressão', async () => {
    const { s, tab } = await open();
    await s.rpc(Method.suppression_add, { target: { userId: person(2).id }, reason: 'opt_out' });
    await expect.poll(tab.states, { timeout: 10_000 }).toEqual(['draft', 'draft', 'skipped']);
    expect(await tab.text('.card:nth-child(3) .msg')).toContain('lista de supressão');
    expect(await tab.run('document.querySelectorAll(".card:nth-child(3) .acts button").length')).toBe(0);
  });

  it('num lote, quem já saiu ou foi recusada por outro caminho aparece como está, e a tela conta cada caso', async () => {
    const { s, tab } = await open({ people: 2 });
    s.leads.setStatus(person(1).id, 'descartado', 'não é o perfil');
    const id = (await s.drafts()).entries[0]!.messageId!;
    s.store.db.sql.prepare("UPDATE messages SET status = 'sent', sent_at = updated_at WHERE id = ?").run(id);
    await tab.key('a');
    await expect.poll(tab.states).toEqual(['sent', 'draft']);
    await later();
    await tab.key('a');
    await expect.poll(() => tab.text('.card:nth-child(2) .cardnote')).toContain('Não foi aprovada');
    expect(await tab.text('.said p')).toContain('Não foi aprovada');
    // Com um texto aberto, o lote não pergunta nada.
    await tab.key('e');
    await expect.poll(() => tab.run('document.activeElement.tagName')).toBe('TEXTAREA');
    await tab.run('document.querySelector(".card").focus()');
    await tab.key('a', { shift: true });
    expect(await tab.run('document.querySelector("dialog").open')).toBe(false);
  });

  it('editar: as teclas vão para o texto, o recusado fica na caixa com o motivo, e o salvo é o que está no banco', async () => {
    const { s, tab } = await open();
    await tab.key('e');
    await expect.poll(() => tab.run('document.activeElement.tagName')).toBe('TEXTAREA');
    const type = async (text: string) => {
      await tab.run('document.activeElement.select()');
      await tab.send('Input.insertText', { text });
      await tab.run('document.querySelector(".save").click()');
    };
    await type('Ana, veja exemplo.com');
    await expect.poll(() => tab.text('.msg .cardnote')).toContain('link');
    expect(await tab.run('document.querySelector("textarea").value')).toBe('Ana, veja exemplo.com');
    expect((await s.drafts()).entries[0]!.text).toBe(textOf(0));
    await type('Ana, um texto só para você.');
    await expect.poll(() => tab.text('.card .bubble')).toBe('Ana, um texto só para você.');
    expect((await s.drafts()).entries[0]!.text).toBe('Ana, um texto só para você.');
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 3 });
  });

  const report = async (tab: Tab): Promise<void> => {
    await tab.run('document.querySelector("[data-k=view-report]").click()');
    await expect.poll(() => tab.text('.report .figures')).not.toBeNull();
  };

  it('relatório: com pouca gente só a conta, sem porcentagem; e nenhuma tecla decide nada com ele aberto', async () => {
    const { s, tab } = await open({ before: (r) => {
      for (const i of [0, 1]) r.sent(i);
      r.leads.markReplied(person(0).id, 'respondeu');
    }, cards: 1 });
    await report(tab);
    const text = (await tab.text('.report'))!;
    expect(text).toContain('1 de 2');
    expect(text).toContain('amostra pequena');
    expect(text).not.toContain('%');
    expect(text).toContain('nunca foi lido por inteiro');
    expect(await tab.text('[data-k=view-report]')).toBe('Relatório');
    for (const [k, shift] of [['j'], ['k'], ['a'], ['r'], ['e'], ['a', true], ['z']] as [string, boolean?][]) await tab.key(k, { shift: shift === true });
    await later();
    expect(await tab.run('[document.querySelector("dialog").open, document.querySelectorAll(".card, .foot, textarea").length, document.querySelector("#bar").hidden]')).toEqual([false, 0, true]);
    expect(await s.counts()).toMatchObject({ draft: 1, approved: 0, skipped: 0, sent: 2 });
    // Outro envio aparece sozinho; todas as campanhas, a um clique.
    s.sent(2);
    await expect.poll(() => tab.text('.report .figures'), { timeout: 10_000 }).toContain('1 de 3');
    expect(await tab.text('.report')).not.toContain('Por campanha');
    await tab.run('document.querySelector("[data-k=rep-all]").click()');
    await expect.poll(() => tab.text('.report')).toContain('Por campanha');
    expect(tab.problems).toEqual([]);
  });

  it('relatório: um texto pela metade não se perde, e de volta à revisão as teclas valem de novo', async () => {
    const { s, tab } = await open({ people: 2, before: (r) => r.sent(0), cards: 1 });
    await tab.key('e');
    await tab.send('Input.insertText', { text: ' Mais um pedaço.' });
    await tab.run('document.querySelector("[data-k=view-report]").click()');
    expect(await tab.run('document.querySelector("textarea").value')).toBe(textOf(1) + ' Mais um pedaço.');
    expect(await tab.text('.report')).toBeNull();
    await tab.key('Escape');
    await report(tab);
    await tab.run('document.querySelector("[data-k=view-draft]").click()');
    await expect.poll(tab.states).toEqual(['draft']);
    await later();
    await tab.key('a');
    await expect.poll(async () => (await s.counts()).approved).toBe(1);
  });

  it('relatório: com 30 pessoas ou mais, a taxa vem com a faixa e a conta; sem envio nenhum, ele diz isso', async () => {
    const { tab } = await open({ people: 40, before: (r) => {
      for (let i = 0; i < 40; i++) r.sent(i);
      for (const i of [0, 1, 2]) r.leads.markReplied(person(i).id, 'respondeu');
    }, cards: 0 });
    await report(tab);
    expect(await tab.text('.report .figures')).toContain('3 de 40');
    expect(await tab.text('.report .figures')).toContain('7,5% (de 2,6% a 19,9%)');
    expect(await tab.text('.report .figures')).not.toContain('amostra pequena');
  });

  it('relatório vazio: diz que nada saiu, sem número nenhum', async () => {
    const { tab } = await open();
    await tab.run('document.querySelector("[data-k=view-report]").click()');
    await expect.poll(() => tab.text('.report .empty h3')).toBe('Nenhuma mensagem enviada ainda');
    expect(await tab.text('.report .figures')).toBeNull();
  });

  it('follow-up: o cartão mostra os dois textos, também na edição, diz quando pode sair, e A aprova só o novo', async () => {
    let id = '';
    const { s, tab } = await open({ people: 2, before: (r) => {
      r.sent(0, 1);
      r.sent(1, 6);
      // A retenção já apagou o texto da segunda.
      id = r.followUp([0, 1]);
      r.store.db.sql.prepare("UPDATE messages SET text = NULL WHERE user_id = ? AND status = 'sent'").run(person(1).id);
    } });
    expect(await tab.text('#head')).toContain('Follow-up de Teste');
    expect(await tab.text('.card .earlier blockquote')).toBe(textOf(0));
    expect(await tab.text('.card .earlier')).toContain('já enviada');
    expect(await tab.text('.card .bubble')).toBe(followUpTextOf(0));
    expect(await tab.text('.card .which')).toBe('Follow-up para aprovar');
    expect(await tab.text('.card .msg')).toMatch(/Só sai .* ou depois/);
    expect(await tab.text('.card:nth-child(2) .earlier')).toContain('já foi apagado');
    expect(await tab.text('.card:nth-child(2) .msg')).not.toContain('Só sai');
    await tab.key('e');
    expect(await tab.text('.card .earlier blockquote')).toBe(textOf(0));
    await tab.key('Escape');
    await later();
    await tab.key('a');
    await expect.poll(async () => (await s.rpc(Method.campaign_get, { campaign: id })).result.campaign.counts.approved).toBe(1);
    await report(tab);
    expect(await tab.text('.report')).toContain('Este é o relatório de Teste');
  });

  it('fechada a revisão, a tela para e diz como voltar; aberta de novo, segue de onde estava', async () => {
    const { s, tab } = await open();
    await s.hold(false);
    await tab.key('a');
    await expect.poll(() => tab.text('.alert h2')).toBe('A revisão está fechada');
    expect(await s.counts()).toMatchObject({ approved: 0 });
    await s.hold();
    await expect.poll(() => tab.text('.alert h2'), { timeout: 15_000 }).toBeNull();
    expect(await tab.states()).toEqual(['draft', 'draft', 'draft']);
  });

  it('outra página do mesmo navegador não lê a página, não ganha sessão, não aprova e não a põe num quadro', async () => {
    const { s } = await open();
    const { entries, review } = await s.drafts();
    const site = http.createServer((_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>outra</title>'));
    await new Promise<void>((resolve) => site.listen(0, '127.0.0.1', resolve));
    try {
      // Outra porta de 127.0.0.1 é o caso mais perto: mesmo "site", outra origem.
      const tab = await Tab.open(port, 'http://127.0.0.1:' + (site.address() as AddressInfo).port + '/');
      tabs.push(tab);
      await expect.poll(() => tab.run('document.title')).toBe('outra');
      const body = JSON.stringify({ campaign: s.campaign, reviews: [review], ids: [entries[0]!.messageId] });
      const out = await tab.run<Record<string, unknown>>(`(async () => {
        const at = ${JSON.stringify(s.origin)};
        const ask = async (path, init) => { try { const r = await fetch(at + path, init); return r.type + ' ' + (await r.text()).length; } catch (e) { return 'recusado'; } };
        const json = { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ${s.token}' }, body: ${JSON.stringify(body)} };
        const frame = document.createElement('iframe');
        const framed = new Promise((resolve) => { frame.onload = () => { try { resolve(String(frame.contentDocument)); } catch { resolve('fechado'); } }; });
        frame.src = at + '/revisao';
        document.body.append(frame);
        return {
          page: await ask('/revisao', {}), session: await ask('/revisao/api/session', { ...json, body: '{}' }), approve: await ask('/revisao/api/approve', json),
          simple: await ask('/revisao/api/session', { method: 'POST', mode: 'no-cors', body: '{}' }), plain: await ask('/revisao/api/approve', { method: 'POST', mode: 'no-cors', body: json.body }),
          script: await new Promise((resolve) => { const x = document.createElement('script'); x.src = at + '/revisao/app.js'; x.onload = () => resolve('rodou'); x.onerror = () => resolve('recusado'); document.head.append(x); }),
          framed: await framed,
        };
      })()`);
      expect(out).toMatchObject({ page: 'recusado', session: 'recusado', approve: 'recusado', script: 'recusado', framed: 'null' });
      for (const k of ['simple', 'plain']) expect(['recusado', 'opaque 0']).toContain(out[k]);
      expect(await s.counts()).toMatchObject({ approved: 0, draft: 3 });
    } finally {
      site.closeAllConnections();
      await new Promise((resolve) => site.close(resolve));
    }
  });
});
