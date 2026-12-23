// Aba simulada que só abre perfis (sessão 4.5), para os testes de enriquecimento do daemon e do MCP. Handles, ids e textos inventados.
import { ErrorCode } from '@insta/shared';
import { FakeExtensionError, fakeTabStatus } from '../src/testing';
import type { FakeHandler } from '../src/testing';
import { fixtureText } from './fake-ig-tab';

const PAGE = 'abcdef0123456789abcdef0123456789';
const STATS = { count: 0, bytes: 0, dropped: 0, rejected: 0, skipped: 0, invalid: 0 };

export const uidOf = (n: number): string => String(7_000_000_000 + n);
export const handleN = (n: number): string => 'pessoa_' + n;

/** Um perfil como o Instagram o devolve (nomes de campo dele). */
export interface FakePerson {
  full_name?: string;
  biography?: string;
  follower_count?: number;
  account_type?: number;
  is_business?: boolean;
  category?: string;
  external_url?: string;
  is_private?: boolean;
  /** A página não existe (aviso), abriu sem os dados ou nem respondeu à navegação. */
  gone?: 'notice' | 'silent' | 'timeout';
  /** O handle agora é de outra conta. */
  id?: string;
}

export class FakePeopleTab {
  /** Handles visitados, na ordem. */
  readonly visits: string[] = [];
  readonly #people: (handle: string) => FakePerson;
  #current = '';
  #seq = 5;
  /** Chamado a cada visita, antes de responder (para segurar ou derrubar). */
  onVisit: ((n: number) => void | Promise<void>) | null = null;

  constructor(people: (handle: string) => FakePerson = () => ({})) {
    this.#people = people;
  }

  #body(handle: string): string {
    const { gone: _, id, ...over } = this.#people(handle);
    const j = JSON.parse(fixtureText('profile-page'));
    const uid = id ?? uidOf(Number(handle.split('_')[1] ?? 0));
    // Privado por padrão: a leitura não espera a grade.
    Object.assign(j.data.user, { username: handle, id: uid, pk: uid, is_private: true, ...over });
    j.data.user.friendship_status.following = false;
    return JSON.stringify(j);
  }

  handlers(): Record<string, FakeHandler> {
    return {
      ig_status: () => ({ ...fakeTabStatus(), ...(this.#people(this.#current).gone === 'notice' ? { pageNotice: 'unavailable' } : {}) }),
      net_responses: () => ({ pageId: PAGE, entries: [], nextSeq: this.#seq, truncated: false, missed: 0, stats: STATS }),
      navigate: async (p) => {
        this.#current = new URL((p as { url: string }).url).pathname.split('/')[1]!;
        this.visits.push(this.#current);
        await this.onVisit?.(this.visits.length);
        if (this.#people(this.#current).gone === 'timeout') throw new FakeExtensionError(ErrorCode.TIMEOUT);
        return { method: 'click', ms: 1, totalMs: 1, pageId: PAGE };
      },
      net_wait: (p) => {
        const name = (p as { filter: { friendlyName?: string } }).filter.friendlyName;
        if (name !== 'PolarisProfilePageContentQuery' || this.#people(this.#current).gone !== undefined) throw new FakeExtensionError(ErrorCode.TIMEOUT);
        return {
          pageId: PAGE,
          entry: { seq: ++this.#seq, kind: 'fetch', method: 'POST', url: 'https://www.instagram.com/graphql/query', status: 200, friendlyName: name, startedAt: 1, endedAt: 2, body: this.#body(this.#current) },
        };
      },
    };
  }
}
