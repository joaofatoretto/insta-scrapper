// Filtros e nota de aderência de pessoas (sessão 4.5): funções puras sobre os dados de um perfil, sem rede, banco ou sorteio: a mesma
// entrada dá sempre a mesma resposta. Três valores em tudo: yes, no e unknown. unknown = falta o dado (perfil ainda não lido, bio curta
// demais para saber o idioma): nunca conta como "não combina". Bios e nomes são dado não confiável: aqui só se procura texto neles.
// Fora de propósito: inferir ou guardar atributo sensível (saúde, religião, política, orientação sexual, etnia e parecidos).
import { z } from 'zod';

export const ACCOUNT_TYPES = ['personal', 'business', 'creator'] as const;
export type AccountTypeName = (typeof ACCOUNT_TYPES)[number];

/** O que os filtros sabem de uma pessoa. null = não se sabe; read = o perfil foi lido inteiro (aí texto vazio é "não tem"). */
export interface PersonFacts {
  read: boolean;
  fullName: string | null;
  biography: string | null;
  followers: number | null;
  /** account_type do Instagram (1 pessoal, 2 business, 3 criador). */
  accountType: number | null;
  isBusiness: boolean | null;
  category: string | null;
  externalUrl: string | null;
  isPrivate: boolean | null;
}

export type Verdict = 'yes' | 'no' | 'unknown';

// Texto ------------------------------------------------------------------------------------------------------------------

/** Minúsculas, sem acento e com as letras "enfeitadas" (negrito matemático, largura cheia) como letras comuns. */
export const plainText = (s: string): string => s.normalize('NFKC').toLowerCase().normalize('NFD').replace(/\p{M}+/gu, '');

const TERM_MAX = 60;
export const TERMS_MAX = 50;

/** Um termo procurado: palavra ou frase inteira ("loja" não acha "lojas"); com * no fim, o começo da palavra ("loj*"). */
export const termSchema = z.string().trim().min(1).max(TERM_MAX).refine((t) => /[\p{L}\p{N}]/u.test(plainText(t)), 'termo sem letra nem número');
const termsSchema = z.array(termSchema).min(1).max(TERMS_MAX);

/** Compilar custa mais que procurar, e um filtro procura os mesmos termos em milhares de pessoas. */
const patterns = new Map<string, RegExp>();
const MAX_PATTERNS = 2_000;

