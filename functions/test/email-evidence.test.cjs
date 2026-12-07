const {test} = require('node:test');
const assert = require('node:assert/strict');
const {emailExtractionText} = require('../lib/email-content');
const {validateEmailValues} = require('../lib/email-intelligence');
const {emailEvidenceBody, emailEvidenceContext, emailEvidenceDates, quotedEmailEvidence} = require('../lib/email-evidence');
const {cleanEmailMerchantName, matchEmailMerchant} = require('../lib/email-merchant');
const {source, parsed, statement} = require('./fixtures/forwarded-payment-prose.cjs');
const text = emailExtractionText(source.html, '');

test('AI-grounded prose finalizes without a merchant-specific amount/date pattern', () => {
  const result = validateEmailValues(parsed, text, source.sender);
  assert.deepEqual(result.reviewReasons, []);
  assert.equal(result.totalAmount.value, 12.34);
  assert.equal(result.currency.value, 'USD');
  assert.equal(result.date.value, '2026-11-07');
  assert.equal(result.supplierName.value, 'Google Cloud');
  assert.equal(result.category.id, 'utilities');
  assert.equal(result.date.rawText, statement);
  assert.match(result.currency.rawText, /licensed money transmitter/);
});

test('the same grounding accepts unseen wording, day-first named dates and other languages', () => {
  for (const [statement, currency, amount] of [
    ['We successfully collected US$28.70 from your card on 7 November 2026.', 'USD', 28.7],
    ['Votre règlement de 42,80 EUR a été encaissé le 7 novembre 2026.', 'EUR', 42.8],
    ['CA$19.95 settled successfully on November 7, 2026.', 'CAD', 19.95],
    ['Your €85 payment cleared on 2026-11-07.', 'EUR', 85],
    ['On November 7, 2026 we collected EUR 85.00.', 'EUR', 85],
    ['On November 7th, 2026 we collected EUR85.00.', 'EUR', 85],
    ['Se cobraron 85.00EUR el 7 de noviembre de 2026.', 'EUR', 85],
  ]) {
    const result = validateEmailValues({...parsed, total: amount, totalEvidence: statement,
      currency, currencyEvidence: statement, currencyContext: null, dateEvidence: statement,
      merchant: 'Unfamiliar Service'}, `Unfamiliar Service\n${statement}`, 'payments@example.com');
    assert.deepEqual(result.reviewReasons, [], statement);
    assert.equal(result.totalAmount.value, amount);
    assert.equal(result.currency.value, currency);
    assert.equal(result.date.value, '2026-11-07');
  }
});

test('unquoted, mismatched, partial-number and inappropriate amount evidence stays reviewable', () => {
  for (const [body, total, evidence] of [
    ['A payment of EUR 125.00 cleared.', 25, 'A payment of EUR 125.00 cleared.'],
    ['A payment of EUR 125.00 cleared.', 25, '25.00'],
    ['Payment ID: EXAMPLE1234', 1234, 'Payment ID: EXAMPLE1234'],
    ['Your payment of EUR 25.00 is pending.', 25, 'Your payment of EUR 25.00 is pending.'],
    ['Your payment of EUR 25.00 is pending.', 25, '25.00'],
    ['Subtotal EUR 25.00', 25, 'Subtotal EUR 25.00'],
    ['Your outstanding balance is EUR 25.00.', 25, 'Your outstanding balance is EUR 25.00.'],
    ['Your outstanding balance is EUR 25.00.', 25, '25.00'],
    ['We could not charge EUR 25.00.', 25, 'We charged EUR 25.00.'],
    [statement, 999, statement],
  ]) assert.equal(validateEmailValues({...parsed, total, totalEvidence: evidence}, body, '').totalAmount, undefined, body);
});

