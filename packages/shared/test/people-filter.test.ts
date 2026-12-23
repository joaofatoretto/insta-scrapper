// Filtros, idioma e nota de aderência (sessão 4.5). Pessoas, bios e termos inventados.
import { describe, expect, it } from 'vitest';
import {
  accountTypeOf, applyFilters, combine, customerProfileSchema, detectLanguage, findTerm, peopleFiltersSchema, plainText, reaches, scorePerson,
} from '../src/index';
import type { CustomerProfile, PeopleFilters, PersonFacts } from '../src/index';

const facts = (over: Partial<PersonFacts> = {}): PersonFacts => ({
  read: true, fullName: 'Pessoa Exemplo', biography: 'Dona de uma loja de roupas em uma cidade inventada', followers: 1_000, accountType: 2, isBusiness: true,
  category: 'Loja de roupas', externalUrl: 'https://example.com/loja', isPrivate: false, ...over,
});
const unread: PersonFacts = {
  read: false, fullName: null, biography: null, followers: null, accountType: null, isBusiness: null, category: null, externalUrl: null, isPrivate: null,
};
const verdict = (p: PersonFacts, f: PeopleFilters) => combine(applyFilters(p, detectLanguage(p.biography), f).map((x) => x.verdict));

describe('termos', () => {
  it('sem acento, sem caixa, letras enfeitadas; palavra inteira, frase e prefixo com *', () => {
    expect(plainText('Ação ÚNICA')).toBe('acao unica');
    expect(findTerm('𝗟𝗼𝗷𝗮 de Decoração', ['loja'])).toBe('loja');
    expect(findTerm('Minhas lojas', ['loja'])).toBeNull();
    expect(findTerm('Minhas lojas', ['loja*'])).toBe('loja*');
    expect(findTerm('sou  dona\nde loja', ['dona de loja'])).toBe('dona de loja');
    expect(findTerm('artesanal', ['arte'])).toBeNull();
    expect(findTerm('arte.feita|à mão', ['arte'])).toBe('arte');
    expect(findTerm('DECORACAO', ['decoração'])).toBe('decoração');
    // Símbolos do termo são texto, nunca expressão regular.
    expect(findTerm('curso de c++ e (mais)', ['c++'])).toBe('c++');
    expect(findTerm('abc', ['a.c'])).toBeNull();
    expect(findTerm('', ['loja'])).toBeNull();
    expect(findTerm(null, ['loja'])).toBeNull();
  });

  it('termo vazio, só de símbolos ou longo demais é recusado', () => {
    for (const bad of ['', '  ', '*', '🔥', 'x'.repeat(61)]) expect(peopleFiltersSchema.safeParse({ keywords: [bad] }).success, bad).toBe(false);
    expect(peopleFiltersSchema.safeParse({ keywords: [] }).success).toBe(false);
    expect(peopleFiltersSchema.safeParse({ outro: 1 }).success).toBe(false);
    expect(peopleFiltersSchema.safeParse({ followers: { min: 10, max: 5 } }).success).toBe(false);
  });
});

