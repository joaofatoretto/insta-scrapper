// O que conta como lido, na página de revisão: o coração da segurança dela. Uma mensagem só pode ser aprovada depois de lida, e lida quer dizer que cada linha,
// da primeira à última e sem pular nenhuma, ficou inteira na área livre da janela por SETTLE_MS seguidos. Rolar voando, a tecla End e segurar J não leem nada.
// Sem relógio nem escuta: quem chama diz a hora, e chama de novo quando a próxima linha pode ficar pronta.

/** Por quanto tempo uma linha precisa ficar à vista; e, para quem decide, há quanto tempo a mensagem precisa estar escolhida. */
export const SETTLE_MS = 350;

export interface Reading {
  /** Quantas linhas já foram lidas, sem buraco a partir da primeira. */
  read: number;
  /** O tamanho do texto quando foram contadas: se ele muda antes do fim, as linhas são outras. */
  size: string;
  /** Desde quando cada linha está inteira na área livre, sem ter saído; null = não está. */
  since: (number | null)[];
  /** Quando a última linha ficou lida (performance.now()); null = ainda não. Lida é lida: só outro texto volta isto a null. */
  seenAt: number | null;
  /** Falta uma linha que está fora da área livre, já conferido: só então a tela diz isso. */
  away: boolean;
}
export const unread = (): Reading => ({ read: 0, size: '', since: [], seenAt: null, away: false });

/** Uma linha, ou uma área, de cima a baixo na janela. */
export interface Span {
  top: number;
  bottom: number;
}

/** Inteira na área livre; um pixel é só arredondamento. */
export const inside = (l: Span, area: Span): boolean => l.top >= area.top - 1 && l.bottom <= area.bottom + 1;

/** Ninguém está vendo esta mensagem agora: a contagem do tempo recomeça. O que já foi lido fica. */
export function lose(r: Reading): void {
  r.since = [];
}

/** Confere as linhas agora. Devolve em quantos ms a próxima pode ficar lida; null = nada a esperar. */
export function follow(r: Reading, lines: readonly Span[], size: string, area: Span, now: number): number | null {
  if (r.size !== size) Object.assign(r, { size, read: 0, since: [] });
  const on = lines.map((l) => inside(l, area));
  r.since = on.map((x, i) => (x ? (r.since[i] ?? now) : null));
  for (let t = r.since[r.read]; t != null && now - t >= SETTLE_MS; t = r.since[r.read]) r.read++;
  r.away = on.slice(r.read).includes(false);
  if (r.read >= lines.length) {
    r.seenAt = now;
    return null;
  }
  const next = r.since[r.read];
  return next == null ? null : next + SETTLE_MS - now;
}
