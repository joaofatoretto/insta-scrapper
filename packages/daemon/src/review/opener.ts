// pnpm review (sessão 6.4): abre a página de revisão e a mantém aberta enquanto roda. É o que o card do Jarvis começa: ele lê o endereço do que aparece aqui.
//   - com o daemon já no ar, só o avisa (review_hold), e parar aqui não mexe nele;
//   - sem daemon, começa um, que para junto.
// O endereço não leva segredo nenhum: quem dá a sessão à página é o daemon, e só enquanto estes avisos chegam.
import { Method, REVIEW_HOLD_EVERY_MS, REVIEW_PATH, reviewHoldResultSchema } from '@insta/shared';
import type { Rpc } from '../rpc-client';

export interface OpenerIo {
  port: number;
  /** Lê o token agora: um daemon novo pode ter acabado de criá-lo. Lança se não há token. */
  rpc(): Rpc;
  /** Há alguém respondendo na porta? */
  answers(): Promise<boolean>;
  startDaemon(): OwnDaemon;
  out(line: string): void;
  err(line: string): void;
  sleep(ms: number): Promise<void>;
  /** Aborta quando pedem para parar. */
  signal: AbortSignal;
  holder: string;
}

export interface OwnDaemon {
  readonly exited: boolean;
  stop(): Promise<void>;
}

const STARTUP_MS = 30_000;
const POLL_MS = 250;

export async function runOpener(io: OpenerIo): Promise<number> {
  let own: OwnDaemon | null = null;
  const hold = async (on: boolean) => (await io.rpc()(Method.review_hold, { holder: io.holder, on }));
  try {
    if (await io.answers()) io.out('daemon: já está no ar na porta ' + io.port + ' (parar aqui não o para).');
    else {
      io.out('daemon: não estava no ar; começando um, que para junto com esta página.');
      own = io.startDaemon();
      for (let waited = 0; !(await io.answers()); waited += POLL_MS) {
        if (io.signal.aborted) return 0;
        if (own.exited || waited >= STARTUP_MS) {
          io.err('review: o daemon não subiu (o motivo está acima).');
          return 1;
        }
        await io.sleep(POLL_MS);
      }
    }
    // Outro pnpm review começou o daemon no mesmo instante, e o daqui saiu porque a porta já tinha dono: vale o do outro.
    if (own?.exited) own = null;
    const first = await hold(true);
    if (!first.ok) {
      io.err(first.error.code === 'UNKNOWN_METHOD' ? 'review: o daemon no ar é de antes desta página: pnpm build, pare-o e comece de novo.'
        : first.error.code === 'UNAUTHORIZED' ? 'review: o daemon na porta ' + io.port + ' usa outro token (outra INSTA_CONFIG_DIR?).' : 'review: ' + first.error.code + ': ' + first.error.message);
      return 1;
    }
    if (reviewHoldResultSchema.safeParse(first.result).data?.ready !== true) {
      io.err('review: o daemon no ar não tem os arquivos da página: pnpm build, pare-o e comece de novo.');
      return 1;
    }
    io.out('Página de revisão: http://127.0.0.1:' + io.port + REVIEW_PATH);
    io.out('Ela fica aberta enquanto isto roda.');
    let down = false;
    for (;;) {
      await io.sleep(REVIEW_HOLD_EVERY_MS);
      if (io.signal.aborted) return 0;
      const ok = await hold(true).then((r) => r.ok, () => false);
      if (own?.exited) {
        if (!ok) {
          io.err('review: o daemon parou.');
          return 1;
        }
        // Quem responde é o de outro pnpm review, que ficou com a porta.
        own = null;
      }
      if (!ok && !down) io.err('review: o daemon não responde; a página volta quando ele voltar.');
      if (ok && down) io.out('daemon: voltou.');
      down = !ok;
    }
  } catch (err) {
    io.err('review: ' + (err instanceof Error ? err.message : 'erro inesperado'));
    return 1;
  } finally {
    // As sessões caem já, sem esperar o prazo.
    await hold(false).catch(() => undefined);
    await own?.stop();
  }
}
