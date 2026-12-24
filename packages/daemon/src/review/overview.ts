// O que o painel da página de revisão mostra (sessão 6.4): só lê, e só o banco e o que o daemon já sabe. Nada aqui pergunta algo à aba nem gasta orçamento.
import type { CampaignView, LimitsResult, BreakerStatusResult } from '@insta/shared';
import { OUTBOUND_JOB } from '@insta/shared';
import type { Store } from '../db/store';
import { DAY_MS } from '../governor/governor';
import type { ReviewError, ReviewOverview, ReviewQueued, ReviewUncertain } from './types';

const QUEUE_SHOWN = 5;
const ERRORS_SHOWN = 6;
const ERRORS_DAYS = 7;

export function overviewOf(store: Store, extensionConnected: boolean, known: { campaigns: CampaignView[]; limits: LimitsResult; breaker: BreakerStatusResult }): ReviewOverview {
  const all = <T>(sql: string, ...params: (string | number)[]): T[] => store.db.sql.prepare(sql).all(...params) as T[];
  const now = store.now();
  const next = all<{ at: number | null }>('SELECT MAX(next_at) AS at FROM campaigns')[0]!.at;
  // Como o agendador: uma mensagem de cada campanha por vez, começando pela que espera há mais tempo.
  const queue = all<Omit<ReviewQueued, 'sending'> & { sending: number }>(
    `SELECT m.id AS id, c.name AS campaign, COALESCE(u.username, m.handle) AS handle, u.full_name AS name, m.status = 'sending' AS sending,
       ROW_NUMBER() OVER (PARTITION BY c.id ORDER BY m.status = 'sending' DESC, e.attempts, e.id) AS turn
     FROM campaign_entries e JOIN campaigns c ON c.id = e.campaign_id JOIN messages m ON m.id = e.message_id LEFT JOIN users u ON u.id = e.user_id
     WHERE c.status = 'active' AND m.status IN ('approved', 'sending') ORDER BY sending DESC, turn, COALESCE(c.next_at, 0), c.created_at`,
  );
  // O mais novo por último: um aviso que chega não empurra os botões dos outros.
  const uncertain = all<ReviewUncertain>(
    `SELECT m.id AS id, m.kind AS kind, COALESCE(u.username, m.handle) AS handle, u.full_name AS name, m.shortcode AS shortcode, m.text AS text, c.id AS campaignId, c.name AS campaign, COALESCE(m.sending_at, m.updated_at) AS at
     FROM messages m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN campaign_entries e ON e.message_id = m.id LEFT JOIN campaigns c ON c.id = e.campaign_id
     WHERE m.status = 'uncertain' ORDER BY m.updated_at, m.id`,
  );
  const since = now - ERRORS_DAYS * DAY_MS;
  const messages = all<ReviewError>(
    `SELECT m.updated_at AS at, COALESCE(m.code, 'INTERNAL') AS code, NULL AS job, COALESCE(u.username, m.handle) AS handle, c.name AS campaign
     FROM messages m LEFT JOIN users u ON u.id = m.user_id LEFT JOIN campaign_entries e ON e.message_id = m.id LEFT JOIN campaigns c ON c.id = e.campaign_id
     WHERE m.status IN ('failed', 'uncertain') AND m.updated_at >= ? ORDER BY m.updated_at DESC LIMIT ?`, since, ERRORS_SHOWN,
  );
  // De um envio que já aparece pela mensagem, o job não repete a linha.
  const jobs = all<ReviewError>(
    `SELECT j.updated_at AS at, j.error_code AS code, j.type AS job, NULL AS handle, NULL AS campaign FROM jobs j
     WHERE j.status IN ('failed', 'paused') AND j.error_code IS NOT NULL AND j.updated_at >= ?
       AND NOT (j.type = ? AND EXISTS (SELECT 1 FROM messages m WHERE m.id = json_extract(j.params, '$.id') AND m.status IN ('failed', 'uncertain')))
     ORDER BY j.updated_at DESC LIMIT ?`, since, OUTBOUND_JOB, ERRORS_SHOWN,
  );
  return {
    at: now, extensionConnected, ...known,
    nextAt: next !== null && next > now ? next : null,
    queue: queue.slice(0, QUEUE_SHOWN).map(({ id, campaign, handle, name, sending }) => ({ id, campaign, handle, name, sending: sending === 1 })),
    queued: queue.length,
    uncertain: uncertain.map((u) => ({ ...u })),
    errors: [...messages, ...jobs].map((e) => ({ ...e })).sort((a, b) => b.at - a.at).slice(0, ERRORS_SHOWN),
  };
}
