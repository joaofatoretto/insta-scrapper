// navigate no service worker: navegador simulado com uma aba do Instagram cujo content script responde o pageId e executa
// o clique (SPA: a URL muda, a página fica) ou a location (página nova: carrega, content script novo).
import { describe, expect, it } from 'vitest';
import { handleRequest } from '../src/logic';
import { CONTENT_STATUS, NAV_GO, NET_LIST } from '../src/messages';
import { navigateTab } from '../src/navigate';
import { LocalGuard } from '../src/local-guard';
import type { GuardStorage } from '../src/local-guard';
import { LOCAL_HARD_CAPS } from '@insta/shared';
import type { BrowserApi, TabInfo } from '../src/tabs';

const IG = 'https://www.instagram.com';
const PAGE_A = 'a'.repeat(32);
const PAGE_B = 'b'.repeat(32);

interface Behavior {
  /** O que o content script faz com NAV_GO (padrão: clique se hasLink). */
  hasLink?: boolean;
  /** O clique não leva a nada (SPA ignora cliques sintéticos). */
  clickIgnored?: boolean;
  /** Tempo até a URL mudar (clique) ou a página nova carregar (location). */
  delayMs?: number;
  /** A página nova nunca termina de carregar. */
  neverLoads?: boolean;
  /** Página nova sem content script. */
  noContentScript?: boolean;
  /** A SPA mostra atividade depois do clique (respostas novas capturadas) e só muda a URL depois de urlAfterMs. */
  activity?: boolean;
  urlAfterMs?: number;
  /** O content script precisa deste tempo de pausa antes de agir: com prazo menor, responde TIMEOUT sem agir. */
  needsMs?: number;
  /** O que o content script diz em listOpen (uma lista de seguidores ou de seguindo aberta). */
  listOpen?: unknown;
}

class FakeNav implements BrowserApi {
  tab: TabInfo & { id: number } = { id: 5, windowId: 1, url: IG + '/explore/', active: true, status: 'complete' };
  pageId: string | null = PAGE_A;
  lastSeq = 3;
  acted = 0;
  sent: unknown[] = [];
  logs: string[] = [];
  closed = false;
  constructor(private readonly b: Behavior = {}) {}
  async queryTabs() {
    return this.closed ? [] : [this.tab];
  }
  async getWindow() {
    return { state: 'normal', type: 'normal', focused: true };
  }
  async getTab(id: number) {
    return !this.closed && id === this.tab.id ? { ...this.tab } : undefined;
  }
  async sendMessage(_tabId: number, message: unknown) {
    this.sent.push(message);
    if (!this.pageId) throw new Error('Receiving end does not exist.');
    const m = message as { type: string; url?: string; mode?: string };
    if (m.type === CONTENT_STATUS) return { loggedIn: true, visibility: 'visible', ...(this.b.listOpen !== undefined ? { listOpen: this.b.listOpen } : {}) };
    if (m.type === NET_LIST) return { pageId: this.pageId, entries: [], nextSeq: this.lastSeq, truncated: false, missed: 0 };
    if (m.type === NAV_GO) {
      const url = m.url!;
      const budget = (m as { budgetMs?: number }).budgetMs;
      if (typeof budget !== 'number') throw new Error('sem prazo');
      if (this.b.needsMs !== undefined && budget < this.b.needsMs) return { error: 'TIMEOUT' };
      this.acted++;
      const click = (this.b.hasLink ?? true) && m.mode !== 'location';
      const ms = this.b.delayMs ?? 30;
      if (click) {
        if (this.b.activity) {
          const t = setInterval(() => this.lastSeq++, 20);
          setTimeout(() => {
            clearInterval(t);
            this.tab.url = url;
          }, this.b.urlAfterMs ?? 300);
        } else if (!this.b.clickIgnored) setTimeout(() => (this.tab.url = url), ms);
        return { method: 'click', pausedMs: 10 };
      }
      setTimeout(() => {
        this.pageId = null; // a página antiga morre
        this.tab.status = 'loading';
        this.tab.url = url;
        if (this.b.neverLoads) return;
        setTimeout(() => {
          this.tab.status = 'complete';
          if (!this.b.noContentScript) this.pageId = PAGE_B;
        }, ms);
      }, 5);
      return { method: 'location', pausedMs: 10 };
    }
    throw new Error('mensagem inesperada');
  }
  async injectContentScript() {
    throw new Error('não injeta');
  }
  scheduleReload() {}
  log(m: string) {
    this.logs.push(m);
  }
}

