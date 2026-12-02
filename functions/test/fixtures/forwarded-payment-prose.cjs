// Synthetic transaction and account identifiers; no customer receipt content.
const statement = 'Your payment amount of $12.34 to Google was received on Nov 7, 2026.';
const context = 'Payments processed by Google Payment Corp., a licensed money transmitter in the NY State Dept. of Financial Services and the Commonwealth of Pennsylvania.';
const source = {
  subject: 'Fwd: Google payment received',
  sender: 'Example Customer <customer@example.com>',
  recipient: 'customer@inbound.example.com',
  html: `<div>---------- Forwarded message ---------<br>From: Google Payments &lt;payments-noreply@google.com&gt;<br>
    Date: Sun, Nov 8, 2026<br>Subject: Payment received<br>To: &lt;customer@example.com&gt;</div>
    <h1>Payment received</h1><p>${statement}</p><p>Payment for: Google Cloud</p>
    <p>Payment ID: CLOUD EXAMPLE</p><p>${context}</p>`,
  text: '',
};
const parsed = {total: 12.34, totalEvidence: statement, currency: 'USD', currencyEvidence: statement,
  currencyContext: context, merchant: 'Google Cloud', date: '2026-11-07', dateEvidence: statement,
  category: 'Utilities & Bills', transactionType: 'purchase', uncertainFields: []};
module.exports = {source, parsed, statement, context};