function termPattern(term: string): RegExp {
  const known = patterns.get(term);
  if (known) return known;
  const prefix = term.trim().endsWith('*');
  const body = plainText(term.trim().replace(/\*+$/, '')).trim().split(/\s+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
  const re = new RegExp('(?<![\\p{L}\\p{N}])' + body + (prefix ? '' : '(?![\\p{L}\\p{N}])'), 'u');
  if (patterns.size >= MAX_PATTERNS) patterns.clear();
  patterns.set(term, re);
  return re;
}

/** O primeiro termo (como foi escrito) achado num texto, ou null. */
export function findTerm(text: string | null, terms: readonly string[]): string | null {
  if (text === null || text === '') return null;
  const plain = plainText(text);
  return terms.find((t) => termPattern(t).test(plain)) ?? null;
}

// Idioma da bio ----------------------------------------------------------------------------------------------------------

export const LANGUAGES = ['pt', 'en', 'es', 'fr', 'it', 'de', 'other'] as const;
export type LanguageCode = (typeof LANGUAGES)[number];
export interface LanguageGuess {
  /** unknown = bio vazia, curta ou ambígua: não é um palpite. other = escrita em outro alfabeto. */
  code: LanguageCode | 'unknown';
  /** 0 a 1: quanta evidência há e quanto ela se separa do segundo idioma. */
  confidence: number;
}
/** Abaixo disto o idioma é unknown. */
export const LANGUAGE_MIN_CONFIDENCE = 0.6;
const MIN_WORDS = 3;

const words = (s: string) => new Set(s.split(' '));
/**
 * Palavras de ligação e outras muito próprias de cada idioma (1 ponto). Uma palavra que mais de um idioma usa está em todos eles, para não
 * separá-los. Palavras que o mundo todo põe na bio ("coach", "business", "founder", "marketing") ficam de fora: não dizem o idioma.
 */
const LANGUAGE_WORDS: Record<Exclude<LanguageCode, 'other'>, ReadonlySet<string>> = {
  pt: words('não você vocês com uma um o a e os as à às pelo pela pelos pelas são tem há nosso nossa comigo fale conheça confira siga segue acompanhe gestão meu minha meus minhas seu sua seus suas mais muito ajudo ensino em do da dos das no na nos nas ao pra pro para por que de como também até já aqui ou nós sou somos tudo todo todos melhor vida dicas loja vendas negócio negócios conteúdo empresa empresas mulheres mãe pai filhos atendimento agende pedidos entregamos enviamos amo é está fazer sem sobre quem especialista brasil parcerias contato me te se só'),
  es: words('no tú con una un o a e y son tiene nuestro nuestra conmigo conoce sigue síguenos gestión mi mis tu tus su sus más muy ayudo enseño en el la los las del al lo para por que de dos como también hasta ya aquí soy somos todo todos mejor vida consejos tienda ventas negocio negocios contenido empresa empresas mujeres mamá papá madre hijos envíos pedidos amo es está hacer sin sobre quien especialista contacto me te se sólo'),
  en: words('the and of with your you my i we is are for to in on at by from do no pro a as so me us our us it this that not all about more just be helping help love who what how here making living working'),
  fr: words('le la les des du de d l et a en un une je tu vous nous est es sont pour dans sur par mon ma mes votre vos plus vie chez au aux pas femmes me te se on'),
  it: words('il lo la i gli le di del della dei e a o con una un io è sono per in nel sul da mio mia miei vostro più vita che non aiuto donne si me te se'),
  de: words('der die das und mit ein eine ich du wir ist sind für in auf von mein meine dein deine mehr leben nicht zu im am bei aus frauen es so da'),
};
/** Marcas de escrita próprias de um idioma: 1 ponto por palavra, no máximo MAX_MARKS (sozinhas não decidem: podem vir só de nomes). */
const LANGUAGE_MARKS: [LanguageCode, RegExp][] = [
  ['pt', /[ãõ]|ç[ao]s?$|[êâ]ncia|dades?$|lh[aeo]s?$|nh[ao]s?$/u], ['es', /ñ|ci[óo]n(?:es)?$|dad(?:es)?$/u], ['fr', /[èœ]|eaux?$/u], ['de', /ß|ung$/u], ['it', /zion[ei]$/u],
];
const MAX_MARKS = 2;
/** O Instagram limita a bio a 150 caracteres; o que passar disto não muda a resposta e só custaria tempo. */
const MAX_BIO_CHARS = 500;

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Idioma provável de uma bio. Links, e-mails, @contas e #hashtags não contam. */
export function detectLanguage(bio: string | null): LanguageGuess {
  const none: LanguageGuess = { code: 'unknown', confidence: 0 };
  if (bio === null) return none;
  const text = bio.slice(0, MAX_BIO_CHARS).normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+|\S+@\S+\.\S+|[@#][\p{L}\p{N}_.]+|\b[\w-]+\.(?:com|net|org|br|me|io|co)\S*/gu, ' ');
  const tokens = text.match(/[\p{L}\p{M}]+/gu) ?? [];
  if (tokens.length === 0) return none;
  const letters = tokens.join('');
  const foreign = [...letters].filter((c) => /[\p{L}]/u.test(c) && !/\p{Script=Latin}/u.test(c)).length;
  // Alfabeto sem espaço entre palavras (japonês, chinês): conta letras, não palavras.
  if (foreign >= 6 && foreign / [...letters].length > 0.5) return { code: 'other', confidence: 0.9 };
  if (tokens.length < MIN_WORDS) return none;
  // Cada palavra conta uma vez: repetir não é mais evidência.
  const distinct = [...new Set(tokens)];
  const marks = new Map(LANGUAGE_MARKS.map(([code, re]) => [code, distinct.filter((w) => w.length > 3 && re.test(w)).length]));
  const points = (Object.entries(LANGUAGE_WORDS) as [LanguageCode, ReadonlySet<string>][])
    .map(([code, set]) => [code, distinct.filter((w) => set.has(w)).length + Math.min(MAX_MARKS, marks.get(code) ?? 0)] as const)
    .sort((a, b) => b[1] - a[1]);
  const [first, second] = [points[0]!, points[1]!];
  const top = first[1];
  if (top < 2) return none;
  // Evidência: 2 pontos = 0,5 (pouco); 3 = 0,75; 5 = 0,94. Separação: o dobro do segundo idioma já basta; empate = 0.
  const confidence = round2((1 - 2 ** (1 - top)) * Math.min(1, (2 * (top - second[1])) / top));
  return { code: confidence >= LANGUAGE_MIN_CONFIDENCE ? first[0] : 'unknown', confidence };
}

/** Tipo de conta: account_type; sem ele, is_business diz só se é business (not_business = pessoal ou criador). */
export function accountTypeOf(p: Pick<PersonFacts, 'accountType' | 'isBusiness'>): AccountTypeName | 'not_business' | null {
  if (p.accountType !== null && p.accountType >= 1 && p.accountType <= 3) return ACCOUNT_TYPES[p.accountType - 1]!;
  return p.isBusiness === true ? 'business' : p.isBusiness === false ? 'not_business' : null;
}

// Condições (de um filtro ou de uma regra da nota) -----------------------------------------------------------------------

/** O resultado de uma condição e, no yes, onde e o que foi achado (o termo procurado, nunca o texto da pessoa). */
export interface Check {
  verdict: Verdict;
  in?: 'name' | 'bio' | 'category';
  term?: string;
  value?: string | number;
}
const YES = { verdict: 'yes' } as const;
const NO = { verdict: 'no' } as const;
const UNKNOWN = { verdict: 'unknown' } as const;

function hasTerm(p: PersonFacts, terms: readonly string[]): Check {
  for (const [where, text] of [['name', p.fullName], ['bio', p.biography]] as const) {
    const term = findTerm(text, terms);
    if (term !== null) return { ...YES, in: where, term };
  }
  return p.read || (p.fullName !== null && p.biography !== null) ? NO : UNKNOWN;
}

function followersIn(p: PersonFacts, min: number | undefined, max: number | undefined): Check {
  if (p.followers === null) return UNKNOWN;
  return (min === undefined || p.followers >= min) && (max === undefined || p.followers <= max) ? { ...YES, value: p.followers } : NO;
}

function typeIn(p: PersonFacts, any: readonly AccountTypeName[]): Check {
  const t = accountTypeOf(p);
  if (t === null) return UNKNOWN;
  if (t !== 'not_business') return any.includes(t) ? { ...YES, value: t } : NO;
  const open = any.filter((x) => x !== 'business').length;
  return open === 0 ? NO : open === 2 ? { ...YES, value: 'personal/creator' } : UNKNOWN;
}

function categoryIn(p: PersonFacts, any: readonly string[]): Check {
  const term = findTerm(p.category, any);
  if (term !== null) return { ...YES, in: 'category', term };
  return p.read || (p.category !== null && p.category !== '') ? NO : UNKNOWN;
}

const linkOf = (p: PersonFacts): Check => (p.externalUrl !== null && p.externalUrl !== '' ? YES : p.read ? NO : UNKNOWN);
const privateOf = (p: PersonFacts): Check => (p.isPrivate === null ? UNKNOWN : p.isPrivate ? YES : NO);

function languageIn(guess: LanguageGuess, any: readonly LanguageCode[]): Check {
  if (guess.code === 'unknown') return UNKNOWN;
  return any.includes(guess.code) ? { ...YES, value: guess.code } : NO;
}

/** yes e no trocados (quer o contrário da condição). */
const expect = (c: Check, wanted: boolean): Verdict => (c.verdict === 'unknown' ? 'unknown' : (c.verdict === 'yes') === wanted ? 'yes' : 'no');

// Filtros ----------------------------------------------------------------------------------------------------------------

const count = z.number().int().nonnegative();
const languagesSchema = z.array(z.enum(LANGUAGES)).min(1).max(LANGUAGES.length);
const accountTypesSchema = z.array(z.enum(ACCOUNT_TYPES)).min(1).max(ACCOUNT_TYPES.length);
const rangeOk = (r: { min?: number | undefined; max?: number | undefined }) => r.min === undefined || r.max === undefined || r.min <= r.max;

/** Combináveis: a pessoa passa quando todos os presentes dão yes. */
export const peopleFiltersSchema = z
  .object({
    /** Algum destes termos no nome ou na bio. */
    keywords: termsSchema.optional(),
    /** Nenhum destes termos no nome nem na bio. */
    excludeKeywords: termsSchema.optional(),
    followers: z.object({ min: count.optional(), max: count.optional() }).strict().refine(rangeOk, 'min maior que max').optional(),
    accountTypes: accountTypesSchema.optional(),
    /** Algum destes termos na categoria. */
    categories: termsSchema.optional(),
    isPrivate: z.boolean().optional(),
    hasLink: z.boolean().optional(),
    languages: languagesSchema.optional(),
  })
  .strict();
export type PeopleFilters = z.infer<typeof peopleFiltersSchema>;
export const FILTER_NAMES = ['keywords', 'excludeKeywords', 'followers', 'accountTypes', 'categories', 'isPrivate', 'hasLink', 'languages'] as const;
export type FilterName = (typeof FILTER_NAMES)[number];

/** O veredito de cada filtro presente. */
export function applyFilters(p: PersonFacts, language: LanguageGuess, f: PeopleFilters): { filter: FilterName; verdict: Verdict }[] {
  const out: { filter: FilterName; verdict: Verdict }[] = [];
  const add = (filter: FilterName, verdict: Verdict) => out.push({ filter, verdict });
  if (f.keywords) add('keywords', hasTerm(p, f.keywords).verdict);
  if (f.excludeKeywords) add('excludeKeywords', expect(hasTerm(p, f.excludeKeywords), false));
  if (f.followers) add('followers', followersIn(p, f.followers.min, f.followers.max).verdict);
  if (f.accountTypes) add('accountTypes', typeIn(p, f.accountTypes).verdict);
  if (f.categories) add('categories', categoryIn(p, f.categories).verdict);
  if (f.isPrivate !== undefined) add('isPrivate', expect(privateOf(p), f.isPrivate));
  if (f.hasLink !== undefined) add('hasLink', expect(linkOf(p), f.hasLink));
  if (f.languages) add('languages', languageIn(language, f.languages).verdict);
  return out;
}

/** Um no decide; sem no, um unknown deixa a pessoa de fora por falta de dado. */
export function combine(verdicts: readonly Verdict[]): Verdict {
  return verdicts.includes('no') ? 'no' : verdicts.includes('unknown') ? 'unknown' : 'yes';
}

// Nota de aderência ------------------------------------------------------------------------------------------------------

const pointsSchema = z.number().int().min(1).max(1_000);
const keywordGroupSchema = z.object({ terms: termsSchema, points: pointsSchema }).strict();

/** O perfil de cliente ideal (config.json, customerProfile). Cada regra dá os pontos dela inteiros ou nada; avoid tira. */
export const customerProfileSchema = z
  .object({
    /** Cada grupo conta uma vez, mesmo com vários termos achados. */
    keywords: z.array(keywordGroupSchema).max(20).optional(),
    avoid: z.array(keywordGroupSchema).max(20).optional(),
    followers: z.object({ min: count.optional(), max: count.optional(), points: pointsSchema }).strict().refine(rangeOk, 'min maior que max').optional(),
    accountTypes: z.object({ any: accountTypesSchema, points: pointsSchema }).strict().optional(),
    categories: z.object({ any: termsSchema, points: pointsSchema }).strict().optional(),
    languages: z.object({ any: languagesSchema, points: pointsSchema }).strict().optional(),
    hasLink: z.object({ points: pointsSchema }).strict().optional(),
    public: z.object({ points: pointsSchema }).strict().optional(),
  })
  .strict()
  .refine((c) => Object.values(c).some((v) => v !== undefined && (!Array.isArray(v) || v.length > 0)), 'nenhuma regra');
export type CustomerProfile = z.infer<typeof customerProfileSchema>;

export const SCORE_RULES = ['keywords', 'avoid', 'followers', 'accountTypes', 'categories', 'languages', 'hasLink', 'public'] as const;
/** De onde veio cada parcela: a regra, os pontos (negativos em avoid) e o que casou (o termo da config, o número ou o código). */
export const scorePointSchema = z.object({
  rule: z.enum(SCORE_RULES),
  points: z.number().int(),
  in: z.enum(['name', 'bio', 'category']).optional(),
  term: z.string().optional(),
  value: z.union([z.string(), z.number()]).optional(),
});
export type ScorePoint = z.infer<typeof scorePointSchema>;
export const scoreSchema = z.object({
  /** A soma de points. */
  score: z.number().int(),
  /** A maior nota possível com esta config. */
  max: z.number().int(),
  points: z.array(scorePointSchema),
  /** Regras sem dado para decidir: os pontos em jogo (não somados). */
  unknown: z.array(z.object({ rule: z.enum(SCORE_RULES), points: z.number().int() })),
});
export type Score = z.infer<typeof scoreSchema>;

export function scorePerson(p: PersonFacts, language: LanguageGuess, c: CustomerProfile): Score {
  const s: Score = { score: 0, max: 0, points: [], unknown: [] };
  const rule = (name: ScorePoint['rule'], check: Check, points: number) => {
    if (points > 0) s.max += points;
    if (check.verdict === 'no') return;
    if (check.verdict === 'unknown') {
      s.unknown.push({ rule: name, points });
      return;
    }
    const { verdict: _, ...why } = check;
    s.points.push({ rule: name, points, ...why });
    s.score += points;
  };
  for (const g of c.keywords ?? []) rule('keywords', hasTerm(p, g.terms), g.points);
  for (const g of c.avoid ?? []) rule('avoid', hasTerm(p, g.terms), -g.points);
  if (c.followers) rule('followers', followersIn(p, c.followers.min, c.followers.max), c.followers.points);
  if (c.accountTypes) rule('accountTypes', typeIn(p, c.accountTypes.any), c.accountTypes.points);
  if (c.categories) rule('categories', categoryIn(p, c.categories.any), c.categories.points);
  if (c.languages) rule('languages', languageIn(language, c.languages.any), c.languages.points);
  if (c.hasLink) rule('hasLink', linkOf(p), c.hasLink.points);
  if (c.public) {
    const v = expect(privateOf(p), false);
    rule('public', { verdict: v }, c.public.points);
  }
  return s;
}

/** A nota alcança min? unknown = depende das regras sem dado. */
export function reaches(s: Score, min: number): Verdict {
  const sum = (sign: 1 | -1) => s.unknown.reduce((t, u) => t + (Math.sign(u.points) === sign ? u.points : 0), 0);
  if (s.score + sum(-1) >= min) return 'yes';
  return s.score + sum(1) < min ? 'no' : 'unknown';
}
