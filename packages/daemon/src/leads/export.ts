// Exportação de leads em CSV (sessão 5.2). O arquivo traz dados de pessoas: nunca vai para dentro de um repositório git (este, uma worktree
// dele ou outro), nunca substitui um arquivo sem overwrite e nasce 600. Os valores vêm do Instagram e do usuário: além das aspas do CSV, uma
// célula que a planilha leria como fórmula ganha um apóstrofo. As colunas são separadas por ponto e vírgula, como o Excel em português espera; um em inglês
// separaria por vírgula e ignoraria as aspas no meio de uma coluna: por isso nenhuma célula tem quebra de linha, e uma fórmula colada numa vírgula também
// ganha o apóstrofo.
import { existsSync, lstatSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { LeadInteraction, LeadOrigin, LeadView } from '@insta/shared';

/** O caminho não serve; a mensagem diz por quê. */
export class ExportPathError extends Error {
  override name = 'ExportPathError';
}
const fail = (m: string) => new ExportPathError(m);
const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException).code ?? 'erro';
const EXISTS = 'o arquivo já existe: escolha outro nome, ou overwrite para substituir.';

/** A pasta e as de cima dela, até a raiz. */
function* upFrom(dir: string): Generator<string> {
  for (let d = dir; ; d = dirname(d)) {
    yield d;
    if (dirname(d) === d) return;
  }
}

/** A raiz deste projeto, com ou sem .git (rodando do src ou do dist); null = não achada. */
function projectRoot(): string | null {
  for (const d of upFrom(realpathSync(dirname(fileURLToPath(import.meta.url))))) if (existsSync(join(d, 'pnpm-workspace.yaml'))) return d;
  return null;
}

/** O caminho de verdade do arquivo a gravar, ou ExportPathError. Os links simbólicos da pasta são resolvidos antes de olhar onde ela está. */
export function exportTarget(path: string, overwrite: boolean): string {
  if (/^[a-z]:[\\/]/i.test(path)) throw fail('use o caminho do WSL (uma pasta de C: fica em /mnt/c/).');
  if (path.includes('\0') || !isAbsolute(path)) throw fail('path precisa ser um caminho absoluto.');
  const wanted = resolve(path);
  if (extname(wanted).toLowerCase() !== '.csv') throw fail('path precisa terminar em .csv.');
  let dir: string;
  try {
    dir = realpathSync(dirname(wanted));
  } catch (err) {
    throw fail('a pasta não existe ou não abre (' + codeOf(err) + '): crie-a antes.');
  }
  const root = projectRoot();
  for (const d of upFrom(dir)) {
    if (d === root || existsSync(join(d, '.git'))) throw fail('a pasta fica dentro de um repositório git, e dados de leads nunca vão para um: escolha outra.');
  }
  const target = join(dir, basename(wanted));
  const there = lstatSync(target, { throwIfNoEntry: false });
  if (there !== undefined) {
    if (!there.isFile()) throw fail('já existe algo com esse nome que não é um arquivo comum: escolha outro.');
    if (!overwrite) throw fail(EXISTS);
  }
  return target;
}

/** Grava o arquivo inteiro ou nada. Sem overwrite, um arquivo que apareceu nesse meio-tempo também não é substituído. */
export function writeExport(target: string, text: string, overwrite: boolean): void {
  const file = overwrite ? target + '.' + process.pid + '.tmp' : target;
  let mine = false;
  try {
    writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    mine = true;
    writeFileSync(file, text);
    if (overwrite) renameSync(file, target);
  } catch (err) {
    if (mine) rmSync(file, { force: true });
    throw fail(codeOf(err) === 'EEXIST' ? EXISTS : 'não deu para gravar o arquivo (' + codeOf(err) + ').');
  }
}

const SEPARATOR = ';';
/**
 * O começo de uma coluna (da célula, depois de um ;, ou colado numa vírgula) que uma planilha leria como fórmula, também depois de espaços, aspas ou caracteres
 * invisíveis. Depois da vírgula, um espaço comum basta para ser texto: "feito à mão, @loja" fica como está.
 */
const FORMULA = /(^|;)(?=[\s\p{C}\p{M}"]*[=+\-@＝＋－＠])|(,)(?=[\p{C}\p{M}"]*[=+\-@＝＋－＠])/gu;
const BREAKS = /[\t\n\v\f\r\u{85}\u{2028}\u{2029}]+/gu;

/** Uma célula do CSV. */
export function csvCell(value: string | number | null): string {
  if (value === null) return '';
  if (typeof value === 'number') return String(value);
  const safe = value.replaceAll('\0', '').replace(BREAKS, ' ').replace(FORMULA, "$1$2'");
  return /[",;]/.test(safe) ? '"' + safe.replaceAll('"', '""') + '"' : safe;
}

const LABELS: Record<LeadInteraction, string> = {
  commented: 'comentou em', liked: 'curtiu', follower: 'segue', following: 'seguido por', suggested: 'sugerido por', manual: 'manual',
};
function originText(o: LeadOrigin): string {
  if (o.interaction === 'manual') return LABELS.manual;
  if (o.interaction !== 'commented' && o.interaction !== 'liked') return LABELS[o.interaction] + ' ' + (o.handle ?? 'conta ' + o.targetId);
  return LABELS[o.interaction] + ' ' + (o.shortcode === null ? 'post ' + o.targetId : 'https://www.instagram.com/p/' + o.shortcode + '/') + (o.handle === null ? '' : ' de ' + o.handle);
}

const iso = (ms: number) => new Date(ms).toISOString();
const COLUMNS: readonly [string, (l: LeadView) => string | number | null][] = [
  ['id', (l) => l.id],
  ['handle', (l) => l.person.username],
  ['perfil', (l) => (l.person.username === null ? null : 'https://www.instagram.com/' + l.person.username + '/')],
  ['nome', (l) => l.person.fullName],
  ['status', (l) => l.status],
  ['suprimido', (l) => l.suppressed.join(' | ')],
  ['etiquetas', (l) => l.tags.join(' | ')],
  ['listas', (l) => l.lists.join(' | ')],
  ['origens', (l) => l.origins.map(originText).join(' | ')],
  ['seguidores', (l) => l.person.followers],
  ['tipo_de_conta', (l) => l.person.accountType],
  ['categoria', (l) => l.person.category],
  ['link', (l) => l.person.externalUrl],
  ['privado', (l) => (l.person.isPrivate === null ? null : l.person.isPrivate ? 'sim' : 'não')],
  ['bio', (l) => l.person.biography],
  ['notas', (l) => l.notes.map((n) => n.text).join(' | ')],
  ['salvo_em', (l) => iso(l.createdAt)],
  ['atualizado_em', (l) => iso(l.updatedAt)],
];

/** O CSV: UTF-8 com BOM (o Excel lê os acentos), ponto e vírgula, CRLF, uma linha por lead. */
export function leadsCsv(leads: readonly LeadView[]): string {
  const rows = [COLUMNS.map(([name]) => name), ...leads.map((l) => COLUMNS.map(([, of]) => csvCell(of(l))))];
  return '\u{FEFF}' + rows.map((r) => r.join(SEPARATOR) + '\r\n').join('');
}
