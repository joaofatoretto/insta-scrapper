// Página indisponível (sessão 2.1): o perfil inexistente mantém a URL /<handle>/, sem PolarisProfilePageContentQuery nem
// perfil embutido (net-probe, 2026-12-19), e o detector achou o aviso ao vivo em 2026-12-19 numa interface pt-BR (sem
// registrar qual rótulo casou nem o elemento). Páginas inventadas: só estrutura e rótulos de interface, nenhum dado real.
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { igStatusResultSchema, igTabStatusSchema } from '@insta/shared';
import { igStatus } from '../src/logic';
import type { BrowserApi } from '../src/logic';
import { parseContentStatus } from '../src/messages';
import { answerStatus, detectPageNotice } from '../src/page';
import { CONTROL_MAP, LABELS, SELECTORS, findPageUnavailable } from '../src/selectors';

const NAV = '<nav><a role="link" href="/"><svg aria-label="Página inicial"></svg></a><a role="link" href="/direct/inbox/"><span>Mensagens</span></a></nav>';
const UNAVAILABLE_PT =
  '<main><div><span dir="auto">Esta página não está disponível.</span>' +
  '<span dir="auto">O link em que você clicou pode não estar funcionando, ou a página pode ter sido removida. <a href="/">Voltar para o Instagram.</a></span>' +
  '</div></main>';
const UNAVAILABLE_EN = "<main><h2>Sorry, this page isn't available.</h2><div>The link you followed may be broken, or the page may have been removed.</div></main>";
const PROFILE = '<main><header><section><h2>perfil_inventado</h2><button type="button">Seguir</button></section></header>' +
  '<div><span>Bio inventada</span></div></main>';

function doc(html: string, cookies: string[] = ['ds_user_id=1000000042']) {
  const d = new JSDOM('<!doctype html><body>' + html + '</body>', { url: 'https://www.instagram.com/perfil_inexistente/' }).window.document;
  for (const c of cookies) d.cookie = c;
  return Object.assign(d, {});
}

describe('página indisponível: detector (selectors.ts)', () => {
  it('acha o título em pt-BR (detectado ao vivo) e em inglês (hipótese), com ou sem o ponto final', () => {
    expect(findPageUnavailable(doc(NAV + UNAVAILABLE_PT))).toBe(true);
    expect(findPageUnavailable(doc(NAV + UNAVAILABLE_EN))).toBe(true);
    expect(findPageUnavailable(doc('<h1>  Esta página não está   disponível </h1>'))).toBe(true);
    expect(LABELS.pageUnavailable.observed).toEqual(['Esta página não está disponível.']);
    expect(CONTROL_MAP.pageUnavailable.status).toBe('parcial');
    expect(SELECTORS.pageUnavailable).toBe(CONTROL_MAP.pageUnavailable.css);
  });

  it('perfil normal, a frase dentro de um texto maior, num post ou num diálogo: não é o aviso', () => {
    expect(findPageUnavailable(doc(NAV + PROFILE))).toBe(false);
    expect(findPageUnavailable(doc('<main><span>Minha bio: Esta página não está disponível. Brincadeira!</span></main>'))).toBe(false);
    expect(findPageUnavailable(doc('<main><article><span>Esta página não está disponível.</span></article></main>'))).toBe(false);
    expect(findPageUnavailable(doc('<div role="dialog"><span>Esta página não está disponível.</span></div>'))).toBe(false);
    // Só a linha de baixo (sem o título) não basta.
    expect(findPageUnavailable(doc('<main><span>O link em que você clicou pode não estar funcionando, ou a página pode ter sido removida.</span></main>'))).toBe(false);
  });
});

