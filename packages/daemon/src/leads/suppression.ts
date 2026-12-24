// Lista de supressão (sessão 5.1): quem pediu para parar, respondeu não, bloqueou ou já é cliente nunca recebe DM. suppressionOf é a
// checagem central: todo envio (épico 6) a chama logo antes de agir, e qualquer motivo devolvido = não envia. Vale para quem é lead e para
// quem não é. A chave é o id do Instagram; uma supressão dada só pelo handle vale por ele até a primeira leitura dizer de quem é
// (upsertUser a troca pelo id).
import { profileHandle } from '@insta/shared';
import type { SuppressionReason } from '@insta/shared';
import { USER_ID_PATTERN } from '../db/store';
import type { Store } from '../db/store';

/** Uma pessoa pelo id ou, sem ele, pelo handle (sem @). */
export type PersonKey = { userId: string } | { handle: string };

function validId(id: string): string {
  if (typeof id !== 'string' || !USER_ID_PATTERN.test(id)) throw new Error('supressão: id inválido');
  return id;
}

function validHandle(raw: string): string {
  const h = profileHandle(raw);
  if (h === null) throw new Error('supressão: handle inválido');
  return h;
}

/** Os ids que o banco conhece com este handle, agora ou na última consulta dele. */
function idsOf(store: Store, handle: string): string[] {
  const looked = store.profileLookups([handle])[0]?.user_id ?? null;
  return [...new Set([...store.usersByUsername(handle).map((u) => u.id), ...(looked === null ? [] : [looked])])];
}

/**
 * Suprime uma pessoa. Só com o handle: quem o banco conhece com ele e também o handle, porque o do banco pode estar velho e hoje ser de outra
 * pessoa; a próxima leitura desse handle decide. Devolve os ids suprimidos.
 */
export function suppress(store: Store, person: PersonKey, reason: SuppressionReason): string[] {
  let keys: string[];
  if ('userId' in person) keys = [validId(person.userId)];
  else {
    const handle = validHandle(person.handle);
    keys = [...idsOf(store, handle), '@' + handle];
  }
  store.transaction(() => {
    const stmt = store.db.sql.prepare('INSERT OR IGNORE INTO suppressions (person, reason, created_at) VALUES (?, ?, ?)');
    for (const key of keys) stmt.run(key, reason, store.now());
  });
  return keys.filter((k) => !k.startsWith('@'));
}

/**
 * Tira um motivo (deixou de ser cliente, engano); os outros continuam valendo. Só a entrada exata: a do id, ou a que ainda espera por um
 * handle. Um handle pode ser de mais de uma pessoa do banco, e liberar uma não pode liberar a outra. Devolve se havia.
 */
export function unsuppress(store: Store, person: PersonKey, reason: SuppressionReason): boolean {
  const key = 'userId' in person ? validId(person.userId) : '@' + validHandle(person.handle);
  return Number(store.db.sql.prepare('DELETE FROM suppressions WHERE person = ? AND reason = ?').run(key, reason).changes) > 0;
}

/**
 * Os motivos pelos quais esta pessoa não pode receber DM; vazio = pode. O id é obrigatório: só com o handle não daria para saber (a pessoa
 * pode ter trocado de handle, ou a retenção ter apagado o perfil), e sem ele isto lança. No envio, passar também o handle que vai ser aberto:
 * se ele é de alguém suprimido, não envia.
 */
export function suppressionOf(store: Store, person: { userId: string; handle?: string }): SuppressionReason[] {
  const keys = new Set([validId(person.userId)]);
  const known = store.getUser(person.userId)?.username ?? null;
  if (known !== null) keys.add('@' + known.toLowerCase());
  if (person.handle !== undefined) {
    const handle = validHandle(person.handle);
    keys.add('@' + handle);
    for (const id of idsOf(store, handle)) keys.add(id);
  }
  const rows = store.db.sql
    .prepare('SELECT DISTINCT reason FROM suppressions WHERE person IN (SELECT value FROM json_each(?)) ORDER BY reason')
    .all(JSON.stringify([...keys])) as { reason: SuppressionReason }[];
  return rows.map((r) => r.reason);
}
