const {test} = require('node:test');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');

test('receipt workers do not load the email HTML pipeline for version metadata', () => {
  for (const target of ['processReceipt', 'processAdminReceiptRetry']) {
    const script = `
      const result = require('./lib/bootstrap');
      const loaded = Object.keys(require.cache);
      const heavy = loaded.filter(file => /[\\\\/]node_modules[\\\\/](cheerio|sanitize-html)[\\\\/]/.test(file));
      const email = loaded.filter(file => /[\\\\/](email-content|email-intelligence)\\.js$/.test(file));
      console.log(JSON.stringify({exports: Object.keys(result), heavy, email}));
    `;
    const result = spawnSync(process.execPath, ['-e', script], {
      cwd: path.join(__dirname, '..'),
      env: {...process.env, FUNCTION_TARGET: target, GCLOUD_PROJECT: 'demo-receipt-startup'},
      encoding: 'utf8', timeout: 20000,
    });
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout.trim());
    assert.deepEqual(output.exports, [target]);
    assert.deepEqual(output.heavy, []);
    assert.deepEqual(output.email, []);
  }
});

test('email retry history and email extraction share the unchanged pipeline version', () => {
  const metadata = require('../lib/email-pipeline-version');
  const email = require('../lib/email-intelligence');
  assert.equal(metadata.EMAIL_EXTRACTION_PIPELINE_VERSION, 'email-extraction-v6');
  assert.equal(email.EMAIL_EXTRACTION_PIPELINE_VERSION, metadata.EMAIL_EXTRACTION_PIPELINE_VERSION);
});
