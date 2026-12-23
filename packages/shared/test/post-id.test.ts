import { describe, expect, it } from 'vitest';
import { IG_ID_EPOCH_MS, takenAtFromPostId } from '../src/ig/post-id';

// Ids inventados, montados de um instante conhecido: (ms desde a época do Instagram) << 23, mais bits de fragmento.
const idAt = (ms: number, shard = 1234n): string => (((BigInt(ms - IG_ID_EPOCH_MS)) << 23n) | shard).toString();
const T = Date.UTC(2026, 10, 18, 14, 29, 43, 567);

describe('takenAtFromPostId', () => {
  it('devolve os segundos Unix do instante do id (descarta os ms)', () => {
    expect(takenAtFromPostId(idAt(T))).toBe(Math.floor(T / 1_000));
    expect(takenAtFromPostId(idAt(T, 0n))).toBe(Math.floor(T / 1_000));
    expect(takenAtFromPostId(idAt(T, (1n << 23n) - 1n))).toBe(Math.floor(T / 1_000));
  });

  it('usa só a parte antes do _ do dono', () => {
    expect(takenAtFromPostId(idAt(T) + '_1000000001')).toBe(Math.floor(T / 1_000));
  });

  it('o instante zero da época do Instagram', () => {
    expect(takenAtFromPostId(idAt(IG_ID_EPOCH_MS + 1_000))).toBe(Math.floor((IG_ID_EPOCH_MS + 1_000) / 1_000));
  });

  it('null para o que não é id: vazio, letras, sinal, sufixo ruim, longo demais, ausente', () => {
    for (const bad of ['', 'abc', '12a', '-5', '1.5', ' 123', '123_', '_123', '123_abc', '1_2_3', '9'.repeat(26)]) {
      expect(takenAtFromPostId(bad), bad).toBeNull();
    }
    expect(takenAtFromPostId(undefined)).toBeNull();
    expect(takenAtFromPostId(null)).toBeNull();
  });

  it('null quando o id deslocado dá 0 (pk pequeno)', () => {
    expect(takenAtFromPostId('0')).toBeNull();
    expect(takenAtFromPostId('8388607')).toBeNull();
    expect(takenAtFromPostId('8388608')).not.toBeNull();
  });

  it('null quando o resultado não é um número seguro', () => {
    expect(takenAtFromPostId('9'.repeat(25))).toBeNull();
  });
});