test('currency requires actual evidence and ambiguous dollars never default to USD', () => {
  for (const change of [
    {currencyEvidence: 'Invented USD'},
    {currencyEvidence: statement, currencyContext: null},
    {currencyEvidence: statement, currencyContext: 'United States'},
    {currencyEvidence: null},
    {currency: 'XYZ'},
  ]) assert.equal(validateEmailValues({...parsed, ...change}, text, source.sender).currency, undefined);
  const cad = statement.replace('$12.34', 'CA$12.34');
  assert.equal(validateEmailValues({...parsed, totalEvidence: cad, currencyEvidence: cad,
    currency: 'CAD', currencyContext: null, dateEvidence: cad}, cad, '').currency.value, 'CAD');
  const explicit = statement.replace('$12.34', '12.34 CAD');
  const result = validateEmailValues({...parsed, totalEvidence: explicit, currencyEvidence: explicit,
    currency: 'USD', dateEvidence: explicit}, explicit, '');
  assert.equal(result.currency.value, 'CAD');
  assert.equal(validateEmailValues({...parsed, totalEvidence: cad, currencyEvidence: cad,
    currency: 'USD', dateEvidence: cad}, cad + '\n' + parsed.currencyContext, '').currency, undefined);
});

test('currency grounded in the paid amount takes precedence over an unrelated currency elsewhere', () => {
  const statement = 'We collected 125.00 NOK on November 7, 2026.';
  const result = validateEmailValues({...parsed, total: 125, currency: 'NOK', totalEvidence: statement,
    currencyEvidence: '125.00 NOK', currencyContext: null, dateEvidence: statement},
    `Google Cloud\n${statement}\nComparison price for another region: USD 10.00.`, '');
  assert.deepEqual(result.reviewReasons, []);
  assert.equal(result.currency.value, 'NOK');
});

test('AI dates must match a single valid source date and cannot be inferred from delivery', () => {
  for (const [body, evidence, proposed] of [
    [text, 'Date: Sun, Nov 8, 2026', '2026-11-08'],
    [text, statement, '2026-11-08'],
    ['Payment received on 12026-11-07.', '2026-11-07', '2026-11-07'],
    ['Payment received on February 30, 2026.', 'Payment received on February 30, 2026.', '2026-03-02'],
    ['Payment received on 04/05/2026.', 'Payment received on 04/05/2026.', '2026-04-05'],
    ['Paid November 7, 2026 or November 8, 2026.', 'Paid November 7, 2026 or November 8, 2026.', '2026-11-07'],
    ['Payment scheduled for November 7, 2026.', 'Payment scheduled for November 7, 2026.', '2026-11-07'],
    ['Payment scheduled for November 7, 2026.', 'November 7, 2026', '2026-11-07'],
    ['Funds available on November 7, 2026.', 'Funds available on November 7, 2026.', '2026-11-07'],
  ]) assert.equal(validateEmailValues({...parsed, date: proposed, dateEvidence: evidence}, body, '').date, undefined, evidence);
  assert.deepEqual(emailEvidenceDates('7 November 2026'), ['2026-11-07']);
  assert.deepEqual(emailEvidenceDates('February 30, 2026'), []);
  assert.deepEqual(emailEvidenceDates('7 décembre 2026'), ['2026-12-07']);
  assert.deepEqual(emailEvidenceDates('7 noviembre 2026'), ['2026-11-07']);
});

test('transaction dates survive table labels and values on separate lines', () => {
  for (const dateRow of [
    'Transaction Date: |\nFriday, December 4, 2026 |',
    'Receipt date\n|\nDecember 4, 2026 |',
    'Invoice date: | December 4, 2026 |',
  ]) {
    const body = `Example Learning\n${dateRow}\nTotal | 5.00 | USD\nAppointment: December 18, 2026`;
    const result = validateEmailValues({merchant: 'Example Learning', total: 5, currency: 'USD',
      date: '2026-12-04', dateEvidence: 'Transaction Date: | Friday, December 4, 2026',
      transactionType: 'purchase'}, body, '');
    assert.deepEqual(result.reviewReasons, [], dateRow);
    assert.equal(result.date.value, '2026-12-04');
  }
});

test('split date rows retain ambiguity and conflict checks without consuming another field', () => {
  for (const row of [
    'Transaction Date: |\n04/05/2026 |',
    'Transaction Date: |\nFebruary 30, 2026 |',
    'Transaction Date: |\nReceipt date: December 5, 2026',
    'Transaction Date: |\nDecember 4, 2026 |\nReceipt date: |\nDecember 5, 2026 |',
  ]) {
    const result = validateEmailValues({merchant: 'Example Learning', date: '2026-12-04',
      dateEvidence: 'December 4, 2026'}, `Example Learning\n${row}\nTotal | 5.00 | USD`, '');
    assert.equal(result.date, undefined, row);
    assert.ok(result.reviewReasons.includes('Missing or ambiguous transaction date'), row);
  }
});

