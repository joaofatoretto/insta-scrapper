// Retenção (sessão 5.1): apaga os leads frios e o que o banco guarda dessas pessoas. Só quando pedido (pnpm -s insta retention --apply).
//
// Frio = o status de agora não é respondeu nem convertido (quem respondeu e depois foi descartado também esfria), sem atividade no lead há
// mais de N dias (origem, lista, etiqueta, nota, status), sem nenhuma leitura da pessoa nesse prazo (users.updated_at), fora das listas salvas
// por filter_users nesse prazo, fora da fila de leitura de um job que ainda não terminou, sem mensagem aprovada ou com o envio sem resposta
// certa (sessão 6.1), e sem estar à espera numa campanha que não acabou (sessão 6.2). Então só some o que tem mais de N dias: nenhum
// resultado recente perde gente.
// O que sai: o lead (origens, listas, etiquetas, notas, histórico), o perfil, os posts que o perfil trouxe, os comentários da pessoa, as
// relações, e as linhas dela nos resultados dos jobs (banco e arquivos). O que fica:
//   - suppressions: quem não pode receber DM continua sem poder (só id, motivo e data);
//   - messages (sessão 6.1): das que foram enviadas, o id da pessoa, as datas e o hash do texto (sem o texto nem o handle), para ninguém receber a
//     mesma mensagem duas vezes; as outras saem inteiras;
//   - campaign_entries (sessão 6.2): das mensagens que foram, só o id da pessoa e o motivo; as outras saem com a mensagem, e quem nem tinha texto sai;
//     (a linha de dm_replies, sessão 6.3, com a hora da resposta, sai);
//   - lead_past_contacts: quem já foi contatado (só id, até onde e se estava descartado), para não voltar como novo;
//   - o perfil e os dados de quem também é um criador que outra leitura usa (creatorsAmong): desses sai só o lead;
//   - ids numéricos soltos (cursores de jobs, coautores), e o que outras pessoas escreveram (uma menção numa legenda ou num comentário) ou já
//     foi exportado para fora do banco.
// Saem também as listas salvas por filter_users mais velhas que o prazo.
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { LEAD_COLD_STATUSES } from '@insta/shared';
import type { LeadStatus, LeadsRetentionResult } from '@insta/shared';
import type { Store } from '../db/store';
import { DAY_MS } from '../governor/governor';
import { Leads } from './leads';

/** SQL: src e dst de um job_items 'tipo:src:dst'. */
const REST = "substr(ref_id, instr(ref_id, ':') + 1)";
const EDGE = { kind: "substr(ref_id, 1, instr(ref_id, ':') - 1)", src: `substr(${REST}, 1, instr(${REST}, ':') - 1)`, dst: `substr(${REST}, instr(${REST}, ':') + 1)` };
/**
 * SQL: a aresta é da pessoa apagada: ela curtiu, comentou, foi marcada, segue, é seguida ou foi sugerida. Ser a origem de uma sugestão não
 * conta: a linha é da conta sugerida.
 */
const theirs = (e: { kind: string; src: string; dst: string }) =>
  `((${e.kind} <> 'suggested' AND ${e.src} IN (SELECT id FROM temp.purged)) OR (${e.kind} IN ('follows', 'suggested') AND ${e.dst} IN (SELECT id FROM temp.purged)))`;

/** SQL: os status de um job que não roda mais. */
const FINISHED = "('done', 'failed', 'cancelled')";

/** Desfaz a transação de uma prévia. */
class Preview extends Error {}