const fast = { sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 10))), rng: () => 0, pollMs: 10 };
const navTypes = (b: FakeNav) => b.sent.filter((m) => (m as { type: string }).type === NAV_GO);

describe('navigate no service worker', () => {
  it('clique num link da SPA: espera a URL da aba chegar; mesma página (pageId); mede o tempo; log sem URL', async () => {
    const b = new FakeNav({ delayMs: 60 });
    const out = await navigateTab(b, { url: IG + '/perfil_inventado/' }, fast);
    expect(out).toMatchObject({ ok: true, result: { method: 'click', pageId: PAGE_A } });
    if (!out.ok) throw new Error('falhou');
    expect(out.result.ms).toBeGreaterThanOrEqual(50);
    expect(out.result.totalMs).toBeGreaterThanOrEqual(out.result.ms);
    expect(navTypes(b)).toEqual([{ type: NAV_GO, url: IG + '/perfil_inventado/', budgetMs: expect.any(Number) }]);
    // O content script recebe o prazo restante menos a folga da resposta (30 s padrão).
    expect((navTypes(b)[0] as { budgetMs: number }).budgetMs).toBeLessThanOrEqual(30_000 - 1_000);
    expect(b.logs).toEqual([expect.stringMatching(/^navigate: click em \d+ ms$/)]);
    expect(b.logs.join()).not.toContain('perfil_inventado');
  });

  it('sem link: location; espera a aba completar e o content script novo responder (outro pageId)', async () => {
    const b = new FakeNav({ hasLink: false, delayMs: 80 });
    const out = await navigateTab(b, { url: IG + '/p/ABC123/' }, fast);
    expect(out).toMatchObject({ ok: true, result: { method: 'location', pageId: PAGE_B } });
    if (out.ok) expect(out.result.ms).toBeGreaterThanOrEqual(70);
  });

  it('já no destino (barra final e query indiferentes): already, sem navegar', async () => {
    const b = new FakeNav();
    b.tab.url = IG + '/explore?x=1';
    expect(await navigateTab(b, { url: IG + '/explore/' }, fast)).toMatchObject({ ok: true, result: { method: 'already', ms: 0, pageId: PAGE_A } });
    expect(navTypes(b)).toEqual([]);
  });

  it('clique ignorado pela SPA: depois de clickFallbackMs vai por location', async () => {
    const b = new FakeNav({ clickIgnored: true });
    const out = await navigateTab(b, { url: IG + '/perfil_inventado/' }, { ...fast, clickFallbackMs: 100 });
    expect(out).toMatchObject({ ok: true, result: { method: 'location', pageId: PAGE_B } });
    expect(navTypes(b)).toEqual([
      { type: NAV_GO, url: IG + '/perfil_inventado/', budgetMs: expect.any(Number) },
      { type: NAV_GO, url: IG + '/perfil_inventado/', budgetMs: expect.any(Number), mode: 'location' },
    ]);
  });

  it('clique com atividade da SPA (respostas novas) mas URL demorando: não cai para location, espera a URL', async () => {
    const b = new FakeNav({ activity: true, urlAfterMs: 400 });
    const out = await navigateTab(b, { url: IG + '/perfil_inventado/' }, { ...fast, clickFallbackMs: 100 });
    expect(out).toMatchObject({ ok: true, result: { method: 'click', pageId: PAGE_A } });
    expect(navTypes(b)).toHaveLength(1);
  });

  it('prazo curto demais para as pausas do content script: TIMEOUT sem agir (nada navega depois)', async () => {
    const b = new FakeNav({ needsMs: 5_000 });
    expect(await navigateTab(b, { url: IG + '/x/', timeoutMs: 3_000 }, fast)).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    expect(b.acted).toBe(0);
    await new Promise((r) => setTimeout(r, 100));
    expect(b.tab.url).toBe(IG + '/explore/');
    // Prazo que já não cabe nem a folga da resposta: nem pergunta.
    const c = new FakeNav();
    expect(await navigateTab(c, { url: IG + '/x/', timeoutMs: 900 }, fast)).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
    expect(navTypes(c)).toEqual([]);
  });

  it('duas navegações ao mesmo tempo na mesma aba: a segunda responde BUSY sem agir', async () => {
    const b = new FakeNav({ delayMs: 100 });
    const [one, two] = await Promise.all([
      navigateTab(b, { url: IG + '/a/' }, fast),
      navigateTab(b, { url: IG + '/b/' }, fast),
    ]);
    expect([one.ok, two.ok].sort()).toEqual([false, true]);
    expect((one.ok ? two : one)).toMatchObject({ ok: false, error: { code: 'BUSY' } });
    expect(b.acted).toBe(1);
    // Terminada a primeira, a aba fica livre de novo.
    expect(await navigateTab(b, { url: IG + '/c/' }, fast)).toMatchObject({ ok: true });
  });

  it('não chega no prazo: TIMEOUT (página nova que nunca carrega, ou sem content script)', async () => {
    expect(await navigateTab(new FakeNav({ hasLink: false, neverLoads: true }), { url: IG + '/p/x/', timeoutMs: 300 }, fast)).toMatchObject({
      ok: false, error: { code: 'TIMEOUT' },
    });
    expect(await navigateTab(new FakeNav({ hasLink: false, noContentScript: true }), { url: IG + '/p/x/', timeoutMs: 300 }, fast)).toMatchObject({
      ok: false, error: { code: 'TIMEOUT' },
    });
  });

  it('URL recusada: BAD_REQUEST sem tocar nas abas', async () => {
    for (const url of ['https://evil.example/', IG + '/accounts/logout/', 'http://www.instagram.com/', IG + '/challenge/']) {
      const b = new FakeNav();
      expect(await navigateTab(b, { url }, fast)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
      expect(b.sent).toEqual([]);
    }
    expect(await navigateTab(new FakeNav(), { url: IG + '/', timeoutMs: 60_001 }, fast)).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
  });

  it('aba fechada no meio: NO_IG_TAB; content script ausente: CONTENT_SCRIPT_UNAVAILABLE', async () => {
    const b = new FakeNav({ clickIgnored: true });
    const p = navigateTab(b, { url: IG + '/x/' }, fast);
    setTimeout(() => (b.closed = true), 40);
    expect(await p).toMatchObject({ ok: false, error: { code: 'NO_IG_TAB' } });
    const c = new FakeNav();
    c.pageId = null;
    expect(await navigateTab(c, { url: IG + '/x/', timeoutMs: 2_000 }, fast)).toMatchObject({ ok: false, error: { code: 'CONTENT_SCRIPT_UNAVAILABLE' } });
  });

  // Com as pausas reais (a de depois de chegar vai até 5 s).
  it('pelo handleRequest (o que o daemon chama)', { timeout: 15_000 }, async () => {
    const b = new FakeNav({ delayMs: 10 });
    const res = await handleRequest({ type: 'request', id: 'r', method: 'navigate', params: { url: IG + '/explore/search/' } }, b);
    expect(res).toMatchObject({ ok: true, result: { method: 'click', pageId: PAGE_A } });
  });
});

describe('navigate com load: carga nova da página (sessão 4.1)', () => {
  const POST = IG + '/p/EXEMPLO01/';

  it('com um link visível para o destino, vai por location mesmo assim: página nova', async () => {
    const b = new FakeNav({ hasLink: true });
    const out = await navigateTab(b, { url: POST, load: true }, fast);
    expect(out).toMatchObject({ ok: true, result: { method: 'location', pageId: PAGE_B } });
    expect(navTypes(b)).toEqual([{ type: NAV_GO, url: POST, budgetMs: expect.any(Number), mode: 'location' }]);
  });

  it('já no destino: recarrega (não responde "already") e espera o content script novo', async () => {
    const b = new FakeNav();
    b.tab.url = POST;
    const out = await navigateTab(b, { url: POST, load: true }, fast);
    expect(out).toMatchObject({ ok: true, result: { method: 'location', pageId: PAGE_B } });
    expect(b.acted).toBe(1);
  });

  it('já no destino e a página nova nunca carrega: TIMEOUT, sem dar a antiga como chegada', async () => {
    const b = new FakeNav({ neverLoads: true });
    b.tab.url = POST;
    expect(await navigateTab(b, { url: POST, load: true, timeoutMs: 1_200 }, fast)).toMatchObject({ ok: false, error: { code: 'TIMEOUT' } });
  });
});

describe('navigate com a guarda local (rede de segurança)', () => {
  function storage(): GuardStorage {
    const data: Record<string, unknown> = {};
    return { get: async (k) => data[k], set: async (k, v) => void (data[k] = JSON.parse(JSON.stringify(v))) };
  }

  it('com o bloqueio local ligado por um sinal, navigate recusa com BLOCKED sem agir na página', async () => {
    const guard = new LocalGuard({ storage: storage() });
    await guard.block('FEEDBACK_REQUIRED', 'network');
    const b = new FakeNav();
    const out = await navigateTab(b, { url: IG + '/perfil_inventado/' }, { ...fast, guard });
    expect(out).toMatchObject({ ok: false, error: { code: 'BLOCKED', retryAt: expect.any(Number) } });
    expect(navTypes(b)).toEqual([]);
  });

  it('passado o teto absoluto de page_view, LOCAL_CAP sem agir; cada navegação conta um page_view', async () => {
    let now = Date.UTC(2026, 0, 15, 12);
    const guard = new LocalGuard({ storage: storage(), now: () => now });
    const b = new FakeNav();
    b.tab.url = IG + '/explore/';
    for (let i = 0; i < LOCAL_HARD_CAPS.page_view.perHour; i++) {
      now += 1_000;
      expect((await navigateTab(b, { url: IG + '/explore/' }, { ...fast, guard })).ok).toBe(true);
    }
    const out = await navigateTab(b, { url: IG + '/perfil_inventado/' }, { ...fast, guard });
    expect(out).toMatchObject({ ok: false, error: { code: 'LOCAL_CAP' } });
    expect(navTypes(b)).toEqual([]);
  });

  it('a aba já está em /challenge/: BLOCKED e o sinal CHALLENGE_URL antes de agir (nem conta page_view)', async () => {
    const b = new FakeNav();
    b.tab.url = IG + '/challenge/1/abc/';
    const guard = new LocalGuard({ storage: storage() });
    const seen: string[] = [];
    const out = await navigateTab(b, { url: IG + '/perfil_inventado/' }, { ...fast, guard, onSignal: (c, s) => seen.push(c + '/' + s) });
    expect(out).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(seen).toEqual(['CHALLENGE_URL/url']);
    expect(navTypes(b)).toEqual([]);
    expect(await guard.check('page_view')).toEqual({ ok: true });
  });

  it('a aba cai em /challenge/ durante a navegação: BLOCKED e o sinal CHALLENGE_URL', async () => {
    const b = new FakeNav({ hasLink: false, delayMs: 20 });
    const seen: string[] = [];
    const p = navigateTab(b, { url: IG + '/perfil_inventado/', timeoutMs: 5_000 }, { ...fast, onSignal: (c, s) => seen.push(c + '/' + s) });
    setTimeout(() => (b.tab.url = IG + '/challenge/1/abc/'), 15);
    const out = await p;
    expect(out).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(seen).toEqual(['CHALLENGE_URL/url']);
  });
});

describe('navigate com uma lista de seguidores ou de seguindo aberta (sessão 4.3)', () => {
  const PROFILE = IG + '/conta_exemplo/';

  it('para o mesmo perfil: sempre location, nunca already nem clique', async () => {
    const b = new FakeNav({ listOpen: true });
    b.tab.url = PROFILE;
    expect(await navigateTab(b, { url: PROFILE }, fast)).toMatchObject({ ok: true, result: { method: 'location', pageId: PAGE_B } });
    expect(navTypes(b)).toEqual([{ type: NAV_GO, url: PROFILE, budgetMs: expect.any(Number), mode: 'location' }]);
  });

  it('para outra página, mesmo havendo link (as linhas da lista são links): location', async () => {
    const b = new FakeNav({ listOpen: true, hasLink: true });
    b.tab.url = PROFILE;
    const url = IG + '/pessoa_1/';
    expect(await navigateTab(b, { url }, fast)).toMatchObject({ ok: true, result: { method: 'location' } });
    expect(navTypes(b)).toEqual([{ type: NAV_GO, url, budgetMs: expect.any(Number), mode: 'location' }]);
  });

  it('sem a lista (ou listOpen fora do formato): already no mesmo perfil', async () => {
    for (const listOpen of [undefined, false, 'sim', 1]) {
      const b = new FakeNav({ listOpen });
      b.tab.url = PROFILE;
      expect(await navigateTab(b, { url: PROFILE }, fast)).toMatchObject({ ok: true, result: { method: 'already' } });
      expect(navTypes(b)).toEqual([]);
    }
  });
});
