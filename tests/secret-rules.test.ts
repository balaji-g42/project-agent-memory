import { describe, it, expect, afterEach } from '@jest/globals';
import { builtInRuleCount, checkRule, findSecret, goRegex, parseRuleFile, setCustomRules } from '../src/secretRules.js';

const hit = (pattern: string, text: string) => text.search(goRegex(pattern)) >= 0;

afterEach(() => setCustomRules([]));

describe('goRegex', () => {
    it.each([
        ['(?i)abc', 'xABCx', true],
        ['a(?i)b', 'AB', false],
        ['a(?i)b', 'aB', true],
        ['(?i)a(?-i:b)c', 'AbC', true],
        ['(?i)a(?-i:b)c', 'ABC', false],
        ['(?:(?i)a)b', 'AB', false],
        ['(?i)[a-f0-9]{4}', 'BEEF', true],
        ['(?i)[^a]', 'A', false],
        ['[[:alnum:]_]+z', 'a_9z', true],
        ['(?P<key>k\\d{2,3})', 'k12', true],
        ['a.b', 'a\nb', false],
        ['(?s)a.b', 'a\nb', true],
        ['^b', 'a\nb', false],
        ['(?m)^b$', 'a\nb\nc', true],
        ['a\\x2db', 'a-b', true],
        ['a\\z', 'a\n', false],
        ['[]a]b', ']b', true]
    ])('%s on %j is %s', (pattern, text, expected) => {
        expect(hit(pattern, text)).toBe(expected);
    });

    it.each(['a(?=b)', '(?<!a)b', '(a)\\1', '\\pL', 'a)', '[a', '(?x)a'])('refuses %s', pattern => {
        expect(() => goRegex(pattern)).toThrow();
    });
});

describe('gitleaks rules', () => {
    it('loads every built-in rule and finds provider keys the built-in patterns miss', () => {
        expect(builtInRuleCount).toBe(217);
        expect(findSecret('the new one is glpat-' + 'x7Kq2Lm9Rt4Vb8Nc1Zp5')).toBe('gitlab-pat');
        expect(findSecret('the new one is shpat_' + '0f3a9c5e7b1d2468ace013579bdf8642')).toBe('shopify-access-token');
    });

    it.each(['Rotate the api key every 90 days', 'token = your_token_placeholder_123', 'commit eaf86cb fixed the login', ''])('leaves %j alone', text => {
        expect(findSecret(text)).toBeUndefined();
    });
});

describe('added rules', () => {
    it('apply with keywords, entropy and allowlists', () => {
        setCustomRules([checkRule({ id: 'acme', regex: '(acme_[a-z0-9]{8})', keywords: ['ACME_'], entropy: 2, allowlists: [{ stopwords: ['demo'] }] })]);
        expect(findSecret('use acme_k3j9x2q7 here')).toBe('acme');
        expect(findSecret('use acme_aaaaaaaa here')).toBeUndefined();
        expect(findSecret('use acme_demo1234 here')).toBeUndefined();
    });

    it.each([
        [{ id: 'a b', regex: 'x9x' }, 'rule name'],
        [{ id: 'a' }, 'no regex'],
        [{ id: 'a', regex: '(' }, "can't be used"],
        [{ id: 'a', regex: '[a-z]+' }, 'ordinary text'],
        [{ id: 'a', regex: '(a+)+\\x02' }, 'too slow'],
        [{ id: 'a', regex: 'x9x', path: 'x' }, 'file paths'],
        [{ id: 'a', regex: 'x9x', required: [{ id: 'b' }] }, 'other rules'],
        [{ id: 'a', regex: 'x9x', keywords: 'x' }, 'list of texts'],
        [{ id: 'a', regex: 'x9'.repeat(4000) }, 'too long']
    ])('refuses %j', (rule, reason) => {
        expect(() => checkRule(rule)).toThrow(reason);
    });

    it('reads gitleaks TOML and JSON files', () => {
        expect(parseRuleFile("title = 'x'\n[allowlist]\npaths = ['a']\n[[rules]]\nid = 'acme'\nregex = '''acme_\\d+'''\n")).toMatchObject({ rules: [{ id: 'acme', regex: 'acme_\\d+' }], ignoredAllowlist: true });
        expect(parseRuleFile('{"rules":[{"id":"acme","regex":"x9x"}]}').rules).toHaveLength(1);
        expect(() => parseRuleFile('nope')).toThrow('not valid');
        expect(() => parseRuleFile("title = 'x'")).toThrow('no [[rules]]');
    });
});