test('forwarder comments and nested delivery headers cannot ground AI proposals', () => {
  const forwarded = `I paid 999 USD on 2026-11-08.\n---------- Forwarded message ---------\nFrom: store@example.com\nDate: 2026-11-08\nSubject: Invoice date: 2026-11-08\nTo: customer@example.com\n\n${statement}`;
  const body = emailEvidenceBody(forwarded);
  assert.equal(body, statement);
  assert.equal(validateEmailValues({...parsed, total: 999, totalEvidence: 'I paid 999 USD on 2026-11-08.'}, forwarded, '').totalAmount, undefined);
  assert.equal(validateEmailValues({...parsed, date: '2026-11-08', dateEvidence: 'Invoice date: 2026-11-08'}, forwarded, '').date, undefined);
});

test('source conflicts and model uncertainty are never silently finalized', () => {
  const conflict = validateEmailValues(parsed, text + '\nTotal paid: 12.34 USD\nTotal paid: 99.00 USD', '');
  assert.equal(conflict.totalAmount, undefined);
  assert.ok(conflict.reviewReasons.includes('Conflicting labeled totals'));
  const dateConflict = validateEmailValues(parsed, text + '\nReceipt date: 2026-11-07\nReceipt date: 2026-11-08', '');
  assert.equal(dateConflict.date, undefined);
  assert.ok(dateConflict.reviewReasons.includes('Conflicting transaction dates'));
  const uncertain = validateEmailValues({...parsed, uncertainFields: ['currency', 'transaction', 'arbitrary text']}, text, source.sender);
  assert.deepEqual(uncertain.reviewReasons, ['AI could not determine currency unambiguously', 'AI could not determine transaction unambiguously']);
});

test('AI can identify an unfamiliar outgoing transfer and refunds keep their review requirement', () => {
  const result = validateEmailValues({...parsed, transactionType: 'money_transfer'}, text, source.sender);
  assert.equal(result.transactionType, 'money_transfer');
  assert.equal(result.category.id, 'money_transfers');
  const refund = validateEmailValues({...parsed, transactionType: 'refund'}, text + '\nTransfer fees: 0.00 USD', source.sender);
  assert.equal(refund.transactionType, 'refund');
  assert.ok(refund.reviewReasons.includes('Verify refund treatment before including it in spending'));
});

test('merchant matching preserves specific services, exact aliases and full business names', () => {
  const merchants = [{id: 'play', canonicalName: 'Google Play', aliases: ['Google Play']},
    {id: 'cloud', canonicalName: 'Google Cloud', aliases: ['Google Cloud Platform']},
    {id: 'cafe', canonicalName: 'Café & Co.', aliases: ['Cafe and Co']}];
  assert.equal(matchEmailMerchant('Google', merchants), undefined);
  assert.equal(matchEmailMerchant('Google Cloud', merchants).id, 'cloud');
  assert.equal(matchEmailMerchant('GOOGLE CLOUD PLATFORM', merchants).id, 'cloud');
  assert.equal(matchEmailMerchant('Café & Co', merchants).id, 'cafe');
  assert.equal(matchEmailMerchant('Google Cloud Hosting', merchants), undefined);
  assert.equal(cleanEmailMerchantName('The Long Named Computing Company'), 'The Long Named Computing Company');
  assert.equal(cleanEmailMerchantName('Life360'), 'Life360');
});

test('empty normalized evidence cannot match or loop and repeated evidence stays bounded', () => {
  assert.equal(quotedEmailEvidence('* | *', 'Unrelated receipt'), undefined);
  assert.equal(emailEvidenceContext('* | *', 'Unrelated receipt'), '');
  assert.equal(emailEvidenceContext('25.00', ('A paid amount of 25.00. '.repeat(5000))), 'a paid amount of 25.00. '.repeat(5000).trim());
});
