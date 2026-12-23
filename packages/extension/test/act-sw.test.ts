// Escrever e agir no service worker (sessão 6.1): a página certa, a guarda local de cada classe, e o que box_submit responde quando dá errado: só é
// "recusado" o que com certeza não foi clicado; qualquer dúvida é um erro. Navegador simulado, dados inventados.
import { describe, expect, it } from 'vitest';
import { LOCAL_HARD_CAPS, boxSubmitResultSchema } from '@insta/shared';
import { boxSubmitTab, boxTypeTab, followSetTab, likeSetTab, threadOpenTab } from '../src/act';
import { handleRequest } from '../src/logic';
import { LocalGuard } from '../src/local-guard';
import { ACT_GO, CONTENT_STATUS } from '../src/messages';
import type { BrowserApi, TabInfo } from '../src/tabs';

const IG = 'https://www.instagram.com';
const PAGE = 'a'.repeat(32);
const ME = '9000000001';
const TYPING = { speed: 1, typoChance: 0 };
const SECRET = 'texto que não pode vazar';
const SUBMIT = { box: { thread: 'conta_exemplo' }, text: SECRET, accountId: ME, cls: 'dm_new' as const };
const CLICKED = { clicked: true, cleared: true, shown: true, visible: true, afterSeq: 3, pageId: PAGE };

class FakeTab implements BrowserApi {
  tab: TabInfo & { id: number } = { id: 7, windowId: 1, url: IG + '/conta_exemplo/', active: true, status: 'complete' };
  acts: any[] = [];
  logs: string[] = [];
  loggedIn = true;
  constructor(private readonly answer: (m: any) => unknown = () => ({ state: 'ready', visible: true, pageId: PAGE })) {}
  async queryTabs() {
    return [this.tab];
  }
  async getWindow() {
    return { state: 'normal', type: 'normal', focused: true };
  }
  async getTab() {
    return { ...this.tab };
  }
  async sendMessage(_id: number, m: any) {
    if (m.type === CONTENT_STATUS) return { loggedIn: this.loggedIn, visibility: 'visible' };
    if (m.type !== ACT_GO) throw new Error('mensagem inesperada');
    this.acts.push(m);
    return this.answer(m);
  }
  async injectContentScript() {
    throw new Error('não injeta');
  }
  scheduleReload() {}
  log(m: string) {
    this.logs.push(m);
  }
}
function guard(): LocalGuard {
  const data: Record<string, unknown> = {};
  return new LocalGuard({ storage: { get: async (k) => data[k], set: async (k, v) => void (data[k] = JSON.parse(JSON.stringify(v))) } });
}

describe('box_submit', () => {
  it('clicado: o que se viu, e uma ação da classe na guarda; nada do texto no log', async () => {
    const b = new FakeTab(() => CLICKED);
    const g = guard();
    const r = await boxSubmitTab(b, SUBMIT, { guard: g });
    expect(r).toMatchObject({ ok: true, result: { outcome: 'clicked', cleared: true, shown: true, visible: true, afterSeq: 3, pageId: PAGE } });
    if (r.ok) expect(boxSubmitResultSchema.safeParse(r.result).success).toBe(true);
    expect(b.acts).toEqual([{ type: ACT_GO, op: 'submit', box: SUBMIT.box, text: SECRET, accountId: ME, budgetMs: expect.any(Number) }]);
    expect(b.logs.join()).not.toMatch(/vazar|conta_exemplo/);
  });

  it('com certeza não clicou: recusado, com o motivo', async () => {
    const run = async (b: FakeTab, g = guard()) => (await boxSubmitTab(b, SUBMIT, { guard: g })) as { ok: true; result: { outcome: string; code: string } };
    const out = new FakeTab();
    out.loggedIn = false;
    expect((await run(out)).result).toMatchObject({ outcome: 'refused', code: 'NOT_LOGGED_IN' });
    const away = new FakeTab();
    away.tab.url = IG + '/outra_conta/';
    expect((await run(away)).result).toMatchObject({ outcome: 'refused', code: 'WRONG_PAGE' });
    const blocked = guard();
    await blocked.block('SPAM', 'network');
    expect((await run(new FakeTab(), blocked)).result).toMatchObject({ outcome: 'refused', code: 'BLOCKED', retryAt: expect.any(Number) });
    const full = guard();
    for (let i = 0; i < LOCAL_HARD_CAPS.dm_new.perHour; i++) await full.acquire('dm_new');
    expect((await run(new FakeTab(), full)).result).toMatchObject({ outcome: 'refused', code: 'LOCAL_CAP' });
    expect([...out.acts, ...away.acts]).toEqual([]);
    expect((await run(new FakeTab(() => ({ refused: 'BOX_MISMATCH', pageId: PAGE })))).result).toEqual({ outcome: 'refused', code: 'BOX_MISMATCH' });
    expect(await boxSubmitTab(new FakeTab(), { ...SUBMIT, text: '' })).toEqual({ ok: true, result: { outcome: 'refused', code: 'BAD_REQUEST' } });
  });

  it('depois de pedir o clique, qualquer dúvida é erro, nunca "recusado"', async () => {
    const broken = new FakeTab(() => {
      throw new Error('o content script sumiu');
    });
    const left = new FakeTab((): unknown => CLICKED);
    left.getTab = async () => ({ ...left.tab, url: IG + '/challenge/' });
    for (const b of [broken, new FakeTab(() => undefined), new FakeTab(() => ({ error: 'INTERNAL' })), new FakeTab(() => ({ clicked: true, pageId: PAGE })), new FakeTab(() => ({ error: 'TIMEOUT' })), left]) {
      expect((await boxSubmitTab(b, SUBMIT)).ok).toBe(false);
    }
  });
});