describe('detectLanguage', () => {
  it('bios em cada idioma, com confiança', () => {
    const cases = {
      pt: ['Ajudo mulheres a vender mais com conteúdo 💡 Atendimento em todo o Brasil', 'Mãe da Bia e do Théo | dicas de receitas para você', 'Decoração e móveis sob medida. Não fazemos envios', 'Cursos para empresas que querem vender mais pela internet', 'Gestão de estoque para restaurantes'],
      en: ['Helping you grow your small business with simple content', 'Mom of two and part time writer. All about my life', 'The best coffee in town, from our family to you'],
      es: ['Ayudo a mujeres a vender más con contenido', 'Mamá de dos hijos y dueña de una tienda en Ciudad Inventada', 'Hacemos envíos a todo el país. Pedidos aquí'],
      fr: ['Créatrice de contenu pour les femmes, conseils dans la vie'],
      it: ['Aiuto le donne con i consigli della mia vita'],
      de: ['Ich bin Mama und mache Tipps für das Leben mit Kindern'],
      other: ['ありがとうございます東京のカフェ', 'Привет из вымышленного города'],
    };
    for (const [code, bios] of Object.entries(cases)) {
      for (const bio of bios) {
        const g = detectLanguage(bio);
        expect(g.code, bio).toBe(code);
        expect(g.confidence).toBeGreaterThanOrEqual(0.6);
        expect(g.confidence).toBeLessThanOrEqual(1);
      }
    }
  });

  it('sem bio, curta, só links, contas, tags ou emojis, ou ambígua: unknown, nunca um palpite', () => {
    for (const bio of [null, '', '   ', '✨🔥✨', 'Loja', 'SP | RJ', 'https://example.com/com-uma-loja', '@conta_exemplo #paravoce #dicas #vendas', 'Designer Fotografia Studio', 'Personal trainer']) {
      expect(detectLanguage(bio).code, String(bio)).toBe('unknown');
    }
    expect(detectLanguage('')).toEqual({ code: 'unknown', confidence: 0 });
    // Palavras que português e espanhol dividem não decidem.
    expect(detectLanguage('todo de por para como').code).toBe('unknown');
  });

  it('pouca evidência é unknown, nunca o idioma errado: estrangeirismos, palavras de dois idiomas, nomes, idiomas fora da lista', () => {
    for (const bio of [
      'Ateliê de bebê e crochê', 'Português e inglês', 'Marketing & Branding | Rio', 'Founder & CEO | Business Coach | Brasil', 'Personal trainer | Online coaching', 'Best seller | Coach | Mentoring',
      'Pro athlete. Do good', 'Do no harm, pro choice', 'No pain no gain', 'Madre de dos', 'Fotógrafo de bodas', 'Trabajo por amor', 'Formation et création', 'João Simões Decoração',
      'Ik woon in Amsterdam en het is mooi', 'Mamma di due bimbi',
    ]) expect(detectLanguage(bio), bio).toMatchObject({ code: 'unknown' });
    for (const bio of ['Consultoria e coaching para mães que não têm tempo', 'Marketing e branding para sua empresa, do seu jeito']) expect(detectLanguage(bio).code, bio).toBe('pt');
  });
});

describe('filtros', () => {
  it('cada um diz sim e não para quem foi lido', () => {
    const cases: [PeopleFilters, Partial<PersonFacts>, Partial<PersonFacts>][] = [
      [{ keywords: ['loja', 'ateliê'] }, {}, { fullName: 'Outra', biography: 'Nada disso' }],
      [{ keywords: ['exemplo'] }, { biography: '' }, { fullName: null, biography: '' }],
      [{ excludeKeywords: ['agência'] }, {}, { biography: 'AGENCIA de anúncios' }],
      [{ followers: { min: 1_000, max: 1_000 } }, {}, { followers: 999 }],
      [{ followers: { max: 1_000 } }, {}, { followers: 1_001 }],
      [{ accountTypes: ['business', 'creator'] }, { accountType: 3 }, { accountType: 1 }],
      [{ categories: ['roupas'] }, {}, { category: '' }],
      [{ isPrivate: false }, {}, { isPrivate: true }],
      [{ isPrivate: true }, { isPrivate: true }, {}],
      [{ hasLink: true }, {}, { externalUrl: '' }],
      [{ hasLink: false }, { externalUrl: null }, {}],
      [{ languages: ['pt'] }, {}, { biography: 'Helping you grow your business' }],
    ];
    for (const [f, yes, no] of cases) {
      expect(verdict(facts(yes), f), JSON.stringify(f)).toBe('yes');
      expect(verdict(facts(no), f), JSON.stringify(f)).toBe('no');
    }
  });

  it('perfil não lido: unknown em todos, diferente de não combinar; o que a lista já trouxe decide', () => {
    for (const f of [{ keywords: ['loja'] }, { excludeKeywords: ['loja'] }, { followers: { min: 1 } }, { accountTypes: ['business'] }, { categories: ['loja'] }, { isPrivate: false }, { hasLink: true }, { hasLink: false }, { languages: ['pt'] }] as PeopleFilters[]) {
      expect(verdict(unread, f), JSON.stringify(f)).toBe('unknown');
    }
    expect(verdict({ ...unread, isPrivate: true }, { isPrivate: false })).toBe('no');
    expect(verdict({ ...unread, fullName: 'Loja Exemplo' }, { keywords: ['loja'] })).toBe('yes');
    expect(verdict({ ...unread, fullName: 'Loja Exemplo' }, { excludeKeywords: ['loja'] })).toBe('no');
    expect(verdict({ ...unread, fullName: 'Outra' }, { keywords: ['loja'] })).toBe('unknown');
    // Lida, mas com a bio curta demais para saber o idioma: também falta dado.
    expect(verdict(facts({ biography: 'SP' }), { languages: ['pt'] })).toBe('unknown');
  });

  it('combinados: um não decide, um desconhecido não vira sim; sem filtros todos passam', () => {
    expect(verdict(facts(), { keywords: ['loja'], followers: { min: 10 }, languages: ['pt'], accountTypes: ['business'], hasLink: true, isPrivate: false })).toBe('yes');
    expect(verdict({ ...unread, isPrivate: true }, { isPrivate: false, keywords: ['loja'] })).toBe('no');
    expect(verdict({ ...unread, isPrivate: false }, { isPrivate: false, keywords: ['loja'] })).toBe('unknown');
    expect(verdict(unread, {})).toBe('yes');
  });

  it('tipo de conta: account_type; sem ele, is_business só separa business do resto', () => {
    expect([1, 2, 3].map((accountType) => accountTypeOf({ accountType, isBusiness: null }))).toEqual(['personal', 'business', 'creator']);
    expect(accountTypeOf({ accountType: 9, isBusiness: true })).toBe('business');
    expect(accountTypeOf({ accountType: null, isBusiness: null })).toBeNull();
    const old = facts({ accountType: null, isBusiness: false });
    expect(verdict(old, { accountTypes: ['business'] })).toBe('no');
    expect(verdict(old, { accountTypes: ['creator'] })).toBe('unknown');
    expect(verdict(old, { accountTypes: ['creator', 'personal'] })).toBe('yes');
  });
});

