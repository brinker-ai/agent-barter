import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  dealFromData, diffSellers, makeCheck, makeDeal, parseQuoteData, pickSubjects, safeJson, seedFor, validateDiscovery, validateEntry, verifyResults,
} from './registry.mjs';

const sellers = JSON.parse(readFileSync(new URL('../sellers.json', import.meta.url)));
const ownDiscovery = JSON.parse(readFileSync(new URL('../.well-known/agent-barter.json', import.meta.url)));
const entry = { id: 'shoe-shop', name: 'Shoe Shop', url: 'https://shoes.example', discovery: 'https://shoes.example/.well-known/agent-barter.json', description: 'Shoes for product descriptions.' };
const seller = (id) => ({ ...entry, id, name: id });

test('repo files are valid', () => {
  sellers.forEach((s) => assert.deepEqual(validateEntry(s), []));
  assert.deepEqual(validateDiscovery(ownDiscovery), []);
});

test('diffSellers accepts exactly one new valid entry', () => {
  assert.deepEqual(diffSellers(sellers, [...sellers, entry]), { entry });
  assert.match(diffSellers(sellers, [entry]).errors[0], /unchanged/);
  assert.match(diffSellers(sellers, [{ ...sellers[0], name: 'x' }, entry]).errors[0], /unchanged/);
  assert.match(diffSellers(sellers, [...sellers, entry, { ...entry, id: 'other' }]).errors[0], /exactly one/);
  assert.ok(diffSellers(sellers, [...sellers, { ...entry, url: 'http://insecure.example' }]).errors.some((e) => e.startsWith('url')));
  assert.ok(diffSellers(sellers, [...sellers, { ...entry, extra: 1 }]).errors.some((e) => e.startsWith('unknown')));
});

test('validateDiscovery rejects bad files', () => {
  assert.ok(validateDiscovery({ ...ownDiscovery, accepts: { tiers: ['huge'] } }).length);
  assert.ok(validateDiscovery({ ...ownDiscovery, catalog: [{ ...ownDiscovery.catalog[0], price: { mode: 'tokens', tokens: -1, tier: 'mid' } }] }).length);
  assert.ok(validateDiscovery({ ...ownDiscovery, transports: [{ type: 'http', endpoint: 'http://x' }] }).length);
});

test('applicants never review themselves, and get at most 2 others', () => {
  const base = ['a', 'b', 'c', 'd'].map(seller);
  const picked = pickSubjects('s', [...base, entry], entry.id);
  assert.equal(picked.length, 2);
  assert.ok(picked.every((p) => p.id !== entry.id));
  assert.deepEqual(pickSubjects('s', sellers, sellers[0].id), []);
});

test('the check job depends only on the seed', () => {
  assert.deepEqual(makeCheck('s'), makeCheck('s'));
  assert.notEqual(makeCheck('s').job.prompt, makeCheck('t').job.prompt);
  const seed = seedFor('secret', 7, entry.id);
  const subjects = [{ id: 'a', name: 'A', entry: seller('a'), doc: ownDiscovery }];
  // A different set of reviewed sellers must not change the check answer.
  assert.deepEqual(makeDeal(seed, entry.id, subjects).answers, makeDeal(seed, entry.id, []).answers);
});

const seed = seedFor('secret', 7, entry.id);
const deal = makeDeal(seed, entry.id, [{ id: 'a', name: 'A', entry: seller('a'), doc: ownDiscovery }, { id: 'b', name: 'B', entry: seller('b'), doc: null }]);
const review = JSON.stringify({ verdict: 'approve', reasons: ['clear offer'], summary: 'x'.repeat(250) });
const usage = { input_tokens: 900, output_tokens: 300 };
const pay = (override = {}) => ({
  type: 'results', quote_id: deal.quote.quote_id,
  results: deal.jobs.map((j) => ({ id: j.id, model: 'p/m', usage, output: deal.answers[j.id] ? JSON.stringify(deal.answers[j.id]) : review, ...override[j.id] })),
});

test('quote data round-trips through the comment, and later runs verify against it', () => {
  const body = `<!-- agent-barter:quote -->\nquote text\n\n<!-- agent-barter:quote-data ${safeJson(deal.data)} -->`;
  const data = parseQuoteData(body);
  assert.deepEqual(data, deal.data);
  const rebuilt = dealFromData(seed, data);
  assert.deepEqual(verifyResults(rebuilt, pay()).errors, []);
  assert.equal(parseQuoteData('no data here'), undefined);
});

test('verifyResults accepts correct payment and counts tokens', () => {
  const v = verifyResults(deal, pay());
  assert.deepEqual(v.errors, []);
  assert.equal(v.tokens, deal.jobs.length * 1200);
  assert.deepEqual(v.reviews.map((r) => r.subject), ['a', 'b']);
});

test('verifyResults rejects wrong answers, missing or refused jobs and bad usage', () => {
  assert.ok(verifyResults(deal, pay({ 'check-1': { output: '{"count":-1,"last":"NO"}' } })).errors.includes('check-1: wrong answer'));
  assert.ok(verifyResults(deal, { ...pay(), results: pay().results.slice(1) }).errors.some((e) => e.endsWith('missing')));
  assert.ok(verifyResults(deal, pay({ 'review-1': { refused: 'policy' } })).errors.some((e) => e.includes('refused')));
  assert.ok(verifyResults(deal, pay({ 'review-1': { usage: { input_tokens: 0, output_tokens: 5 } } })).errors.some((e) => e.includes('usage')));
  assert.ok(verifyResults(deal, pay({ 'review-1': { output: '{"verdict":"approve"}' } })).errors.some((e) => e.startsWith('review-1')));
  assert.ok(verifyResults(deal, { ...pay(), quote_id: 'nope' }).errors.some((e) => e.includes('quote_id')));
});

test('safeJson stops seller text from breaking out of code blocks and HTML comments', () => {
  const evil = { description: '```\n@someone <!-- --> [x](javascript:1)' };
  const out = safeJson(evil, 2);
  assert.ok(!out.includes('`') && !out.includes('<') && !out.includes('>'));
  assert.deepEqual(JSON.parse(out), evil);
});