describe('página indisponível: CONTENT_STATUS e ig_status', () => {
  it('answerStatus manda pageNotice "unavailable" (só o tipo, nenhum texto da página); página normal não manda', () => {
    const s = answerStatus(doc(NAV + UNAVAILABLE_PT), '/perfil_inexistente/');
    expect(s).toMatchObject({ loggedIn: true, pageNotice: 'unavailable' });
    const json = JSON.stringify(s);
    for (const leak of ['Esta página', 'link em que', 'Voltar']) expect(json).not.toContain(leak);
    expect(answerStatus(doc(NAV + PROFILE), '/perfil_inventado/')).not.toHaveProperty('pageNotice');
    // PageLike mínimo (sem querySelectorAll): nada procurado.
    const min = { querySelector: () => null, cookie: '', visibilityState: 'visible' };
    expect(detectPageNotice(min, '/perfil_inexistente/')).toBeNull();
    expect(answerStatus(min)).not.toHaveProperty('pageNotice');
  });

  it('só numa página de perfil, de post ou de reel: em outra rota (ou sem caminho) o aviso nunca é informado', () => {
    const d = doc(NAV + UNAVAILABLE_PT);
    expect(detectPageNotice(d, '/perfil_inexistente/')).toBe('unavailable');
    expect(detectPageNotice(d, '/perfil_inexistente/reels/')).toBe('unavailable');
    // Post ou reel inexistente (sessão 2.3; a mesma frase vista ao vivo num shortcode inventado).
    for (const path of ['/p/EXEMPLO01/', '/reel/EXEMPLO01/', '/reels/EXEMPLO01/', '/perfil/p/EXEMPLO01/', '/perfil/reel/EXEMPLO01/', 'p/EXEMPLO01']) {
      expect(detectPageNotice(d, path), path).toBe('unavailable');
      expect(answerStatus(d, path), path).toMatchObject({ pageNotice: 'unavailable' });
    }
    expect(detectPageNotice(doc(NAV + UNAVAILABLE_EN), '/p/EXEMPLO01/')).toBe('unavailable');
    // Post normal (a legenda ou um comentário com a frase fica dentro do article): nada.
    expect(detectPageNotice(doc(NAV + '<main><article><span>Esta página não está disponível.</span></article></main>'), '/p/EXEMPLO01/')).toBeNull();
    for (const path of ['/', '/explore/', '/reels/', '/direct/inbox/', '/accounts/edit/', '/explore/tags/exemplo/', '/stories/perfil/1/']) {
      expect(detectPageNotice(d, path), path).toBeNull();
      expect(answerStatus(d, path), path).not.toHaveProperty('pageNotice');
    }
    expect(detectPageNotice(d, undefined)).toBeNull();
    expect(answerStatus(d)).not.toHaveProperty('pageNotice');
  });

  it('parseContentStatus guarda pageNotice conhecido e descarta o resto', () => {
    const base = { loggedIn: true, visibility: 'visible' };
    expect(parseContentStatus({ ...base, pageNotice: 'unavailable' })).toEqual({ ...base, pageNotice: 'unavailable' });
    for (const bad of ['outro', 1, null, { texto: 'x' }]) expect(parseContentStatus({ ...base, pageNotice: bad })).toEqual(base);
  });

  it('ig_status repassa pageNotice ao daemon; os schemas aceitam o campo e uma extensão antiga sem ele', async () => {
    const api: BrowserApi = {
      queryTabs: async () => [{ id: 1, windowId: 1, url: 'https://www.instagram.com/perfil_inexistente/', active: true }],
      getWindow: async () => ({ state: 'normal', type: 'normal', focused: true }),
      getTab: async () => undefined,
      sendMessage: async () => ({ loggedIn: true, visibility: 'visible', pageNotice: 'unavailable' }),
      injectContentScript: async () => {},
      scheduleReload: () => {},
      log: () => {},
    };
    expect(await igStatus(api)).toMatchObject({ ok: true, result: { tabOpen: true, pageNotice: 'unavailable' } });
    api.sendMessage = async () => ({ loggedIn: true, visibility: 'visible' });
    const old = await igStatus(api);
    expect(old.ok && 'pageNotice' in old.result).toBe(false);
    const tab = { tabOpen: true, loggedIn: true, url: 'https://www.instagram.com/x/', visible: true };
    expect(igTabStatusSchema.parse({ ...tab, pageNotice: 'unavailable' }).pageNotice).toBe('unavailable');
    expect(igTabStatusSchema.safeParse(tab).success).toBe(true);
    // Aviso desconhecido (extensão mais nova): descartado, o ig_status não falha.
    const future = igTabStatusSchema.safeParse({ ...tab, pageNotice: 'aviso_futuro' });
    expect(future.success).toBe(true);
    expect(future.success && 'pageNotice' in future.data && future.data.pageNotice !== undefined).toBe(false);
    expect(igStatusResultSchema.safeParse({ ...tab, pageNotice: 42, extensionConnected: true, breaker: { open: false } }).success).toBe(true);
    expect(igStatusResultSchema.parse({ ...tab, pageNotice: 'unavailable', extensionConnected: true, breaker: { open: false } }).pageNotice).toBe('unavailable');
  });
});
