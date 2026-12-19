// Sinais de bloqueio no content script: respostas capturadas, URL e tela (DOM inventado, corpos simulados).
import { JSDOM } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { createBlockWatch, startPageWatch } from '../src/block-watch';
import { BLOCK_SIGNAL, parseBlockSignalMessage, parseContentStatus } from '../src/messages';
import type { BlockSignalRequest } from '../src/messages';
import { answerStatus, detectScreenBlock } from '../src/page';
import { NOTICE_MAX_CHARS, findRestrictionNotice, findScreenNotice, isChallengePath, visibleTextUpTo } from '../src/selectors';

function dom(html: string): Document {
  return new JSDOM('<!doctype html><body>' + html + '</body>', { url: 'https://www.instagram.com/' }).window.document;
}
const pageOf = (doc: Document) => Object.assign(doc, {});

const BLOCK_BODY = '{"message":"feedback_required","spam":true,"status":"fail"}';
const resp = (body: string, status = 400) => ({ status, url: 'https://www.instagram.com/api/v1/web/likes/1/like/', body });

function watcher(fail = false) {
  const sent: BlockSignalRequest[] = [];
  const watch = createBlockWatch(async (m) => {
    sent.push(m);
    if (fail) throw new Error('sem service worker');
  });
  return { watch, sent };
}

describe('content script: respostas capturadas', () => {
  it('uma resposta capturada com feedback_required faz o content script mandar o sinal (uma vez por página)', async () => {
    const { watch, sent } = watcher();
    expect(watch.checkResponse(resp('{"status":"ok","items":[]}', 200))).toBeNull();
    expect(watch.checkResponse(resp(BLOCK_BODY))).toBe('FEEDBACK_REQUIRED');
    expect(watch.checkResponse(resp(BLOCK_BODY))).toBe('FEEDBACK_REQUIRED');
    expect(sent).toEqual([{ type: BLOCK_SIGNAL, code: 'FEEDBACK_REQUIRED', source: 'network' }]);
    expect(watch.checkResponse(resp('', 429))).toBe('HTTP_429');
    expect(sent.map((m) => m.code)).toEqual(['FEEDBACK_REQUIRED', 'HTTP_429']);
    expect(parseBlockSignalMessage(sent[0])).toEqual(sent[0]);
  });

  it('se o aviso não chegar ao service worker, a próxima detecção tenta de novo', async () => {
    const { watch, sent } = watcher(true);
    watch.checkResponse(resp(BLOCK_BODY));
    await Promise.resolve();
    await Promise.resolve();
    expect(watch.reported).toEqual([]);
    watch.checkResponse(resp(BLOCK_BODY));
    expect(sent).toHaveLength(2);
  });
});

