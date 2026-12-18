// Registro do hook de rede (hook.js no main world) pelo service worker, sem APIs do Chrome: testável com uma API simulada.
import { INSTAGRAM_URL_PATTERN } from '@insta/shared';

export const NET_HOOK_SCRIPT_ID = 'insta-net-hook';

/** O script registrado: main world, antes dos scripts da página, só no frame principal, persistente. */
export const NET_HOOK_SCRIPT = {
  id: NET_HOOK_SCRIPT_ID,
  js: ['hook.js'],
  matches: [INSTAGRAM_URL_PATTERN],
  runAt: 'document_start',
  world: 'MAIN',
  allFrames: false,
  persistAcrossSessions: true,
} as const;
export type NetHookScript = typeof NET_HOOK_SCRIPT;

/** Camada fina sobre chrome.scripting (content scripts registrados dinamicamente). */
export interface ScriptingApi {
  getRegistered(ids: string[]): Promise<{ id: string }[]>;
  register(scripts: NetHookScript[]): Promise<void>;
  update(scripts: NetHookScript[]): Promise<void>;
}

export type HookRegistration = 'registered' | 'updated' | 'failed';

/**
 * Garante o hook registrado com a definição atual: atualiza se já existe, registra se não. Idempotente; nunca lança
 * (uma falha não derruba o service worker). Abas já abertas só ganham o hook ao recarregar; depois de um reload da
 * extensão o hook antigo segue na página e o content script novo volta a recebê-lo (init com nonce novo).
 */
export async function ensureNetHook(api: ScriptingApi): Promise<HookRegistration> {
  try {
    const existing = await api.getRegistered([NET_HOOK_SCRIPT_ID]);
    if (existing.some((s) => s.id === NET_HOOK_SCRIPT_ID)) {
      await api.update([NET_HOOK_SCRIPT]);
      return 'updated';
    }
    try {
      await api.register([NET_HOOK_SCRIPT]);
      return 'registered';
    } catch {
      // Corrida com outra chamada que registrou no meio tempo: atualiza.
      await api.update([NET_HOOK_SCRIPT]);
      return 'updated';
    }
  } catch {
    return 'failed';
  }
}

/** Serializa as chamadas (partida do worker, onInstalled e onStartup podem coincidir). */
export function createHookRegistrar(api: ScriptingApi): () => Promise<HookRegistration> {
  let chain: Promise<unknown> = Promise.resolve();
  return () => {
    const next = chain.then(() => ensureNetHook(api));
    chain = next.catch(() => undefined);
    return next;
  };
}