describe('os outros gestos', () => {
  it('cada um na sua página e na sua classe', async () => {
    const g = guard();
    const used = async (cls: 'page_view' | 'follow' | 'like', n: number) => {
      // Só cabem os que faltam até o teto da hora.
      let left = 0;
      while ((await g.check(cls)).ok && left < 1_000) {
        await g.acquire(cls);
        left++;
      }
      expect(LOCAL_HARD_CAPS[cls].perHour - left, cls).toBe(n);
    };
    expect(await threadOpenTab(new FakeTab(), { handle: 'Conta_Exemplo', via: 'profile' }, { guard: g })).toMatchObject({ ok: true, result: { state: 'ready' } });
    const followed = new FakeTab(() => ({ before: 'follow', after: 'following', visible: true, pageId: PAGE }));
    expect(await followSetTab(followed, { handle: 'conta_exemplo', action: 'follow' }, { guard: g })).toMatchObject({ ok: true, result: { before: 'follow', after: 'following' } });
    const post = new FakeTab(() => ({ before: false, after: true, visible: true, pageId: PAGE }));
    expect(await likeSetTab(post, { shortcode: 'EXEMPLO01', action: 'like' }, { guard: g })).toMatchObject({ ok: false, error: { code: 'WRONG_PAGE' } });
    post.tab.url = IG + '/p/EXEMPLO01/';
    expect(await likeSetTab(post, { shortcode: 'EXEMPLO01', action: 'like' }, { guard: g })).toMatchObject({ ok: true, result: { after: true } });
    const typing = new FakeTab(() => ({ typed: 2, visible: true, pageId: PAGE }));
    const type = { box: { thread: 'conta_exemplo' }, text: SECRET, typing: TYPING, timeoutMs: 60_000 };
    expect(await boxTypeTab(typing, type, { guard: g })).toMatchObject({ ok: true, result: { typed: 2 } });
    expect(typing.logs.join()).not.toMatch(/vazar|conta_exemplo/);
    await used('page_view', 1);
    await used('follow', 1);
    await used('like', 1);
  });

  it('new_message só no inbox; bloqueio local impede até digitar; recusas da página viram códigos', async () => {
    const b = new FakeTab();
    expect(await threadOpenTab(b, { handle: 'conta_exemplo', via: 'new_message' })).toMatchObject({ ok: false, error: { code: 'WRONG_PAGE' } });
    b.tab.url = IG + '/direct/inbox/';
    expect((await threadOpenTab(b, { handle: 'conta_exemplo', via: 'new_message' })).ok).toBe(true);
    const g = guard();
    await g.block('SPAM', 'network');
    const t = new FakeTab();
    expect(await boxTypeTab(t, { box: { thread: 'conta_exemplo' }, text: 'Oi', typing: TYPING, timeoutMs: 60_000 }, { guard: g })).toMatchObject({ ok: false, error: { code: 'BLOCKED' } });
    expect(t.acts).toEqual([]);
    for (const code of ['NO_CONTROL', 'BOX_NOT_EMPTY', 'BOX_MISMATCH', 'BUSY', 'TIMEOUT']) {
      expect(await boxTypeTab(new FakeTab(() => ({ error: code })), { box: { thread: 'conta_exemplo' }, text: 'Oi', typing: TYPING, timeoutMs: 60_000 })).toMatchObject({ ok: false, error: { code } });
    }
  });

  it('handleRequest leva cada método ao gesto dele, e um nome herdado do objeto não é método', async () => {
    const req = (method: string, params: unknown) => handleRequest({ type: 'request', id: '1', method, params }, new FakeTab());
    expect(await req('thread_open', { handle: 'conta_exemplo', via: 'profile' })).toMatchObject({ ok: true });
    for (const m of ['box_type', 'follow_set', 'like_set']) expect(await req(m, {}), m).toMatchObject({ ok: false, error: { code: 'BAD_REQUEST' } });
    expect(await req('box_submit', {})).toMatchObject({ ok: true, result: { outcome: 'refused' } });
    expect(await req('constructor', {})).toMatchObject({ ok: false, error: { code: 'UNKNOWN_METHOD' } });
  });
});