describe('nota de aderência', () => {
  const profile: CustomerProfile = customerProfileSchema.parse({
    keywords: [{ terms: ['loja', 'ateliê'], points: 30 }, { terms: ['roupa*'], points: 10 }],
    avoid: [{ terms: ['agência'], points: 25 }],
    followers: { min: 500, max: 50_000, points: 20 }, accountTypes: { any: ['business'], points: 10 }, categories: { any: ['roupas'], points: 5 },
    languages: { any: ['pt'], points: 15 }, hasLink: { points: 5 }, public: { points: 5 },
  });
  const score = (p: PersonFacts) => scorePerson(p, detectLanguage(p.biography), profile);

  it('cada ponto diz de onde veio, a soma fecha, e avoid tira', () => {
    const s = score(facts());
    expect(s).toEqual({
      score: 100, max: 100, unknown: [],
      points: [
        { rule: 'keywords', points: 30, in: 'bio', term: 'loja' }, { rule: 'keywords', points: 10, in: 'bio', term: 'roupa*' }, { rule: 'followers', points: 20, value: 1_000 },
        { rule: 'accountTypes', points: 10, value: 'business' }, { rule: 'categories', points: 5, in: 'category', term: 'roupas' }, { rule: 'languages', points: 15, value: 'pt' },
        { rule: 'hasLink', points: 5 }, { rule: 'public', points: 5 },
      ],
    });
    const other = score(facts({ fullName: 'Agência Exemplo', followers: 10, isPrivate: true }));
    expect(other.points).toContainEqual({ rule: 'avoid', points: -25, in: 'name', term: 'agência' });
    expect(other.score).toBe(other.points.reduce((t, x) => t + x.points, 0));
    expect(other.score).toBe(50);
    expect(score(facts())).toEqual(s);
  });

  it('sem dado: a regra não soma nem tira e vai para unknown; a nota mínima só recusa quando nem assim alcança', () => {
    const s = score({ ...unread, isPrivate: false });
    expect(s.score).toBe(5);
    expect(s.unknown.map((x) => x.rule)).toEqual(['keywords', 'keywords', 'avoid', 'followers', 'accountTypes', 'categories', 'languages', 'hasLink']);
    expect(reaches(s, 50)).toBe('unknown');
    expect(reaches(s, 101)).toBe('no');
    expect(reaches(s, 5)).toBe('unknown');
    expect(reaches(s, -20)).toBe('yes');
    expect(reaches(score(facts()), 100)).toBe('yes');
    expect(reaches(score(facts()), 101)).toBe('no');
  });

  it('config: sem regra, regra sem pontos ou chave desconhecida é recusada', () => {
    for (const bad of [{}, { keywords: [] }, { keywords: [{ terms: ['loja'] }] }, { hasLink: { points: 0 } }, { religiao: { points: 1 } }, { followers: { min: 9, max: 1, points: 1 } }]) {
      expect(customerProfileSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });
});