describe('content script: tela e URL', () => {
  it('aviso curto "Tente novamente mais tarde": SCREEN_TRY_AGAIN_LATER; restrição: SCREEN_RESTRICTED (precedência)', () => {
    expect(detectScreenBlock(dom('<div role="dialog"><h2>Tente novamente mais tarde</h2><p>Limitamos a frequência.</p></div>'))).toBe('SCREEN_TRY_AGAIN_LATER');
    expect(detectScreenBlock(dom('<div role="alert">Try again later</div>'))).toBe('SCREEN_TRY_AGAIN_LATER');
    expect(detectScreenBlock(dom('<div role="dialog"><h2>Restringimos determinadas atividades</h2><p>Tente novamente mais tarde.</p></div>'))).toBe('SCREEN_RESTRICTED');
    expect(detectScreenBlock(dom('<div role="dialog">We restrict certain activity to protect our community.</div>'))).toBe('SCREEN_RESTRICTED');
    expect(findRestrictionNotice(dom('<div role="dialog">Your account has been restricted</div>'))).not.toBeNull();
  });

  it('nada de aviso: página sem diálogo, texto fora de diálogo, ou diálogo longo com conteúdo de terceiros (comentário com as palavras)', () => {
    expect(detectScreenBlock(dom('<main><p>Tente novamente mais tarde</p></main>'))).toBeNull();
    expect(detectScreenBlock(dom('<div role="dialog"><h2>Nova mensagem</h2></div>'))).toBeNull();
    const comments = Array.from({ length: 12 }, (_, i) => '<li>comentário inventado número ' + i + ' com algum texto qualquer</li>').join('');
    const postModal = '<div role="dialog"><article><ul>' + comments + '<li>Tente novamente mais tarde, Restringimos determinadas atividades</li></ul></article></div>';
    expect(findScreenNotice(dom(postModal))).toBeNull();
    expect(dom(postModal).body.textContent!.length).toBeGreaterThan(NOTICE_MAX_CHARS);
  });

  it('modal enorme: a busca do aviso para de juntar texto logo depois de NOTICE_MAX_CHARS (não lê a árvore inteira)', () => {
    let reads = 0;
    const text = (i: number) => ({
      nodeType: 3, nodeName: '#text', childNodes: [],
      get textContent() {
        reads++;
        return 'comentário inventado ' + i;
      },
    });
    const el = { nodeType: 1, nodeName: 'DIV', textContent: null, childNodes: Array.from({ length: 10_000 }, (_, i) => text(i)) };
    const root = { querySelectorAll: () => [el] };
    expect(findScreenNotice(root as never)).toBeNull();
    expect(reads).toBeLessThan(200);
    expect(visibleTextUpTo(el as never, 50)).toBeNull();
    expect(visibleTextUpTo({ nodeType: 1, nodeName: 'DIV', textContent: null, childNodes: [text(1)] } as never, 50)).toBe('comentário inventado 1');
  });

  it('URL /challenge/ (decodificada, maiúsculas): CHALLENGE_URL com origem url; isChallengePath usa a mesma regra', () => {
    const { watch, sent } = watcher();
    expect(watch.checkPage(pageOf(dom('<main></main>')), '/Challenge/123/')).toBe('CHALLENGE_URL');
    expect(sent).toEqual([{ type: BLOCK_SIGNAL, code: 'CHALLENGE_URL', source: 'url' }]);
    expect(isChallengePath('/%63hallenge/')).toBe(true);
    expect(isChallengePath('/challenges/')).toBe(false);
  });

  it('CONTENT_STATUS leva o sinal (código e origem) e o parse do service worker descarta block inválido', () => {
    const doc = dom('<div role="dialog">Tente novamente mais tarde</div>');
    const st = answerStatus(Object.assign(doc, {}), '/explore/');
    expect(st.block).toEqual({ code: 'SCREEN_TRY_AGAIN_LATER', source: 'screen' });
    expect(parseContentStatus({ ...st })).toEqual({ loggedIn: false, visibility: st.visibility, block: st.block, account: null, accountReason: 'not_logged_in' });
    expect(parseContentStatus({ loggedIn: true, visibility: 'visible', block: { code: 'X', source: 'screen' } })).toEqual({ loggedIn: true, visibility: 'visible' });
    expect(answerStatus(dom('<main></main>'), '/explore/').block).toBeUndefined();
  });

  it('checagem periódica: sem troca de caminho e sem diálogo/alerta não procura nada; troca de rota ou diálogo novo, procura', () => {
    const doc = dom('<main></main>');
    const location = { pathname: '/explore/' };
    const watch = { report: vi.fn(), checkResponse: vi.fn(), checkPage: vi.fn(() => null), reported: [] };
    let interval: (() => void) | null = null;
    const tick = startPageWatch({ doc, location, watch, setInterval: (fn) => (interval = fn) });
    expect(interval).not.toBeNull();
    expect(watch.checkPage).toHaveBeenCalledTimes(1); // primeira passada
    tick();
    tick();
    expect(watch.checkPage).toHaveBeenCalledTimes(1);
    location.pathname = '/challenge/1/';
    tick();
    expect(watch.checkPage).toHaveBeenLastCalledWith(doc, '/challenge/1/');
    doc.body.insertAdjacentHTML('beforeend', '<div role="alert">Try again later</div>');
    tick();
    expect(watch.checkPage).toHaveBeenCalledTimes(3);
  });
});