/** Tira de um arquivo de resultado as linhas das pessoas apagadas (atômico, 600). Sem arquivo = nada a fazer. */
function cleanResultFile(path: string, gone: ReadonlySet<string>): void {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
  const lines = text.split('\n');
  const kept = lines.filter((line) => {
    if (line === '') return true;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return true;
    }
    const is = (v: unknown) => typeof v === 'string' && gone.has(v);
    if (o.kind === 'user') return !is(o.id);
    if (o.kind === 'post') return !is(o.ownerId);
    return !((o.edge !== 'suggested' && is(o.srcId)) || ((o.edge === 'follows' || o.edge === 'suggested') && is(o.dstId)));
  });
  if (kept.length === lines.length) return;
  const tmp = path + '.' + process.pid + '.tmp';
  try {
    writeFileSync(tmp, kept.join('\n'), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Apaga os leads frios e devolve quantos (só contagens). apply false = as mesmas contas, e nada muda. */
export function runRetention(store: Store, days: number, apply: boolean): LeadsRetentionResult {
  const { sql } = store.db;
  const leads = new Leads(store);
  const now = store.now();
  const cutoff = now - days * DAY_MS;
  const run = (q: string, ...p: (string | number)[]) => Number(sql.prepare(q).run(...p).changes);
  const all = <T>(q: string, ...p: (string | number)[]) => sql.prepare(q).all(...p) as T[];

  const work = (): LeadsRetentionResult => {
    sql.exec('CREATE TEMP TABLE IF NOT EXISTS purged (id TEXT PRIMARY KEY); DELETE FROM temp.purged;');
    const peopleLists = run('DELETE FROM people_lists WHERE created_at < ?', cutoff);
    const cold = all<{ id: string; status: LeadStatus }>(
      `SELECT l.user_id AS id, l.status AS status FROM leads l JOIN users u ON u.id = l.user_id
       WHERE l.status IN (SELECT value FROM json_each(?)) AND l.updated_at < ? AND u.updated_at < ?
         AND NOT EXISTS (SELECT 1 FROM people_list_items i WHERE i.user_id = l.user_id)
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.user_id = l.user_id AND m.status IN ('approved', 'sending', 'uncertain'))
         AND NOT EXISTS (SELECT 1 FROM campaign_entries e JOIN campaigns c ON c.id = e.campaign_id LEFT JOIN messages m ON m.id = e.message_id
           WHERE e.user_id = l.user_id AND c.status <> 'done' AND e.code IS NULL AND (m.status IS NULL OR m.status = 'draft'))
         AND (u.username IS NULL OR lower(u.username) NOT IN (
           SELECT h.value FROM jobs j, json_each(j.params, '$.handles') h WHERE j.type = 'profile' AND j.status NOT IN ${FINISHED}
           UNION SELECT json_extract(j.params, '$.handle') FROM jobs j WHERE j.type = 'engage' AND j.status NOT IN ${FINISHED} AND json_extract(j.params, '$.handle') IS NOT NULL
           UNION SELECT h.value FROM jobs j, json_each(j.cursor, '$.queue') h WHERE j.type = 'similar' AND j.status NOT IN ${FINISHED} AND j.cursor IS NOT NULL))`,
      JSON.stringify(LEAD_COLD_STATUSES), cutoff, cutoff,
    );
    const byStatus: Partial<Record<LeadStatus, number>> = {};
    for (const l of cold) {
      byStatus[l.status] = (byStatus[l.status] ?? 0) + 1;
      const reached = leads.contactReached(l.id);
      if (reached !== null) run('INSERT OR REPLACE INTO lead_past_contacts (user_id, status, discarded, at) VALUES (?, ?, ?, ?)', l.id, reached, l.status === 'descartado' ? 1 : 0, now);
      run('DELETE FROM leads WHERE user_id = ?', l.id);
    }
    // De todo lead frio (também do que fica como criador: a conversa com ele era do CRM), e as mais velhas que o prazo a quem não é lead.
    const old = `(user_id IN (SELECT value FROM json_each(?)) OR (updated_at < ? AND (user_id IS NULL OR user_id NOT IN (SELECT user_id FROM leads))))`;
    const whose = [JSON.stringify(cold.map((l) => l.id)), cutoff] as const;
    const messages = run(`DELETE FROM messages WHERE status IN ('draft', 'failed', 'cancelled') AND ${old}`, ...whose) +
      run(`UPDATE messages SET text = NULL, handle = NULL WHERE status = 'sent' AND text IS NOT NULL AND ${old}`, ...whose);
    run('UPDATE message_approvals SET text = NULL WHERE message_id IN (SELECT id FROM messages WHERE text IS NULL)');
    run('DELETE FROM campaign_entries WHERE message_id IS NULL AND user_id IN (SELECT value FROM json_each(?))', JSON.stringify(cold.map((l) => l.id)));
    // As respostas a DMs (sessão 6.3): até onde o contato foi já ficou em lead_past_contacts.
    // De quem respondeu depois de já ter sido apagado, só ela dizia isso: fica anotado antes de sair.
    run("UPDATE lead_past_contacts SET status = 'respondeu' WHERE status = 'contatado' AND user_id NOT IN (SELECT value FROM json_each(?)) AND user_id IN (SELECT user_id FROM dm_replies WHERE seen_at < ?)", ...whose);
    run('DELETE FROM dm_replies WHERE user_id IN (SELECT value FROM json_each(?)) OR (seen_at < ? AND user_id NOT IN (SELECT user_id FROM leads))', ...whose);
    const creators = creatorsAmong(store, cold.map((l) => l.id));
    const gone = new Set(cold.map((l) => l.id).filter((id) => !creators.has(id)));
    run('INSERT INTO temp.purged (id) SELECT value FROM json_each(?)', JSON.stringify([...gone]));
    const erased = gone.size === 0 ? { posts: 0, comments: 0, relations: 0 } : erasePeople(gone);
    return {
      applied: apply, days, cutoff, leads: cold.length, byStatus, profiles: { deleted: gone.size, kept: creators.size }, ...erased, messages, peopleLists,
      remaining: all<{ n: number }>('SELECT COUNT(*) AS n FROM leads')[0]!.n,
    };
  };

  const erasePeople = (gone: ReadonlySet<string>) => {
    const mine = `((kind = 'user' AND ref_id IN (SELECT id FROM temp.purged))
      OR (kind = 'post' AND ref_id IN (SELECT id FROM posts WHERE owner_id IN (SELECT id FROM temp.purged)))
      OR (kind = 'edge' AND ${theirs(EDGE)}))`;
    // Os arquivos antes do COMMIT (como a fila faz ao gravar): se um falha, o banco volta atrás e repetir o comando termina o serviço.
    if (apply) {
      // O caminho sai da pasta deste banco, nunca de result_path (absoluto): num banco copiado ele aponta para os arquivos do original.
      for (const j of all<{ id: string }>(`SELECT id FROM jobs WHERE result_path IS NOT NULL AND id IN (SELECT job_id FROM job_items WHERE ${mine})`)) {
        cleanResultFile(join(dirname(store.db.path), 'jobs', j.id + '.jsonl'), gone);
      }
    }
    run(`DELETE FROM job_items WHERE ${mine}`);
    const relations = run(`DELETE FROM edges WHERE ${theirs({ kind: 'kind', src: 'src_id', dst: 'dst_id' })}`);
    const comments = run('DELETE FROM comments WHERE user_id IN (SELECT id FROM temp.purged)');
    const posts = run('DELETE FROM posts WHERE owner_id IN (SELECT id FROM temp.purged)');
    run('DELETE FROM search_results WHERE user_id IN (SELECT id FROM temp.purged)');
    // Os handles: a última consulta de cada um, e os que um job terminado guardou (os pedidos do 'profile', os perfis abertos do 'similar').
    const handles = new Set(
      all<{ h: string }>(
        `SELECT lower(username) AS h FROM users WHERE username IS NOT NULL AND id IN (SELECT id FROM temp.purged)
         UNION SELECT handle FROM profile_lookups WHERE user_id IN (SELECT id FROM temp.purged)`,
      ).map((r) => r.h),
    );
    // Um handle reaproveitado pode já ser de outra conta: a consulta dela fica.
    run('DELETE FROM profile_lookups WHERE user_id IN (SELECT id FROM temp.purged) OR (user_id IS NULL AND handle IN (SELECT value FROM json_each(?)))', JSON.stringify([...handles]));
    for (const [type, column, field] of [['profile', 'params', 'handles'], ['similar', 'cursor', 'queue']] as const) {
      for (const j of all<{ id: string; json: string }>(`SELECT id, ${column} AS json FROM jobs WHERE type = ? AND ${column} IS NOT NULL AND status IN ${FINISHED}`, type)) {
        const o = JSON.parse(j.json) as Record<string, unknown> | null;
        const list = o?.[field];
        if (!Array.isArray(list)) continue;
        const kept = list.filter((h) => !handles.has(h as string));
        if (kept.length !== list.length) run(`UPDATE jobs SET ${column} = ? WHERE id = ?`, JSON.stringify({ ...o, [field]: kept }), j.id);
      }
    }
    run(`UPDATE jobs SET params = json_remove(params, '$.handle') WHERE type = 'engage' AND status IN ${FINISHED} AND json_extract(params, '$.handle') IN (SELECT value FROM json_each(?))`, JSON.stringify([...handles]));
    run('DELETE FROM users WHERE id IN (SELECT id FROM temp.purged)');
    return { posts, comments, relations };
  };

  let preview: LeadsRetentionResult | null = null;
  let done: LeadsRetentionResult;
  try {
    done = store.transaction(() => {
      const r = work();
      if (apply) return r;
      preview = r;
      throw new Preview();
    });
  } catch (err) {
    if (err instanceof Preview && preview !== null) return preview;
    throw err;
  }
  // O SQLite só marca o espaço como livre: refaz o arquivo e esvazia o WAL, senão o texto apagado continuaria legível neles. Sempre, mesmo
  // sem nada a apagar agora: repetir o comando completa uma vez que tenha falhado aqui.
  sql.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  return done;
}

/**
 * Destas pessoas, as que também são criadores que outra leitura usa: a conta do próprio usuário, o alvo de um job (list_posts, audiência,
 * seguidores, parecidas...), ou o dono de um post que um job, uma busca, get_post ou um download trouxe. Os posts que vieram só com a
 * leitura do perfil (get_profile, enrich_users, os perfis que similar_accounts abre) não contam, nem o alvo de um engage ou de uma mensagem
 * (sessão 6.1): aquecer um lead não o torna criador. O alvo de um job vale pelo id do cursor e pelo
 * handle pedido: o criador pode ter trocado de handle depois.
 */
function creatorsAmong(store: Store, ids: readonly string[]): Set<string> {
  if (ids.length === 0) return new Set();
  const rows = store.db.sql
    .prepare(
      `SELECT value AS id FROM json_each(?) WHERE value IN (
         SELECT id FROM accounts
         UNION SELECT p.owner_id FROM job_items i JOIN jobs j ON j.id = i.job_id JOIN posts p ON p.id = i.ref_id
           WHERE i.kind = 'post' AND j.type NOT IN ('profile', 'similar', 'engage', 'outbound') AND p.owner_id IS NOT NULL
         UNION SELECT json_extract(cursor, '$.userId') FROM jobs WHERE cursor IS NOT NULL AND json_extract(cursor, '$.userId') IS NOT NULL
         UNION SELECT json_extract(cursor, '$.rootId') FROM jobs WHERE cursor IS NOT NULL AND json_extract(cursor, '$.rootId') IS NOT NULL
         UNION SELECT p.owner_id FROM post_lookups l JOIN posts p ON p.id = l.post_id WHERE p.owner_id IS NOT NULL
         UNION SELECT p.owner_id FROM search_results s JOIN posts p ON p.id = s.post_id WHERE p.owner_id IS NOT NULL
         UNION SELECT u.id FROM jobs j JOIN users u ON u.username = json_extract(j.params, '$.handle') WHERE j.type <> 'engage'
         UNION SELECT l.user_id FROM jobs j JOIN profile_lookups l ON l.handle = json_extract(j.params, '$.handle') WHERE l.user_id IS NOT NULL AND j.type <> 'engage'
         UNION SELECT t.value FROM jobs j, json_tree(j.cursor) t WHERE j.type = 'download' AND j.cursor IS NOT NULL AND t.key = 'owner' AND t.value IS NOT NULL
       )`,
    )
    .all(JSON.stringify(ids)) as { id: string }[];
  return new Set(rows.map((r) => r.id));
}
