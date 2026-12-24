// Job 'browse' (sessão 6.2): a navegação normal entre dois envios de uma campanha, para a conta não fazer só DM. Abre a página inicial e, se houver, perfis
// de criadores que o banco já conhece (os ids vêm nos params; o handle é lido na hora). Cada página é um page_view do governador. Nada do que aparece é
// guardado, e nenhuma conversa é aberta.
import { BROWSE_JOB, ErrorCode, browseJobParamsSchema } from '@insta/shared';
import type { BrowseJobParams } from '@insta/shared';
import { JobInterrupt } from './types';
import type { JobType } from './types';

export const browseJob: JobType<BrowseJobParams> = {
  type: BROWSE_JOB,
  paramsSchema: browseJobParamsSchema,
  async step(ctx, job) {
    const pages = ['https://www.instagram.com/'];
    for (const id of job.params.profiles) {
      const handle = ctx.read.getUser(id)?.username ?? null;
      if (handle !== null) pages.push('https://www.instagram.com/' + handle.toLowerCase() + '/');
    }
    const at = Number.isInteger(job.cursor) ? (job.cursor as number) : 0;
    const url = pages[at];
    if (url !== undefined) {
      const r = await ctx.rpc('navigate', { url });
      // Um perfil que não abre não importa; o que precisa do governador ou do usuário, sim.
      if (!r.ok && (at === 0 || r.error.code !== ErrorCode.BAD_REQUEST)) throw new JobInterrupt(r.error.code, r.error.retryAt ?? null);
    }
    const done = Math.min(at + 1, pages.length);
    return { cursor: done, progress: { done, total: pages.length, unit: 'páginas' }, ...(done === pages.length ? { done: { pages: done } } : {}) };
  },
};
