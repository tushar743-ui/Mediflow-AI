import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { ChatGroq } from '@langchain/groq';
import { PrescriptionParser } from '../services/PrescriptionParser.js';

test('a printed prescription survives a vision outage through local English OCR', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pharmacy-ocr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'fixture.png');
  await sharp(Buffer.from('<svg width="1000" height="200"><rect width="100%" height="100%" fill="white"/><text x="50" y="120" font-family="sans-serif" font-size="50">Aspirin 81mg Quantity 5 tablets</text></svg>')).png().toFile(file);
  const parser = new PrescriptionParser();
  t.mock.method(parser, 'extractWithGroqVision', async () => null);
  t.mock.method(parser, 'extractWithGroq', async text => {
    assert.match(text, /Aspirin\s+81\s?mg/i);
    assert.match(text, /5 tablets/i);
    return { medicines: [{ name: 'Aspirin', dosage: '81mg', quantity: 5 }] };
  });
  const result = await parser.parsePrescription(file, 'image/png');
  assert.equal(result.success, true);
  assert.equal(result.medicines[0].quantity, 5);
  assert.deepEqual(await readdir(dir), ['fixture.png']);
});

test('vision preserves structured data and unsupported uploads cannot become prescriptions', async t => {
  const parser = new PrescriptionParser();
  const structured = { medicines: [{ name: 'Fixture', dosage: '20mg', quantity: 2 }], patientInfo: { patientName: 'Fixture' } };
  t.mock.method(parser, 'extractWithGroqVision', async () => structured);
  const result = await parser.parsePrescription('fixture.jpg', 'image/jpeg');
  assert.deepEqual(result.medicines, structured.medicines);
  assert.deepEqual(result.patientInfo, structured.patientInfo);
  assert.equal((await parser.parsePrescription('fixture.txt', 'text/plain')).success, false);
});

test('OCR text reaches the alternate model when the primary prescription model has exhausted its quota', async t => {
  const settings = { GROQ_API_KEY: 'qa', LLM_MODEL: 'primary-fixture', LLM_FALLBACK_MODEL: 'fallback-fixture' };
  for (const [key, value] of Object.entries(settings)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => { if (original === undefined) delete process.env[key]; else process.env[key] = original; });
  }
  const text = 'Ibuprofen 200 mg. Quantity: 2 tablets.';
  const medicine = { name: 'Ibuprofen', dosage: '200 mg', quantity: 2 };
  const calls = [];
  t.mock.method(ChatGroq.prototype, 'invoke', async function (messages, options) {
    calls.push(this.model);
    assert.equal(messages.at(-1).content, text);
    assert.deepEqual(options.response_format, { type: 'json_object' });
    if (this.model === settings.LLM_MODEL) throw Object.assign(new Error('Daily quota reached'), { status: 429 });
    return { content: JSON.stringify({ medicines: [medicine] }) };
  });
  const parser = new PrescriptionParser();
  t.mock.method(parser, 'extractWithGroqVision', async () => null);
  t.mock.method(parser, 'ocrImage', async () => text);
  const result = await parser.parsePrescription('fixture.png', 'image/png');
  assert.deepEqual(calls, [settings.LLM_MODEL, settings.LLM_FALLBACK_MODEL]);
  assert.equal(result.success, true);
  assert.deepEqual(result.medicines, [medicine]);
});

test('a HEVC-compressed phone image can be decoded and read by local OCR', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pharmacy-heic-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'photo.heic');
  await copyFile(new URL('./fixtures/synthetic-label.heic', import.meta.url), file);
  const parser = new PrescriptionParser();
  t.mock.method(parser, 'extractWithGroqVision', async () => null);
  t.mock.method(parser, 'extractWithGroq', async text => {
    assert.match(text, /Aspirin\s+81\s?mg/i);
    return { medicines: [{ name: 'Aspirin' }] };
  });
  const result = await parser.parsePrescription(file, 'image/heic');
  assert.equal(result.success, true);
  assert.deepEqual(await readdir(dir), ['photo.heic']);
});
