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
import { suppress } from '../src/index';
import { SETTLE_MS, follow, lose, unread } from '../review-page/reading';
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
  /** first: roda na página antes do código dela, também depois de recarregar. */
  static async open(port: number, url: string, height = 640, first?: string): Promise<Tab> {
    const { webSocketDebuggerUrl } = (await (await fetch('http://127.0.0.1:' + port + '/json/new?about:blank', { method: 'PUT' })).json()) as { webSocketDebuggerUrl: string };
    const ws = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', () => reject(new Error('CDP não conectou')));
    });
    const tab = new Tab(ws);
    for (const d of ['Runtime', 'Network', 'Page', 'Log']) await tab.send(d + '.enable');
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1200, height, deviceScaleFactor: 1, mobile: false });
    if (first !== undefined) await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: first });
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
  /** O bastante para uma mensagem à vista ficar lida (350 ms parada) e para uma decisão valer. */
  const later = (ms = 500) => new Promise((resolve) => setTimeout(resolve, ms));
  /** A página sempre abre em "Todas". Entra em "Uma por vez" pelo botão, assim que ele aparece: antes de qualquer linha ficar 350 ms à vista, nada foi lido na folha. */
  const ONE_BY_ONE = 'new MutationObserver((_, o) => { const b = document.querySelector("[data-k=mode-one]"); if (b) { o.disconnect(); b.click(); } }).observe(document, { childList: true, subtree: true })';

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

  /** before: o que muda no banco antes de a página abrir; cards: quantos rascunhos ela tem então; height: o da janela; all: fica em "Todas", como a página abre. */
  async function open({ before, cards, height, all = false, ...opts }: Parameters<typeof openReview>[0] & { before?: (r: Review) => void; cards?: number; height?: number; all?: boolean } = {}): Promise<{ s: Review; tab: Tab }> {
    const s = (r = await openReview({ reviewDir: dir, ...opts }));
    before?.(s);
    const tab = await Tab.open(port, s.origin + '/revisao', height, all ? undefined : ONE_BY_ONE);
    tabs.push(tab);
    await expect.poll(async () => (await tab.states()).length, { timeout: 15_000 }).toBe(cards ?? opts.people ?? 3);
    if ((cards ?? opts.people ?? 3) > 0) await expect.poll(() => tab.run('document.body.dataset.kind')).toBe(all ? 'all' : 'one');
    await later();
    return { s, tab };
  }

  const size = (tab: Tab, width: number, height: number): Promise<unknown> => tab.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  /** Um clique de verdade, no meio do que o seletor acha. */
  const press = async (tab: Tab, css: string): Promise<void> => {
    const [x, y] = await tab.run<[number, number]>('(() => { const r = document.querySelector(' + JSON.stringify(css) + ').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
    for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  };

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
    // Três foram escolhidas, uma de cada vez; as outras cinco estão carregadas, mas nunca apareceram.
    for (let i = 0; i < 2; i++) {
      await tab.key('j');
      await later();
    }
    const n = 3;
    expect(await tab.text('.side [data-k="some"]')).toContain('Aprovar as 3 já vistas');
    // Numa tela estreita, a lista de nomes é um painel: o mesmo lote, e a tecla vale com ele aberto.
    await size(tab, 390, 640);
    await press(tab, '[data-k=queue]');
    expect(await tab.text('#panel [data-k="all"]')).toContain('Aprovar as 3 já vistas');
    await tab.key('a', { shift: true });
    expect(await tab.run('document.querySelector("dialog").open')).toBe(true);
    // Um texto trocado fora da tela, com a pergunta aberta, não entra nem atrapalha.
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(7).id, text: 'Hugo, este texto chegou depois da pergunta.' }] });
    expect(await s.counts()).toMatchObject({ approved: 0 });
    // Cada nome vem com o texto que vai, e um Enter a mais só volta.
    expect(await tab.text('dialog .names')).toContain(textOf(0));
    for (const i of [3, 4, 5, 6, 7]) expect(await tab.text('dialog .names')).not.toContain(textOf(i));
    expect(await tab.text('dialog')).toContain('As 5 mensagens que você ainda não viu ficam de fora.');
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
    }, cards: 2, all: true });
    // Os três avisos empurram a folha para baixo da barra.
    expect(await tab.run('document.querySelector(".card .bubble").getBoundingClientRect().top > document.querySelector("#all").getBoundingClientRect().top')).toBe(true);
    await tab.key('a', { shift: true });
    expect(await tab.run('document.querySelector("dialog").open')).toBe(false);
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
    await tab.run('document.querySelector(".card[aria-current]").focus()');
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

  // Uma mensagem por vez, com as ações presas embaixo: ver os botões já não prova que o texto foi lido.
  const LONG = 'Vi o seu trabalho com calma e queria contar o que notei nele. '.repeat(6) + 'Podemos conversar?';
  const long = (...who: number[]) => (r: Review): void => {
    for (const i of who) {
      const w = r.box.write(r.box.find('Teste')!, person(i).id, textOf(i) + ' ' + LONG);
      if (!w.ok) throw new Error(w.message);
    }
  };
  const label = (tab: Tab) => tab.text('.card[aria-current] [data-k=approve] span');
  const APPROVE = '.card[aria-current] [data-k=approve]';
  /** Pede para aprovar até o texto ter aparecido inteiro; cada pedido antes disso só anda na leitura. */
  const readAll = async (tab: Tab, go: () => Promise<void>, still: () => Promise<void>): Promise<number> => {
    let n = 0;
    while ((await label(tab)) === 'Ler até o fim') {
      expect(++n, 'a leitura não anda').toBeLessThan(12);
      const before = await tab.run<number>('scrollY');
      await go();
      await later();
      expect(await tab.run('scrollY'), 'o pedido ' + n + ' não andou').not.toBe(before);
      await still();
    }
    return n;
  };
  /** Rola aos poucos, como quem lê: cada linha fica à vista por mais de um passo. */
  const scrollDown = async (tab: Tab): Promise<void> => {
    for (let i = 0; i < 8; i++) {
      await tab.run('scrollBy(0, 100)');
      await later();
    }
  };

  it('um texto que não coube na tela não é aprovado, nem por A nem pelo botão, até o fim dele aparecer', async () => {
    const { s, tab } = await open({ people: 2, height: 480, before: long(0, 1) });
    for (const [i, go] of [() => tab.key('a'), () => press(tab, APPROVE)].entries()) {
      await expect.poll(() => label(tab)).toBe('Ler até o fim');
      expect(await tab.run('scrollY')).toBe(0);
      // Esperar não basta: o fim continua fora da tela.
      await later(900);
      await readAll(tab, go, async () => expect((await s.counts()).approved, 'antes de ler, ' + i).toBe(i));
      expect(await tab.text('.said p')).toBe('Leia a mensagem até o fim e aprove de novo.');
      expect(await tab.run('scrollY')).toBeGreaterThan(0);
      await go();
      await expect.poll(async () => (await s.counts()).approved, { message: 'depois de ler, ' + i }).toBe(i + 1);
    }
  });

  // O primeiro envio na fila faz aparecer o aviso do Chrome fechado, que empurra a mensagem seguinte: ela coube na tela só por um instante.
  it('o que coube por um instante, antes de um aviso empurrar o texto para baixo da barra, não conta como lido', async () => {
    const { s, tab } = await open({ people: 2 });
    // Numa tela estreita o aviso entra acima da mensagem. A janela em que o segundo texto cabe por pouco:
    await size(tab, 390, 640);
    await tab.key('j');
    const [end, acts] = await tab.run<[number, number]>('[document.querySelector(".card[aria-current] .bubble").getBoundingClientRect().bottom, document.querySelector(".card[aria-current] .acts").offsetHeight]');
    await tab.key('k');
    await size(tab, 390, Math.ceil(end + acts) + 60);
    await later();
    expect(await label(tab)).toBe('Aprovar');
    await tab.key('a');
    await expect.poll(() => tab.text('#alerts')).toContain('O Chrome do Instagram está fechado');
    await expect.poll(async () => (await s.counts()).approved).toBe(1);
    await expect.poll(() => label(tab)).toBe('Ler até o fim');
    await later();
    await tab.key('a');
    await later();
    expect(await s.counts()).toMatchObject({ approved: 1, draft: 1 });
    // Lido até o fim, agora sim.
    await readAll(tab, () => tab.key('a'), async () => expect((await s.counts()).approved).toBe(1));
    await tab.key('a');
    await expect.poll(async () => (await s.counts()).approved).toBe(2);
  });

  it('editar zera o que se viu: de volta ao texto, ele precisa aparecer inteiro outra vez', async () => {
    const { s, tab } = await open({ people: 1, height: 480, before: long(0) });
    await scrollDown(tab);
    await expect.poll(() => label(tab)).toBe('Aprovar');
    await tab.key('e');
    await tab.run('scrollTo(0, 0)');
    await tab.key('Escape');
    await expect.poll(() => label(tab)).toBe('Ler até o fim');
    await later();
    await tab.key('a');
    await later();
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 1 });
  });

  it('o lote deixa de fora a mensagem que não apareceu, e a que só apareceu em parte', async () => {
    const { s, tab } = await open({ people: 4, height: 480, before: long(0) });
    await tab.key('j');
    await later();
    await tab.key('a', { shift: true });
    const text = (await tab.text('dialog'))!;
    expect(text).toContain(textOf(1));
    for (const other of [LONG, textOf(2), textOf(3)]) expect(text).not.toContain(other);
    expect(text).toContain('As 3 mensagens que você ainda não viu ficam de fora.');
    await tab.run('document.querySelector("dialog .main").click()');
    await expect.poll(tab.states).toEqual(['draft', 'approved', 'draft', 'draft']);
    expect(await s.counts()).toMatchObject({ approved: 1, draft: 3 });
  });

  it('com um painel aberto, nenhuma tecla decide, e nada passa a contar como visto', async () => {
    const { s, tab } = await open({ people: 3, height: 480, before: long(0) });
    const all = async () => {
      for (const k of ['a', 'r', 'e', 'j', 'k', 'z']) await tab.key(k);
      await later();
      expect(await s.counts()).toMatchObject({ approved: 0, skipped: 0, draft: 3 });
      expect(await tab.run('[document.querySelectorAll("textarea").length, document.querySelector(".card[aria-current] h3").textContent]')).toEqual([0, person(0).fullName]);
    };
    // A lista de nomes só é um painel numa tela estreita.
    for (const [k, width] of [['queue', 390], ['sends', 1200]] as const) {
      await size(tab, width, 480);
      await press(tab, '[data-k=' + k + ']');
      expect(await tab.run('document.querySelector("#panel").open')).toBe(true);
      // Por baixo do painel a mensagem passa inteira, devagar: ninguém a leu.
      await scrollDown(tab);
      await all();
      await tab.run('scrollTo(0, 0)');
      await tab.run('document.querySelector("[data-k=close]").click()');
      await later();
      expect(await label(tab)).toBe('Ler até o fim');
    }
    // Escolher na fila leva à mensagem, e só então ela conta.
    await size(tab, 390, 480);
    await press(tab, '[data-k=queue]');
    await tab.run('document.querySelectorAll(".rows button")[2].click()');
    await later();
    expect(await tab.text('.card[aria-current] h3')).toBe(person(2).fullName);
    await tab.key('a');
    await expect.poll(tab.states).toEqual(['draft', 'draft', 'approved']);
  });

  it('dois cliques rápidos no mesmo lugar: o segundo cai no botão da próxima e não decide, em Aprovar e em Rejeitar', async () => {
    const { s, tab } = await open({ people: 5 });
    for (const [i, k] of ['approve', 'reject'].entries()) {
      const css = '.card[aria-current] [data-k=' + k + ']';
      await press(tab, css);
      await press(tab, css);
      await later();
      expect(await tab.text('.card[aria-current] h3')).toBe(person(i + 1).fullName);
      expect(await s.counts()).toMatchObject({ draft: 4 - i, approved: 1, skipped: i });
      await later();
    }
  });

  it('decidida a última, a tela diz que acabou; "anterior" mostra a decidida, e desfazer a traz de volta', async () => {
    const { s, tab } = await open({ people: 1 });
    await tab.key('a');
    await expect.poll(() => tab.text('.empty h3')).toBe('Tudo revisado');
    await tab.key('a');
    await tab.key('r');
    expect(await s.counts()).toMatchObject({ approved: 1 });
    await tab.key('k');
    expect(await tab.text('.card[aria-current] .acts')).toMatch(/Aprovada às .*Desfazer aprovação/);
    await tab.key('z');
    await expect.poll(tab.states).toEqual(['draft']);
    expect(await tab.text('.empty h3')).toBeNull();
  });

  it('pular para o fim não conta o meio: só aprova quando cada linha apareceu, e A nunca pula uma', async () => {
    const { s, tab } = await open({ people: 1, height: 400, before: long(0) });
    const lines = () => tab.run<number[]>(`(() => {
      const range = document.createRange();
      range.selectNodeContents(document.querySelector('.card[aria-current] .bubble bdi').firstChild);
      const [top, bottom] = [Math.max(0, document.querySelector('#head').getBoundingClientRect().bottom), document.querySelector('.card[aria-current] .acts').getBoundingClientRect().top];
      return [...range.getClientRects()].map((r, i) => (r.top >= top - 1 && r.bottom <= bottom + 1 ? i : -1)).filter((i) => i >= 0);
    })()`);
    // As linhas que ficaram à vista com a leitura andando; as do salto para o fim não entram.
    const shown = new Set(await lines());
    // Do começo direto ao fim, sem o meio.
    await tab.run('scrollTo(0, document.documentElement.scrollHeight)');
    await later();
    expect(await tab.run('document.querySelector(".card[aria-current] .bubble").getBoundingClientRect().bottom <= document.querySelector(".card[aria-current] .acts").getBoundingClientRect().top')).toBe(true);
    expect(await label(tab)).toBe('Ler até o fim');
    await tab.key('a');
    await later();
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 1 });
    // A linha onde a leitura parou é a que aparece, mesmo sendo preciso subir.
    for (const i of await lines()) shown.add(i);
    await tab.run('scrollTo(0, 0)');
    await readAll(tab, () => tab.key('a'), async () => {
      for (const i of await lines()) shown.add(i);
    });
    const total = await tab.run<number>('(() => { const r = document.createRange(); r.selectNodeContents(document.querySelector(".card[aria-current] .bubble bdi").firstChild); return r.getClientRects().length; })()');
    expect([...shown].sort((a, b) => a - b)).toEqual(Array.from({ length: total }, (_, i) => i));
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 1 });
  });

  it('a janela muda de largura no meio da leitura: ela recomeça', async () => {
    const { s, tab } = await open({ people: 1, height: 300, before: long(0) });
    // Lido aos poucos até faltar o fim, com o começo já fora da tela.
    for (const by of [80, 80]) {
      await tab.run('scrollBy(0, ' + by + ')');
      await later();
    }
    expect(await tab.run('document.querySelector(".card[aria-current] .bubble").getBoundingClientRect().top')).toBeLessThan(-5);
    expect(await label(tab)).toBe('Ler até o fim');
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 1190, height: 300, deviceScaleFactor: 1, mobile: false });
    await later();
    expect(await tab.run('document.querySelector(".card[aria-current] .bubble").getBoundingClientRect().top')).toBeLessThan(-5);
    // Daqui até o fim, devagar: sem recomeçar, o que se leu na outra largura emendaria com isto.
    await scrollDown(tab);
    expect(await tab.run('document.querySelector(".card[aria-current] .bubble").getBoundingClientRect().bottom <= document.querySelector(".card[aria-current] .acts").getBoundingClientRect().top')).toBe(true);
    expect(await label(tab)).toBe('Ler até o fim');
    await tab.key('a');
    await later();
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 1 });
  });

  it('"Ler até o fim" sempre anda: com a primeira mensagem longa de um follow-up, e com a ficha aberta no fim da página', async () => {
    const { s, tab } = await open({ people: 1, height: 420, names: { 0: { fullName: person(0).fullName, biography: 'Uma bio comprida, só para a ficha ocupar a tela. '.repeat(12) } }, before: (r) => {
      long(0)(r);
      r.sent(0, 6);
      r.followUp([0]);
    } });
    expect(await label(tab)).toBe('Ler até o fim');
    expect(await readAll(tab, () => tab.key('a'), async () => undefined)).toBeGreaterThan(0);
    await tab.run('document.querySelector(".card[aria-current] details").open = true');
    await tab.key('e');
    await tab.run('scrollTo(0, document.documentElement.scrollHeight)');
    await tab.key('Escape');
    await tab.run('scrollTo(0, document.documentElement.scrollHeight)');
    await later();
    // O começo do texto ficou acima do que está à vista: agora é preciso subir.
    expect(await tab.run('document.querySelector(".card[aria-current] .bubble").getBoundingClientRect().top')).toBeLessThan(0);
    expect(await label(tab)).toBe('Ler até o fim');
    expect(await readAll(tab, () => tab.key('a'), async () => undefined)).toBeGreaterThan(0);
    await tab.key('a');
    await expect.poll(tab.states).toEqual(['approved']);
    expect((await s.rpc(Method.campaign_get, { campaign: 'Teste' })).result.campaign.counts.approved).toBe(0);
  });

  it('o que está atrás da barra de ações não conta como visto', async () => {
    const { s, tab } = await open({ people: 1, height: 440, before: long(0) });
    // A janela em que o fim cabe, mas embaixo da barra. O fim ainda não apareceu nela.
    const height = Math.ceil(await tab.run<number>('document.querySelector(".card[aria-current] .bubble").getBoundingClientRect().bottom')) + 30;
    await size(tab, 1200, height);
    await later(100);
    const [end, acts] = await tab.run<[number, number]>('[document.querySelector(".card[aria-current] .bubble").getBoundingClientRect().bottom, document.querySelector(".card[aria-current] .acts").getBoundingClientRect().top]');
    expect(end).toBeLessThanOrEqual(height);
    expect(end).toBeGreaterThan(acts);
    await later(900);
    expect(await label(tab)).toBe('Ler até o fim');
    await tab.key('a');
    await later();
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 1 });
  });

  it('o que está atrás do alto fixo não conta como visto', async () => {
    const { s, tab } = await open({ people: 1, height: 600, before: long(0) });
    await tab.key('e');
    // Editar zera a leitura; de volta, a primeira linha está dentro da janela, mas embaixo das visões, e o resto à vista.
    await tab.run('scrollBy(0, document.querySelector("textarea").getBoundingClientRect().top - 2)');
    await tab.key('Escape');
    await later();
    const [top, end, bar, acts] = await tab.run<number[]>('(() => { const r = (c) => document.querySelector(c).getBoundingClientRect(); const b = r(".card[aria-current] .bubble"); return [b.top, b.bottom, r("#head").bottom, r(".card[aria-current] .acts").top]; })()') as [number, number, number, number];
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top).toBeLessThan(bar - 20);
    expect(end).toBeLessThanOrEqual(acts);
    expect(await label(tab)).toBe('Ler até o fim');
    await tab.key('a');
    await later();
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 1 });
  });

  it('numa tela estreita, o que está atrás da frase em cima da barra de ações não conta como visto', async () => {
    const { s, tab } = await open({ people: 2, before: long(1) });
    await tab.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 640, deviceScaleFactor: 1, mobile: false });
    await later();
    await tab.key('a');
    await expect.poll(tab.states).toEqual(['approved', 'draft']);
    await later();
    const at = () => tab.run<[number, number, number]>('[".card[aria-current] .bubble", ".said", ".card[aria-current] .acts"].map((c, i) => document.querySelector(c).getBoundingClientRect()[i === 0 ? "bottom" : "top"])');
    // Aos poucos, até o fim do texto encostar na barra: a última linha fica embaixo da frase.
    for (let i = 0; i < 20; i++) {
      const [end, , acts] = await at();
      await tab.run('scrollBy(0, ' + Math.min(100, end - acts + 2) + ')');
      await later(i < 8 ? 500 : 60);
    }
    const [end, said, acts] = await at();
    expect(end).toBeLessThanOrEqual(acts);
    expect(end).toBeGreaterThan(said + 10);
    expect(await label(tab)).toBe('Ler até o fim');
    await later();
    await tab.key('a');
    await later();
    expect(await s.counts()).toMatchObject({ approved: 1, draft: 1 });
    expect(await label(tab)).toBe('Aprovar');
    await tab.key('a');
    await expect.poll(async () => (await s.counts()).approved).toBe(2);
  });

  it('um texto trocado com a pergunta do lote aberta fica de fora, e a tela diz de quem; sem sobrar ninguém, nada é pedido', async () => {
    const { s, tab } = await open({ people: 3 });
    await tab.key('j');
    await later();
    // Uma pessoa pulada faz a tela reler os rascunhos: é assim que o texto troca com a pergunta aberta.
    const swap = async (i: number, text: string, skip: () => Promise<unknown> | unknown) => {
      await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(i).id, text }] });
      await skip();
      await expect.poll(() => tab.text('.card:nth-child(' + (i + 1) + ') .bubble'), { timeout: 10_000 }).toBe(text);
    };
    await tab.key('a', { shift: true });
    expect(await tab.text('dialog .names')).toContain(textOf(0));
    await swap(0, 'Ana, trocado com a pergunta aberta.', () => s.rpc(Method.suppression_add, { target: { userId: person(2).id }, reason: 'opt_out' }));
    expect(await tab.run('document.querySelector("dialog").open')).toBe(true);
    await tab.run('document.querySelector("dialog .main").click()');
    await expect.poll(tab.states).toEqual(['draft', 'approved', 'skipped']);
    const said = (await tab.text('.said p'))!.replace(/[\u{2068}\u{2069}]/gu, '');
    expect(said).toContain('Ficou de fora: ' + person(0).fullName + '. O texto mudou, leia de novo.');
    expect(await s.counts()).toMatchObject({ approved: 1, draft: 1 });
  });

  it('se todos os textos do lote mudaram, nada é aprovado nem pedido ao daemon', async () => {
    const { s, tab } = await open({ people: 2 });
    await tab.key('a', { shift: true });
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(0).id, text: 'Ana, trocado com a pergunta aberta.' }] });
    await s.rpc(Method.suppression_add, { target: { userId: person(1).id }, reason: 'opt_out' });
    await expect.poll(() => tab.text('.card .bubble'), { timeout: 10_000 }).toBe('Ana, trocado com a pergunta aberta.');
    await tab.run('document.querySelector("dialog .main").click()');
    await later();
    expect(tab.urls.filter((u) => u.endsWith('/approve'))).toEqual([]);
    expect(await tab.text('.said p')).toContain('leia de novo');
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 1 });
  });

  it('a fila escolhe o cartão que está na lista de agora, depois de ir ao histórico e voltar', async () => {
    const { s, tab } = await open();
    await size(tab, 390, 640);
    const pick = async (i: number) => {
      await tab.run('document.querySelector("[data-k=queue]").click()');
      await tab.run('document.querySelectorAll(".rows button")[' + i + '].click()');
      await later();
    };
    // Aberta e fechada: de volta do histórico, com a mesma escolhida e as mesmas vistas, a fila fica igual à que já estava desenhada.
    await tab.run('document.querySelector("[data-k=queue]").click()');
    await tab.run('document.querySelector("[data-k=close]").click()');
    await later();
    await tab.run('document.querySelector("[data-k=history]").click()');
    await later();
    await tab.run('document.querySelector("[data-k=view-draft]").click()');
    await expect.poll(tab.states).toEqual(['draft', 'draft', 'draft']);
    await later();
    await pick(1);
    expect(await tab.run('[...document.querySelectorAll(".card")].filter((c) => c.offsetHeight > 0).map((c) => c.querySelector("h3").textContent)')).toEqual([person(1).fullName]);
    await tab.key('r');
    await expect.poll(tab.states).toEqual(['draft', 'skipped', 'draft']);
    expect(await s.counts()).toMatchObject({ draft: 2, skipped: 1 });
  });

  it('desfazer põe Aprovar no lugar do botão: um segundo clique ali não aprova de novo', async () => {
    const { s, tab } = await open({ people: 1 });
    await tab.key('a');
    await expect.poll(() => tab.text('.empty h3')).toBe('Tudo revisado');
    await tab.key('k');
    await later();
    await tab.run(`(async () => {
      document.querySelector('.card[aria-current] [data-k=undo]').click();
      for (;;) {
        const go = document.querySelector('.card[aria-current] [data-k=approve]:not([disabled])');
        if (go) return go.click();
        await new Promise((next) => setTimeout(next, 5));
      }
    })()`);
    await later();
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 1 });
    await tab.key('a');
    await expect.poll(async () => (await s.counts()).approved).toBe(1);
  });

  it('aprovação recusada ou sem resposta: a tela diz de quem é, mesmo com outra mensagem à vista', async () => {
    const { s, tab } = await open();
    const said = async () => ((await tab.text('.said p')) ?? '').replace(/[\u{2068}\u{2069}]/gu, '');
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(0).id, text: 'Ana, trocado com a página aberta.' }] });
    await tab.key('a');
    await expect.poll(said).toBe('Não foi aprovada: ' + person(0).fullName + '. O texto mudou, leia de novo.');
    expect(await tab.text('.card[aria-current] h3')).toBe(person(1).fullName);
    await later();
    await tab.run('(() => { const real = window.fetch; window.fetch = async (u, i) => { if (String(u).endsWith("/approve")) { window.fetch = real; throw new TypeError("x"); } return real(u, i); }; })()');
    await tab.key('a');
    await expect.poll(said).toBe('Sem resposta do daemon sobre ' + person(1).fullName + ': a tela confere quando ele voltar.');
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 3 });
  });

  it('fechar uma pergunta e abrir outra em seguida: o fim da primeira não responde à segunda', async () => {
    const { s, tab } = await open();
    await tab.key('a', { shift: true });
    await tab.run('(() => { document.querySelector("#dialog .acts button:last-child").click(); document.dispatchEvent(new KeyboardEvent("keydown", { key: "A", shiftKey: true })); })()');
    await later();
    expect(await tab.run('document.querySelector("#dialog").open')).toBe(true);
    await tab.run('document.querySelector("#dialog .main").click()');
    await expect.poll(async () => (await s.counts()).approved).toBe(1);
  });

  it('recarregar a página com a campanha já escolhida traz as mensagens sozinha', async () => {
    const { tab } = await open();
    expect(await tab.run('sessionStorage.getItem("campanha") !== null')).toBe(true);
    await tab.send('Page.reload');
    await later(800);
    await expect.poll(tab.states, { timeout: 5_000 }).toEqual(['draft', 'draft', 'draft']);
    await expect.poll(() => tab.text('.card[aria-current] h3')).toBe(person(0).fullName);
  });

  // Todas -----------------------------------------------------------------------------------------------------------------------------
  const GO = '[data-k=approve-all]';
  const seen = (tab: Tab) => tab.run<boolean[]>('[...document.querySelectorAll("#names .name-row")].map((b) => b.querySelector(".pip.seen") !== null)');
  const reading = (tab: Tab) => tab.run<[string, string, boolean]>('[document.querySelector("[data-k=approve-all]").textContent, document.querySelector("#readn strong").textContent, document.querySelector("[data-k=approve-all]").classList.contains("reading")]');
  /** Diz sim à pergunta aberta, com o mouse: ele só vale depois de ela estar na tela por um instante. */
  const answer = async (tab: Tab): Promise<void> => {
    await later();
    await press(tab, '#dialog .main');
  };
  const asking = (tab: Tab) => tab.run<boolean>('document.querySelector("#dialog").open');
  /** Aperta o botão de baixo até ter lido tudo; antes disso ele só leva ao que falta, e nunca pergunta. */
  const readSheet = async (tab: Tab): Promise<number> => {
    let n = 0;
    while ((await reading(tab))[2]) {
      expect(++n, 'a leitura não anda').toBeLessThan(80);
      await press(tab, GO);
      await later(900);
      expect(await asking(tab)).toBe(false);
    }
    return n;
  };

  it('a página abre em Todas com todas as mensagens, mesmo mais que uma página do daemon; recarregar volta a Todas', async () => {
    const { tab } = await open({ people: 45, all: true });
    expect(tab.urls.filter((u) => u.endsWith('/messages')).length).toBeGreaterThan(1);
    expect((await reading(tab))[0]).toBe('Aprovar todas (45)');
    expect((await reading(tab))[1]).toMatch(/^[1-9] de 45 lidas$/);
    expect(await tab.run('[document.querySelectorAll(".card .bubble").length, document.querySelectorAll("#names .name-row").length, [...document.querySelectorAll(".card")].every((c) => c.offsetHeight > 0)]')).toEqual([45, 45, true]);
    await press(tab, '[data-k=mode-one]');
    expect(await tab.run('document.body.dataset.kind')).toBe('one');
    await tab.send('Page.reload');
    await expect.poll(() => tab.run('document.body.dataset.kind'), { timeout: 10_000 }).toBe('all');
    await expect.poll(async () => (await reading(tab))[0], { timeout: 10_000 }).toBe('Aprovar todas (45)');
    expect(tab.problems).toEqual([]);
  });

  it('enquanto faltam mensagens por carregar, o botão de aprovar todas não faz nada', async () => {
    const { s, tab } = await open({ people: 3, all: true });
    // A segunda página demora: a lista que está na tela ainda não é a campanha inteira.
    await tab.run('(() => { const real = window.fetch; window.fetch = async (u, i) => { if (String(u).endsWith("/messages")) await new Promise((next) => { window.__go = next; }); return real(u, i); }; })()');
    s.store.db.sql.prepare("UPDATE messages SET status = 'cancelled', code = 'CANCELLED' WHERE user_id = ?").run(person(2).id);
    await expect.poll(tab.states, { timeout: 10_000 }).toEqual(['draft', 'draft', 'skipped']);
    // Por outro caminho ela volta a ser um rascunho, e a tela ainda não a tem assim.
    s.store.db.sql.prepare("UPDATE messages SET status = 'draft', code = NULL WHERE user_id = ?").run(person(2).id);
    await expect.poll(async () => (await reading(tab))[0], { timeout: 10_000 }).toBe('Carregando mensagens…');
    expect(await tab.run('document.querySelector("[data-k=approve-all]").disabled')).toBe(true);
    await tab.key('a', { shift: true });
    // O lote parcial continua valendo, com os textos e com quem ficou de fora.
    expect(await tab.text('dialog')).toContain('A mensagem que você ainda não viu fica de fora.');
    expect(await tab.text('dialog .names')).toContain(textOf(0));
    await tab.key('Enter');
    await tab.run('window.__go()');
    await expect.poll(async () => (await reading(tab))[0]).toBe('Aprovar todas (3)');
    expect(await s.counts()).toMatchObject({ approved: 0 });
  });

  it('todas: antes de ler, o botão só leva à próxima não lida, e Shift+A só alcança as lidas, com os textos', async () => {
    const { s, tab } = await open({ people: 12, all: true });
    const [label, count, still] = await reading(tab);
    expect([label, still]).toEqual(['Aprovar todas (12)', true]);
    const n = Number(/^(\d+) de 12 lidas$/.exec(count)![1]);
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(8);
    await tab.key('a', { shift: true });
    expect(await tab.text('dialog .names')).toContain(textOf(n - 1));
    expect(await tab.text('dialog .names')).not.toContain(textOf(n));
    expect(await tab.text('dialog')).toContain('As ' + (12 - n) + ' mensagens que você ainda não viu ficam de fora.');
    await tab.key('Enter');
    const before = await tab.run<number>('scrollY');
    await press(tab, GO);
    await later(900);
    expect(await asking(tab)).toBe(false);
    expect(await tab.run('scrollY')).toBeGreaterThan(before);
    expect(await tab.text('.card[aria-current] h3')).toBe(person(n).fullName);
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 12 });
  });

  it('rolar voando, End e J segurado não leem nada: só o que ficou parado à vista conta', async () => {
    const { s, tab } = await open({ people: 30, all: true });
    const first = (await seen(tab)).filter(Boolean).length;
    const middle = async () => (await seen(tab)).slice(first, 22);
    // Sem parar em lugar nenhum: cada linha fica à vista por menos de 350 ms.
    await tab.run('new Promise((done) => { const go = () => { scrollBy(0, 400); if (scrollY + innerHeight < document.documentElement.scrollHeight - 2) setTimeout(go, 50); else done(); }; go(); })');
    await tab.run('scrollTo(0, 0)');
    await tab.key('End');
    await tab.run('scrollTo(0, document.documentElement.scrollHeight)');
    await later();
    expect((await middle()).some(Boolean)).toBe(false);
    // Onde parou, lê.
    expect((await seen(tab)).at(-1)).toBe(true);
    await tab.run('scrollTo(0, 0)');
    for (let i = 0; i < 24; i++) {
      await tab.key('j');
      await later(30);
    }
    await tab.run('scrollTo(0, 0)');
    await later();
    expect((await middle()).some(Boolean)).toBe(false);
    expect((await reading(tab))[2]).toBe(true);
    expect(await s.counts()).toMatchObject({ approved: 0 });
  });

  it('lidas todas, pergunta sem repetir os textos, com o foco em Voltar; aprova exatamente essas, e Z desfaz o lote', async () => {
    const { s, tab } = await open({ people: 12, all: true });
    expect(await readSheet(tab)).toBeGreaterThan(1);
    expect(await reading(tab)).toEqual(['Aprovar todas (12)', '12 de 12 lidas', false]);
    await press(tab, GO);
    expect(await tab.text('#dialog h2')).toBe('Aprovar 12 mensagens?');
    for (const i of [0, 11]) expect(await tab.text('#dialog')).not.toContain(textOf(i));
    expect(await tab.text('#dialog')).toContain('aos poucos');
    expect(await tab.run('document.activeElement.textContent')).toBe('Voltar');
    await tab.key('Enter');
    await expect.poll(() => asking(tab)).toBe(false);
    expect(await s.counts()).toMatchObject({ approved: 0 });
    // A tecla faz o mesmo que o botão.
    await tab.key('a', { shift: true });
    expect(await tab.text('#dialog h2')).toBe('Aprovar 12 mensagens?');
    await answer(tab);
    await expect.poll(async () => (await s.counts()).approved).toBe(12);
    await expect.poll(() => tab.text('.empty h3')).toBe('Tudo revisado');
    expect(await tab.text('.said p')).toContain('12 aprovadas');
    await tab.key('z');
    await expect.poll(async () => (await s.counts()).draft).toBe(12);
    await expect.poll(() => tab.run('document.body.dataset.kind')).toBe('all');
    expect(await s.counts()).toMatchObject({ approved: 0 });
    expect(tab.problems).toEqual([]);
  });

  it('todas: um texto trocado com a pergunta aberta fica de fora e volta a ser não lido; as outras são aprovadas', async () => {
    const { s, tab } = await open({ people: 4, all: true, height: 900 });
    await expect.poll(async () => (await reading(tab))[2]).toBe(false);
    await press(tab, GO);
    expect(await tab.text('#dialog h2')).toBe('Aprovar 4 mensagens?');
    const text = 'Bia, trocado com a pergunta aberta.';
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(1).id, text }] });
    // Uma pessoa pulada faz a tela reler os rascunhos.
    await s.rpc(Method.suppression_add, { target: { userId: person(3).id }, reason: 'opt_out' });
    await expect.poll(() => tab.text('.card:nth-child(2) .bubble'), { timeout: 10_000 }).toBe(text);
    // Com a pergunta por cima, o texto novo não conta como lido, por mais que fique ali.
    await later();
    expect((await reading(tab))[1]).toBe('2 de 3 lidas');
    await answer(tab);
    await expect.poll(tab.states).toEqual(['approved', 'draft', 'approved', 'skipped']);
    expect((await tab.text('.said p'))!.replace(/[\u{2068}\u{2069}]/gu, '')).toContain('Ficou de fora: ' + person(1).fullName + '. O texto mudou, leia de novo.');
    expect(await s.counts()).toMatchObject({ approved: 2, draft: 1 });
  });

  it('um rascunho novo que chega depois de tudo lido volta o botão para a leitura', async () => {
    const { s, tab } = await open({ people: 9, all: true, cards: 8, before: (r) => {
      r.store.db.sql.prepare('UPDATE campaign_entries SET message_id = NULL, text_key = NULL WHERE user_id = ?').run(person(8).id);
      r.store.db.sql.prepare('DELETE FROM messages WHERE user_id = ?').run(person(8).id);
    } });
    await readSheet(tab);
    expect((await reading(tab))[1]).toBe('8 de 8 lidas');
    await tab.run('scrollTo(0, 0)');
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(8).id, text: textOf(8) }] });
    await expect.poll(async () => await reading(tab), { timeout: 10_000 }).toEqual(['Aprovar todas (9)', '8 de 9 lidas', true]);
    await press(tab, GO);
    expect(await asking(tab)).toBe(false);
    await later(900);
    expect(await reading(tab)).toEqual(['Aprovar todas (9)', '9 de 9 lidas', false]);
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 9 });
  });

  it('quem está na supressão fica de fora de aprovar todas, sem travar as outras nem o fim', async () => {
    const { s, tab } = await open({ people: 3, all: true, height: 900, before: (r) => void suppress(r.store, { userId: person(1).id }, 'opt_out') });
    expect(await tab.text('.card:nth-child(2) .acts')).toContain('lista de supressão');
    expect(await reading(tab)).toEqual(['Aprovar todas (2)', '2 de 2 lidas', false]);
    await press(tab, GO);
    expect(await tab.text('#dialog h2')).toBe('Aprovar 2 mensagens?');
    expect(await tab.text('#dialog')).toContain(person(1).fullName);
    expect(await tab.text('#dialog')).toContain('pediu para não receber');
    await answer(tab);
    await expect.poll(async () => await s.counts()).toMatchObject({ approved: 2, draft: 1 });
    await expect.poll(() => tab.text('.empty h3')).toBe('Tudo revisado');
    expect(await tab.text('.empty')).toContain(person(1).fullName);
  });

  it('todas: rejeitar uma de cima não muda a altura dela nem perde a leitura das de baixo', async () => {
    const { s, tab } = await open({ people: 4, all: true, height: 900 });
    await expect.poll(async () => (await reading(tab))[1]).toBe('4 de 4 lidas');
    const tops = () => tab.run<number[]>('[...document.querySelectorAll(".card")].map((c) => Math.round(c.getBoundingClientRect().top))');
    const before = await tops();
    await press(tab, '.card:nth-child(1) [data-k=reject]');
    await expect.poll(tab.states).toEqual(['skipped', 'draft', 'draft', 'draft']);
    expect(await tops()).toEqual(before);
    expect(await reading(tab)).toEqual(['Aprovar todas (3)', '3 de 3 lidas', false]);
    // Um aviso que entra, e a janela que encolhe, também não.
    s.store.db.sql.prepare("UPDATE messages SET status = 'uncertain', code = 'SEND_UNCERTAIN', sending_at = updated_at WHERE user_id = ?").run(person(1).id);
    await expect.poll(() => tab.text('#alerts'), { timeout: 10_000 }).toContain('Não sabemos se esta mensagem foi enviada');
    await size(tab, 1000, 500);
    await later();
    expect((await seen(tab)).slice(2)).toEqual([true, true]);
  });

  it('todas: dois cliques rápidos em Rejeitar, e A segurada, decidem uma vez só', async () => {
    const { s, tab } = await open({ people: 5, all: true, height: 1000 });
    await press(tab, '.card:nth-child(2) [data-k=reject]');
    const [x, y] = await tab.run<[number, number]>('(() => { const r = document.querySelector(".card:nth-child(2) .acts button")?.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
    // O segundo toque, enquanto o pedido vai e quando a linha já mostra Desfazer.
    await expect.poll(tab.states).toEqual(['draft', 'skipped', 'draft', 'draft', 'draft']);
    await press(tab, '.card:nth-child(2) [data-k=undo]');
    for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 2 });
    await later();
    expect(await s.counts()).toMatchObject({ skipped: 1, draft: 4 });
    expect(await tab.text('.card[aria-current] h3')).toBe(person(2).fullName);
    await tab.key('a', { times: 8 });
    await tab.key('a');
    await tab.key('r');
    await later();
    expect(await tab.states()).toEqual(['draft', 'skipped', 'approved', 'draft', 'draft']);
    expect(await s.counts()).toMatchObject({ approved: 1, skipped: 1, draft: 3 });
  });

  it('todas: o que está atrás da barra de baixo não conta, nem um texto cujos botões não aparecem; com a aba escondida, nada conta', async () => {
    const { tab } = await open({ people: 3, all: true, height: 330 });
    const last = '.card:nth-child(3) ';
    const end = (css: string) => tab.run<number>('document.querySelector(' + JSON.stringify(last + css) + ').getBoundingClientRect().bottom');
    /** A janela em que a barra de baixo começa tantos px depois do fim disto. */
    const below = async (css: string, px: number) => size(tab, 1200, Math.round((await end(css)) + px + (await tab.run<number>('document.querySelector("#all").offsetHeight'))));
    expect((await seen(tab))[2]).toBe(false);
    for (const [css, px] of [['.bubble', -10], ['.bubble', 8]] as const) {
      await below(css, px);
      await later();
      expect((await seen(tab))[2], css + ' ' + px).toBe(false);
    }
    await tab.run('Object.defineProperty(document, "hidden", { configurable: true, get: () => true })');
    await below('.acts', 8);
    await later();
    expect((await seen(tab))[2]).toBe(false);
    await tab.run('(() => { delete document.hidden; document.dispatchEvent(new Event("visibilitychange")); })()');
    await later();
    expect((await seen(tab))[2]).toBe(true);
  });

  it('todas: a tecla não decide sobre a escolhida que saiu da tela: ela volta à vista primeiro', async () => {
    const { s, tab } = await open({ people: 14, all: true });
    expect((await seen(tab))[0]).toBe(true);
    for (const k of ['a', 'r']) {
      await tab.run('scrollTo(0, 1200)');
      await later();
      await tab.key(k);
      await tab.key(k);
      await later();
      expect(await s.counts()).toMatchObject({ approved: 0, skipped: 0 });
      expect(await tab.run('document.querySelector(".card[aria-current]").getBoundingClientRect().top >= document.querySelector("#head").getBoundingClientRect().bottom - 1')).toBe(true);
    }
    await tab.key('a');
    await expect.poll(async () => (await s.counts()).approved).toBe(1);
  });

  it('trocar de modo guarda o que foi lido e a escolhida, e não perde um texto pela metade', async () => {
    const { s, tab } = await open({ people: 3, all: true, height: 900 });
    await expect.poll(async () => (await reading(tab))[1]).toBe('3 de 3 lidas');
    await tab.key('j');
    await tab.key('e');
    await tab.send('Input.insertText', { text: ' Mais um pedaço.' });
    await press(tab, '[data-k=mode-one]');
    expect(await tab.run('[document.body.dataset.kind, document.querySelector("textarea").value]')).toEqual(['all', textOf(1) + ' Mais um pedaço.']);
    // Com um texto aberto, aprovar todas não pergunta: leva a ele.
    await press(tab, GO);
    expect(await asking(tab)).toBe(false);
    expect(await tab.run('document.activeElement.tagName')).toBe('TEXTAREA');
    await tab.key('Escape');
    // Editar zerou só essa; de volta à vista, ela é lida de novo.
    expect(await seen(tab)).toEqual([true, false, true]);
    await press(tab, '[data-k=mode-one]');
    expect(await tab.run('document.body.dataset.kind')).toBe('one');
    expect(await tab.text('.card[aria-current] h3')).toBe(person(1).fullName);
    expect(await seen(tab)).toEqual([true, false, true]);
    await later();
    expect(await seen(tab)).toEqual([true, true, true]);
    await press(tab, '[data-k=mode-all]');
    expect(await reading(tab)).toEqual(['Aprovar todas (3)', '3 de 3 lidas', false]);
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 3 });
  });

  it('uma por vez: enquanto o texto não ficou à vista o bastante, A não aprova, e diz por quê', async () => {
    const { s, tab } = await open({ people: 2 });
    await tab.key('j');
    await tab.key('a');
    expect(await tab.text('.said p')).toBe('Rápido demais: olhe a mensagem e decida de novo.');
    await later();
    expect(await s.counts()).toMatchObject({ approved: 0 });
    await tab.key('a');
    await expect.poll(async () => (await s.counts()).approved).toBe(1);
  });

  it('todas: um texto trocado enquanto a pessoa está em edição, junto com um rascunho novo, não é aprovado sem aparecer', async () => {
    const other = 'Ana, trocado com a caixa aberta.';
    // A quarta pessoa ainda está sem texto: o dela chega depois.
    const { s, tab } = await open({ people: 4, all: true, cards: 3, before: (r) => {
      r.store.db.sql.prepare('UPDATE campaign_entries SET message_id = NULL, text_key = NULL WHERE user_id = ?').run(person(3).id);
      r.store.db.sql.prepare('DELETE FROM messages WHERE user_id = ?').run(person(3).id);
    } });
    await tab.key('e');
    await expect.poll(() => tab.run('document.activeElement.tagName')).toBe('TEXTAREA');
    await s.rpc(Method.campaign_write, { campaign: 'Teste', messages: [{ lead: person(0).id, text: other }, { lead: person(3).id, text: textOf(3) }] });
    await expect.poll(async () => (await tab.states()).length, { timeout: 10_000 }).toBe(4);
    await later();
    await tab.key('Escape');
    // Fechada a caixa, a tela mostra o texto que o daemon tem, e diz que ele mudou.
    await expect.poll(() => tab.text('.card .bubble')).toBe(other);
    expect(await tab.text('.card .cardnote')).toContain('O texto mudou');
    expect(await s.counts()).toMatchObject({ approved: 0, draft: 4 });
    await later(900);
    await readSheet(tab);
    await press(tab, GO);
    await expect.poll(() => asking(tab)).toBe(true);
    await answer(tab);
    await expect.poll(async () => (await s.counts()).approved).toBe(4);
  });

  it('todas: numa janela muito baixa, o segundo clique no botão não responde à pergunta que nasceu embaixo dele', async () => {
    const { s, tab } = await open({ people: 2, all: true });
    await later();
    await readSheet(tab);
    await size(tab, 455, 217);
    await tab.run('scrollTo(0, 99999)');
    await later();
    const [x, y] = await tab.run<[number, number]>('(() => { const r = document.querySelector("[data-k=approve-all]").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()');
    const click = async (clickCount: number) => {
      for (const type of ['mousePressed', 'mouseReleased']) await tab.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount });
    };
    // Um clique duplo, e depois dois cliques soltos e rápidos.
    for (const second of [2, 1]) {
      await click(1);
      expect(await asking(tab)).toBe(true);
      expect(await tab.run('document.elementFromPoint(' + x + ', ' + y + ').closest("button")?.classList.contains("main")'), 'a resposta está embaixo do ponteiro').toBe(true);
      await click(second);
      await later();
      expect(await s.counts()).toMatchObject({ approved: 0, draft: 2 });
      expect(await asking(tab)).toBe(true);
      await tab.run('document.querySelector("#dialog .acts button:last-child").click()');
      await later();
    }
  });

  it('todas: com o zoom de dois dedos nada conta como lido, e a tela diz por quê', async () => {
    const { tab } = await open({ people: 12, all: true });
    const before = (await seen(tab)).filter(Boolean).length;
    expect(before).toBeLessThan(12);
    await tab.send('Emulation.setPageScaleFactor', { pageScaleFactor: 3 });
    await expect.poll(() => tab.text('#readn')).toContain('Volte o zoom ao normal');
    for (let i = 0; i < 8; i++) {
      await tab.run('scrollBy(0, 160)');
      await later();
    }
    expect((await seen(tab)).filter(Boolean).length).toBe(before);
    await tab.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 });
    await expect.poll(async () => (await seen(tab)).filter(Boolean).length).toBeGreaterThan(before);
  });

  it('com um bloqueio, o aviso rola com a página e não cobre as abas', async () => {
    const { s, tab } = await open({ people: 12, all: true });
    s.td.daemon.breaker.trip({ code: 'FEEDBACK_REQUIRED', source: 'network' });
    await expect.poll(() => tab.text('#alerts .alert.stop h2'), { timeout: 10_000 }).not.toBeNull();
    await tab.run('scrollTo(0, 60)');
    await later();
    expect(await tab.run('(() => { const r = document.querySelector("[data-k=view-draft]").getBoundingClientRect(); return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest("button")?.dataset.k; })()')).toBe('view-draft');
  });

  it('todas: se a resposta do lote se perde, a tela confere, diz como ficou, e Z desfaz', async () => {
    const { s, tab } = await open({ people: 3, all: true });
    await later();
    await readSheet(tab);
    await tab.run('(() => { const real = window.fetch; window.fetch = async (u, i) => { const r = await real(u, i); if (String(u).endsWith("/approve")) { window.fetch = real; throw new TypeError("x"); } return r; }; })()');
    await press(tab, GO);
    await answer(tab);
    await expect.poll(tab.states, { timeout: 15_000 }).toEqual(['approved', 'approved', 'approved']);
    await expect.poll(() => tab.text('.said p')).toContain('3 mensagens ficaram aprovadas');
    expect(tab.urls.filter((u) => u.endsWith('/approve')).length).toBe(1);
    await tab.key('z');
    await expect.poll(async () => (await s.counts()).draft).toBe(3);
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
    expect(await tab.text('#context')).toContain('Follow-up de Teste');
    expect(await tab.text('.card .earlier blockquote')).toBe(textOf(0));
    expect(await tab.text('.card .earlier')).toContain('já enviada');
    expect(await tab.text('.card .bubble')).toBe(followUpTextOf(0));
    expect(await tab.text('.card .which')).toBe('Follow-up para aprovar');
    expect(await tab.text('.card .acts')).toMatch(/Só sai .* ou depois/);
    expect(await tab.text('.card:nth-child(2) .earlier')).toContain('já foi apagado');
    expect(await tab.text('.card:nth-child(2)')).not.toContain('Só sai');
    await tab.key('e');
    expect(await tab.text('.card .earlier blockquote')).toBe(textOf(0));
    await tab.key('Escape');
    await later();
    await tab.key('a');
    await expect.poll(async () => (await s.rpc(Method.campaign_get, { campaign: id })).result.campaign.counts.approved).toBe(1);
    await report(tab);
    expect(await tab.text('.report')).toContain('Este é o relatório de Teste');
  });

  it('follow-up em Todas: cada linha tem os dois textos, só o novo conta como lido e é aprovado', async () => {
    let id = '';
    const { s, tab } = await open({ people: 2, all: true, height: 900, before: (r) => {
      r.sent(0, 1);
      r.sent(1, 6);
      id = r.followUp([0, 1]);
    } });
    for (const i of [0, 1]) {
      const row = '.card:nth-child(' + (i + 1) + ') ';
      expect([await tab.text(row + '.earlier blockquote'), await tab.text(row + '.which'), await tab.text(row + '.bubble')]).toEqual([textOf(i), 'Follow-up para aprovar', followUpTextOf(i)]);
    }
    expect(await tab.text('.card .acts')).toMatch(/Só sai .* ou depois/);
    await expect.poll(async () => (await reading(tab))[2]).toBe(false);
    await press(tab, GO);
    await answer(tab);
    await expect.poll(async () => (await s.rpc(Method.campaign_get, { campaign: id })).result.campaign.counts.approved).toBe(2);
  });

  it('todas: uma aprovada por outro caminho sai da conta sozinha, e não entra na pergunta', async () => {
    const { s, tab } = await open({ people: 3, all: true, height: 900 });
    const { entries, review } = await s.drafts();
    await s.op('approve', { campaign: s.campaign, reviews: [review], ids: [entries[1]!.messageId] });
    await expect.poll(tab.states, { timeout: 10_000 }).toEqual(['draft', 'approved', 'draft']);
    expect(await reading(tab)).toEqual(['Aprovar todas (2)', '2 de 2 lidas', false]);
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

describe('o que conta como lido', () => {
  const area = { top: 0, bottom: 100 };
  /** Quatro linhas de 40, com o texto rolado para cima. */
  const text = (scrolled: number) => [0, 40, 80, 120].map((y) => ({ top: y - scrolled, bottom: y - scrolled + 40 }));

  it('cada linha, na ordem, inteira na área livre por SETTLE_MS seguidos; saiu antes, recomeça', () => {
    const r = unread();
    expect(follow(r, text(0), 'a', area, 1_000)).toBe(SETTLE_MS);
    expect([follow(r, text(0), 'a', area, 1_000 + SETTLE_MS - 1), r.read]).toEqual([1, 0]);
    follow(r, text(0), 'a', area, 1_000 + SETTLE_MS);
    // A terceira só cabe pela metade.
    expect([r.read, r.away, r.seenAt]).toEqual([2, true, null]);
    // As duas últimas aparecem, somem antes da hora, e voltam: o tempo de antes não vale.
    follow(r, text(60), 'a', area, 2_000);
    follow(r, text(0), 'a', area, 2_300);
    follow(r, text(60), 'a', area, 2_340);
    follow(r, text(60), 'a', area, 2_400);
    expect([r.read, r.away]).toEqual([2, false]);
    follow(r, text(60), 'a', area, 2_340 + SETTLE_MS);
    expect([r.read, r.seenAt]).toEqual([4, 2_340 + SETTLE_MS]);
  });

  it('pular uma linha não conta as de depois; perder de vista zera o tempo; outro tamanho zera tudo', () => {
    const r = unread();
    follow(r, text(80), 'a', area, 0);
    follow(r, text(80), 'a', area, 5_000);
    expect([r.read, r.seenAt]).toEqual([0, null]);
    follow(r, text(0), 'a', area, 6_000);
    follow(r, text(0), 'a', area, 7_000);
    expect(r.read).toBe(2);
    follow(r, text(60), 'a', area, 8_000);
    lose(r);
    follow(r, text(60), 'a', area, 8_000 + SETTLE_MS);
    expect(r.read).toBe(2);
    follow(r, text(60), 'b', area, 9_000);
    expect([r.read, r.seenAt]).toEqual([0, null]);
  });
});
