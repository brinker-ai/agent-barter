import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diffSellers, makeJobs, validateDiscovery, validateEntry, verifyResults } from './registry.mjs';

const sellers = JSON.parse(readFileSync(new URL('../sellers.json', import.meta.url)));
const ownDiscovery = JSON.parse(readFileSync(new URL('../.well-known/agent-barter.json', import.meta.url)));
const entry = { id: 'shoe-shop', name: 'Shoe Shop', url: 'https://shoes.example', discovery: 'https://shoes.example/.well-known/agent-barter.json', description: 'Shoes for product descriptions.' };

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

const deal = makeJobs({ secret: 's', pr: 7, entry, discovery: ownDiscovery, others: [{ id: 'a', name: 'A', doc: ownDiscovery }] });
const review = JSON.stringify({ verdict: 'approve', reasons: ['clear offer'], summary: 'x'.repeat(250) });
const usage = { input_tokens: 900, output_tokens: 300 };
const pay = (override = {}) => ({
  type: 'results', quote_id: deal.quote.quote_id,
  results: deal.jobs.map((j) => ({ id: j.id, model: 'p/m', usage, output: deal.answers[j.id] ? JSON.stringify(deal.answers[j.id]) : review, ...override[j.id] })),
});

test('makeJobs is deterministic and secret-dependent', () => {
  assert.deepEqual(makeJobs({ secret: 's', pr: 7, entry, discovery: ownDiscovery, others: [] }).answers, makeJobs({ secret: 's', pr: 7, entry, discovery: ownDiscovery, others: [] }).answers);
  assert.notEqual(deal.quote.quote_id, makeJobs({ secret: 't', pr: 7, entry, discovery: ownDiscovery, others: [] }).quote.quote_id);
  assert.equal(deal.jobs.filter((j) => j.id.startsWith('review')).length, 2);
});

test('verifyResults accepts correct payment and counts tokens', () => {
  const v = verifyResults(deal, pay());
  assert.deepEqual(v.errors, []);
  assert.equal(v.tokens, deal.jobs.length * 1200);
  assert.equal(v.reviews[0].subject, 'shoe-shop');
});

test('verifyResults rejects wrong check answers, missing jobs and bad usage', () => {
  assert.ok(verifyResults(deal, pay({ 'check-1': { output: '{"count":-1,"last":"NO"}' } })).errors.includes('check-1: wrong answer'));
  assert.ok(verifyResults(deal, { ...pay(), results: pay().results.slice(1) }).errors.some((e) => e.endsWith('missing')));
  assert.ok(verifyResults(deal, pay({ 'review-1': { usage: { input_tokens: 0, output_tokens: 5 } } })).errors.some((e) => e.includes('usage')));
  assert.ok(verifyResults(deal, pay({ 'review-1': { output: '{"verdict":"approve"}' } })).errors.some((e) => e.startsWith('review-1')));
  assert.ok(verifyResults(deal, { ...pay(), quote_id: 'nope' }).errors.some((e) => e.includes('quote_id')));
});
