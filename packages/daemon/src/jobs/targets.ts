// Alvos de um pedido sobre posts que já estão no banco (sessão 3.1, job download; sessão 3.2, exportação para o video-script):
// ids ou shortcodes (posts), os posts de um dono (handle, mais novos primeiro) ou o resultado de um job (jobId, na ordem dele).
// Só o banco: o que não está nele vem como ausente (NOT_IN_DB), nunca é procurado no Instagram.
import { POST_ID_PATTERN, SHORTCODE_PATTERN } from '../db/store';
import type { PostRow, Store } from '../db/store';

/** O que a resolução lê do banco (StepContext.read e Store servem). */
export type TargetRead = Pick<Store, 'getPost' | 'postByPk' | 'postsByShortcodes' | 'usersByUsername' | 'postsOfOwner' | 'jobPosts'>;

export interface PostTargetParams {
  posts?: readonly string[] | undefined;
  handle?: string | undefined;
  jobId?: string | undefined;
  limit?: number | undefined;
}

/** Um alvo: o post do banco, ou o que foi pedido e não está nele (id ou shortcode). */
export type PostTarget = { row: PostRow } | { row: null; id: string | null; shortcode: string | null };

/**
 * Os alvos no banco, na ordem; repetidos saem uma vez. posts: id ('<pk>_<dono>'), pk sozinho (só dígitos: procurado como id,
 * depois pelo pk) ou shortcode; o que não achar vem como ausente. handle e jobId: até limit (padrão max); nenhum post = code
 * NOT_IN_DB.
 */
export function resolvePostTargets(read: TargetRead, p: PostTargetParams, max: number): { targets: PostTarget[]; code: string | null } {
  const seen = new Set<string>();
  const targets: PostTarget[] = [];
  const add = (row: PostRow) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    targets.push({ row });
  };
  const limit = p.limit ?? max;
  if (p.posts) {
    for (const input of new Set(p.posts)) {
      const idLike = POST_ID_PATTERN.test(input);
      const row =
        (idLike ? read.getPost(input) ?? read.postByPk(input) : null) ??
        (SHORTCODE_PATTERN.test(input) ? read.postsByShortcodes([input])[0] ?? null : null);
      if (row) add(row);
      else targets.push(idLike ? { row: null, id: input, shortcode: null } : { row: null, id: null, shortcode: input });
    }
    return { targets, code: null };
  }
  let rows: PostRow[] = [];
  if (p.handle !== undefined) {
    const owner = read.usersByUsername(p.handle)[0];
    rows = owner ? read.postsOfOwner(owner.id, limit) : [];
  } else if (p.jobId !== undefined) {
    rows = read.jobPosts(p.jobId, { limit });
  }
  for (const r of rows.slice(0, limit)) add(r);
  return { targets, code: targets.length === 0 ? 'NOT_IN_DB' : null };
}
