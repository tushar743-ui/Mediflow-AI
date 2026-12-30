import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import pg from 'pg';
import Stripe from 'stripe';
import { ChatGroq } from '@langchain/groq';

// Supply a disposable local PostgreSQL URL. Each run owns its own empty schema.
test('pharmacy workflows', { skip: !process.env.TEST_DATABASE_URL }, async (t) => {
  const url = new URL(process.env.TEST_DATABASE_URL);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const schema = 'qa_' + randomUUID().replaceAll('-', '');
  await db.query('CREATE SCHEMA ' + schema);
  await db.query('SET search_path TO ' + schema);
  url.searchParams.set('options', '-csearch_path=' + schema);
  let fulfillment = 0, notifications = 0, failNotification = true;
  const receiver = createServer(async (req, res) => {
    for await (const chunk of req) { /* consume the complete request body */ }
    if (req.url === '/fulfill') fulfillment++;
    if (req.url === '/notify') notifications++;
    res.writeHead(req.url === '/notify' && failNotification ? 503 : 202);
    res.end();
  });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  let server, pool;
  t.after(async () => {
    for (const listener of [server, receiver]) {
      if (listener?.listening) await new Promise(done => listener.close(done));
    }
    if (pool) await pool.end();
    await db.query('DROP SCHEMA ' + schema + ' CASCADE');
    await db.end();
  });
  const receiverUrl = 'http://127.0.0.1:' + receiver.address().port;
  Object.assign(process.env, {
    DATABASE_URL: url.href, STRIPE_SECRET_KEY: 'sk_test_fixture',
    STRIPE_WEBHOOK_SECRET: 'whsec_fixture', GROQ_API_KEY: 'fixture',
    LANGFUSE_SECRET_KEY: '', LANGFUSE_PUBLIC_KEY: '', ADMIN_SECRET: 'qa',
    FULFILLMENT_WEBHOOK_URL: receiverUrl + '/fulfill', NOTIFICATION_WEBHOOK_URL: receiverUrl + '/notify',
    AUTO_VERIFY_PRESCRIPTIONS: 'false', CRON_SECRET: 'qa-cron',
  });
  const intents = new Map();
  const payments = Stripe.resources.PaymentIntents.prototype;
  t.mock.method(payments, 'create', async (data) => {
    const intent = { ...data, id: 'pi_' + intents.size, client_secret: 'fixture', status: 'requires_payment_method' };
    intents.set(intent.id, intent);
    return intent;
  });
  t.mock.method(payments, 'retrieve', async id => intents.get(id));
  t.mock.method(payments, 'cancel', async id => { intents.get(id).status = 'canceled'; });
  let intent, dosage = { passed: true, severity: 'ok', reason: 'fixture' };
  t.mock.method(ChatGroq.prototype, 'invoke', async ([system]) => {
    const prompt = system.content;
    if (prompt.includes("Extract the user's intent")) return { content: JSON.stringify(intent) };
    if (prompt.includes('pharmaceutical safety expert')) return { content: JSON.stringify(dosage) };
    if (prompt.includes('refill reminder')) return { content: JSON.stringify({alert: true, urgency: 'low', message: 'Refill reminder'}) };
    if (prompt.includes('name matcher')) return { content: '{"matched_medicine":null,"confidence":0}' };
    return { content: 'Fixture chat reply' };
  });
  const { identity } = await import('../config/customer-auth.js');
  t.mock.method(identity, 'verifiedEmail', async token => token === 'qa' ? 'test@example.invalid' : 'other@example.invalid');
  const { default: app } = await import('../server.js');
  pool = (await import('../config/database.js')).default;
  server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  async function api(path, data, { method, status = 200, headers = {} } = {}) {
    const response = await fetch(base + path, {
      method: method || (data === undefined ? 'GET' : 'POST'),
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer qa', ...headers }, body: JSON.stringify(data),
    });
    const body = await response.text();
    assert.equal(response.status, status, path + ' ' + body.slice(0, 200));
    return JSON.parse(body);
  }
  const admin = { headers: { 'x-admin-password': 'qa' } };
  await t.test('existing order schema upgrades without changing existing rows', async () => {
    const migration = await readFile(new URL('../../database/migrations/001_order_payments.sql', import.meta.url), 'utf8');
    await db.query('CREATE TEMP TABLE orders (id integer)');
    await db.query('INSERT INTO orders VALUES (42)');
    await db.query(migration);
    await db.query(migration);
    assert.deepEqual((await db.query('SELECT * FROM orders')).rows, [
      { id: 42, payment_status: 'pending', stripe_payment_intent_id: null },
    ]);
    await db.query('DROP TABLE pg_temp.orders');
  });
  await db.query(await readFile(new URL('../../database/schema.sql', import.meta.url), 'utf8'));
  await db.query(await readFile(new URL('../../database/migrations/001_order_payments.sql', import.meta.url), 'utf8'));
  await t.test('server startup, scheduled prediction and notification test command', async () => {
    const backend = new URL('../', import.meta.url);
    const child = spawn(process.execPath, ['server.js'], {
      cwd: backend, env: { ...process.env, PORT: '0', PREDICTION_SCHEDULE: '* * * * * *', VERCEL: '' },
      windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise(resolve => child.once('exit', resolve));
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Scheduled prediction did not finish')), 15000);
        child.once('error', error => { clearTimeout(timer); reject(error); });
        child.once('exit', () => { clearTimeout(timer); reject(new Error('Server exited before first prediction')); });
        child.stdout.on('data', data => {
          if (data.toString().includes('Scheduled prediction completed')) {
            clearTimeout(timer);
            resolve();
          }
        });
      });
    } finally {
      child.kill();
      await exited;
    }
    const webhook = await promisify(execFile)(process.execPath, ['test-webhook.js'], {
      cwd: backend, windowsHide: true, env: { ...process.env, TEST_WEBHOOK_URL: receiverUrl + '/test' },
    });
    assert.match(webhook.stdout, /Status: 202/);
  });
  await db.query("INSERT INTO medicines (medicine_name,stock_quantity,unit_type,price,prescription_required) VALUES ('Sample A',18,'units',2,false),('Sample B',20,'units',3,true)");
  let consumerId, sessionId, orderId, payment;
  async function chat(kind, medicines = []) {
    intent = { intent: kind, medicines };
    return api('/api/conversation/message', { sessionId, consumerId, message: ['Fixture', kind, ...medicines.map(m => m.name)].join(' ') });
  }
  const med = (name, quantity) => ({name: 'Sample ' + name, quantity});
  await t.test('health, concurrent profile creation, catalog and session', async () => {
    assert.equal((await api('/')).status, 'active');
    assert.equal((await api('/api/health')).database, 'connected');
    assert.equal((await fetch(base + '/api/orders')).status, 401);
    const profile = {name: 'Test', email: 'test@example.invalid'};
    const profiles = await Promise.all([api('/api/consumers', profile), api('/api/consumers', profile)]);
    consumerId = profiles[0].id;
    assert.equal(consumerId, profiles[1].id);
    assert.equal((await api('/api/consumers')).length, 1);
    assert.equal((await api('/api/consumers/' + consumerId)).name, 'Test');
    assert.equal((await api('/api/medicines')).length, 2);
    assert.equal((await api('/api/medicines/1')).medicine_name, 'Sample A');
    await api('/api/medicines/999', undefined, {status:404});
    sessionId = (await api('/api/conversation/start', {consumerId})).sessionId;
    assert.ok(sessionId);
  });
  await t.test('chat intents, history, quantity selection and safety checks', async () => {
    assert.match((await chat('greeting')).message, /Hello/);
    for (const kind of ['question','complaint']) assert.equal((await chat(kind)).message,'Fixture chat reply');
    assert.equal((await chat('order')).orderCreated,false);
    assert.equal((await chat('order',[med('C',1)])).orderCreated,false);
    assert.equal((await chat('order',[med('B',2)])).orderCreated,false);
    assert.equal((await chat('order',[med('A',24)])).orderCreated,false);
    dosage = {};
    assert.equal((await chat('order',[med('A',1)])).orderCreated,false);
    dosage = {passed:true, severity:'ok', reason:'fixture'};
    await db.query('INSERT INTO prescriptions (consumer_id,medicine_id,verified) VALUES ($1,2,true)',[consumerId]);
    const mixed = await chat('order',[med('A',2),med('B',null)]);
    assert.deepEqual(mixed.pendingQuantitySelections.map(x=>[x.medicineId,x.suggested_default_quantity]).sort(), [[1,2],[2,1]]);
    const order = await chat('refill',[med('A',2),med('B',1)]);
    assert.equal(order.orderDetails.totalAmount,7);
    orderId = order.orderId;
    assert.equal((await api('/api/orders/' + orderId)).items.length,2);
    assert.equal((await fetch(base + '/api/orders/' + orderId, {headers:{Authorization:'Bearer other'}})).status,404);
    assert.match((await api('/api/conversation/message',{sessionId,message:'Show my recent orders'})).message,/pending payment/);
    assert.match((await api('/api/conversation/message',{sessionId,message:'Check my prescriptions'})).message,/Sample B/);
    assert.match((await api('/api/conversation/message',{sessionId,message:'What medicines do you have?'})).message,/Sample A/);
    const spoken = await api('/api/conversation/message', {sessionId, message:'Please show my recent orders and check my prescriptions.'});
    assert.match(spoken.message, /pending payment/);
    assert.match(spoken.message, /Sample B/);
    assert.equal((await api('/api/orders?status=pending_payment&consumerId='+consumerId)).length,1);
    assert.ok((await api('/api/conversation/'+sessionId+'/history')).history.length >= 18);
  });
  await t.test('prescription upload, safe matching and file validation', async () => {
    const { PrescriptionParser } = await import('../services/PrescriptionParser.js');
    const parse = t.mock.method(PrescriptionParser.prototype, 'parsePrescription', async () => ({
      success: true, patientInfo: {}, medicines: [
        {name:'Sample B'}, {name:'Sample'}, {name:'Sample C', dosage:'800mg'}
      ],
    }));
    await db.query("INSERT INTO medicines (medicine_name,unit_type,price) VALUES ('Sample C 200mg','units',2)");
    async function upload(fileName, mime) {
      const form = new FormData();
      form.set('prescription', new Blob(['synthetic'], {type:mime}), fileName);
      return fetch(base+'/api/prescription/upload',{method:'POST',headers:{Authorization:'Bearer qa'},body:form});
    }
    const response = await upload('sample.png','image/png');
    assert.equal(response.status,200);
    const data = await response.json();
    assert.equal(data.savedCount,1);
    assert.equal(data.savedPrescriptions[0].verified,false);
    assert.equal(data.unmatchedMedicines.length,2);
    assert.equal((await upload('fixture.txt','text/plain')).status,415);
    assert.equal((await fetch(base+'/api/voice/transcribe',{method:'POST',headers:{Authorization:'Bearer qa'}})).status,400);
    parse.mock.restore();
  });
  await t.test('checkout, webhook retry, simultaneous confirmation and late payment event', async () => {
    const checkout = () => api('/api/stripe/create-payment-intent',{orderId});
    const [a,b] = await Promise.all([checkout(),checkout()]);
    assert.equal(a.paymentIntentId,b.paymentIntentId);
    payment = intents.get(a.paymentIntentId);
    assert.equal(payment.amount,700);
    const confirm = (status=200) => api('/api/orders/'+orderId+'/confirm',{paymentIntentId:payment.id},{method:'PUT',status});
    await confirm(409);
    payment.status='succeeded'; payment.amount_received=payment.amount;
    async function webhook(type,status=200) {
      const event = {type,data:{object:payment}};
      const signature = Stripe.webhooks.generateTestHeaderString({payload:JSON.stringify(event),secret:process.env.STRIPE_WEBHOOK_SECRET});
      return api('/api/stripe/webhook',event,{status,headers:{'stripe-signature':signature}});
    }
    await webhook('payment_intent.succeeded',500);
    failNotification=false;
    await Promise.all([webhook('payment_intent.succeeded'),confirm()]);
    await webhook('payment_intent.payment_failed');
    assert.deepEqual([fulfillment,notifications],[1,2]);
    assert.equal((await api('/api/orders/'+orderId)).payment_status,'paid');
    const paidMessage = (await api('/api/conversation/'+sessionId+'/history')).history
      .find(row => row.metadata?.orderId === orderId);
    assert.equal(paidMessage.metadata.needsPayment, false);
    assert.equal(paidMessage.metadata.paymentStatus, 'paid');
    assert.doesNotMatch(paidMessage.content, /complete payment/i);
    assert.match(paidMessage.content, /Sample A/);
    await api('/api/orders/'+orderId+'/cancel',{}, {status:409});
  });
  await t.test('concurrent stock reservation, rollback and cancellation retry', async () => {
    const {ActionExecutionAgent} = await import('../agents/ActionExecutionAgent.js');
    const agent = new ActionExecutionAgent();
    const item = {medicineId:1, quantity:15, unitPrice:2};
    const reserve = (items) => agent.createOrder({consumerId,items,totalAmount:30},sessionId);
    await assert.rejects(reserve([item,item]),/stock/);
    const attempts=await Promise.allSettled([reserve([item]),reserve([item])]);
    assert.equal(attempts.filter(x=>x.status==='fulfilled').length,1);
    const id=attempts.find(x=>x.status==='fulfilled').value.order.id;
    const pi=await api('/api/stripe/create-payment-intent',{orderId:id});
    intents.get(pi.paymentIntentId).status='canceled';
    const replacement=await api('/api/stripe/create-payment-intent',{orderId:id});
    assert.notEqual(replacement.paymentIntentId,pi.paymentIntentId);
    await Promise.all([api('/api/orders/'+id+'/cancel',{}),api('/api/orders/'+id+'/cancel',{})]);
    assert.equal(intents.get(replacement.paymentIntentId).status,'canceled');
    assert.equal((await api('/api/medicines/1')).stock_quantity,16);
    assert.equal((await api('/api/orders')).length,2);
  });
  await t.test('explicit strength-sized quantity and message retry', async () => {
    const {rows:[medicine]} = await db.query("INSERT INTO medicines (medicine_name,stock_quantity,unit_type,price) VALUES ('Sample D 5mg',10,'units',2) RETURNING id");
    const payload = {sessionId,message:'Order 5 units',requestId:randomUUID(),selectedItems:[{medicineId:medicine.id,quantity:5}]};
    const reply = await api('/api/conversation/message',payload);
    assert.equal(reply.orderDetails.items[0].quantity,5);
    const history = async () => (await api('/api/conversation/'+sessionId+'/history')).history
      .filter(row => row.metadata?.orderCreated);
    const messages = await history();
    assert.equal(messages.find(row => row.metadata.orderId === orderId).metadata.needsPayment, false);
    assert.equal(messages.find(row => row.metadata.orderId === reply.orderId).metadata.needsPayment, true);
    assert.equal((await api('/api/conversation/message',payload)).orderId,reply.orderId);
    assert.equal((await api('/api/medicines/'+medicine.id)).stock_quantity,5);
    await api('/api/orders/'+reply.orderId+'/cancel',{});
    const cancelled = (await history()).find(row => row.metadata.orderId === reply.orderId);
    assert.equal(cancelled.metadata.orderStatus, 'cancelled');
    assert.equal(cancelled.metadata.needsPayment, false);
    assert.equal((await api('/api/conversation/message',payload)).needsPayment, false);
  });
  await t.test('predictions, proactive reminders, admin inventory and audit log', async () => {
    for(const days of [35,5]){
      const {rows:[o]}=await db.query("INSERT INTO orders (consumer_id,status,order_date) VALUES ($1,'fulfilled',current_date-$2::int) RETURNING id",[consumerId,days]);
      await db.query('INSERT INTO order_items(order_id,medicine_id,quantity) VALUES ($1,1,2)',[o.id]);
    }
    assert.equal((await api('/api/admin/run-predictions',{},admin)).predictionsCount,1);
    assert.equal((await api('/api/consumers/'+consumerId+'/alerts')).alerts.length,1);
    assert.equal((await api('/api/admin/run-predictions',{},admin)).predictionsCount,0);
    assert.ok((await chat('greeting')).proactiveAlert);
    assert.equal((await api('/api/consumers/'+consumerId+'/alerts')).alerts.length,0);
    assert.equal((await fetch(base+'/api/cron/refills')).status,401);
    assert.equal((await api('/api/cron/refills',undefined,{headers:{Authorization:'Bearer qa-cron'}})).predictionsCount,0);
    for(const path of ['inventory','alerts','agent-actions']){
      await api('/api/admin/'+path,undefined,{status:401});
      assert.ok((await api('/api/admin/'+path,undefined,admin)).length);
    }
  });
  await t.test('agent utilities, traces, filtered audit history and low-stock alert', async () => {
    const { AgentTracer, traceAgentExecution } = await import('../config/langfuse.js');
    const { getClient } = await import('../config/database.js');
    const { ActionExecutionAgent } = await import('../agents/ActionExecutionAgent.js');
    const { SafetyPolicyAgent } = await import('../agents/SafetyPolicyAgent.js');
    const client = await getClient();
    try { assert.equal((await client.query('SELECT 1')).rowCount,1); } finally { client.release(); }
    const tracer = new AgentTracer(sessionId,'qa');
    tracer.startTrace('test');
    tracer.addSpan('span',{}).end();
    tracer.addGeneration('output',{},'fixture').end();
    await tracer.end({});
    assert.equal(await traceAgentExecution(sessionId,'qa','check',async () => 3),3);
    await assert.rejects(traceAgentExecution(sessionId,'qa','failure',async () => {throw new Error('fixture');}),/fixture/);
    const agent = new ActionExecutionAgent();
    const updated = await agent.updateInventory(1,-1,sessionId);
    assert.equal(updated.stock_quantity,15);
    await agent.logAction(sessionId,'test_action',{}, {stock:15});
    const entries = await api('/api/admin/agent-actions?agentType=action_execution&sessionId='+sessionId,undefined,admin);
    assert.ok(entries.some(row=>row.action_type === 'test_action'));
    assert.ok((await api('/api/admin/orders', undefined,admin)).length);
    const safety = new SafetyPolicyAgent();
    assert.equal(safety.sanitizeQuantity('Product 20mg',20),1);
    assert.equal(safety.sanitizeQuantity('Product',61),1);
    const history = await safety.checkOrderHistory(consumerId,1,50,tracer);
    assert.equal(history.severity,'warning');
    const catalog = await api('/api/medicines');
    const partial = await api('/api/medicines/search?q=ample%20C');
    assert.deepEqual(partial,[catalog.find(row => row.medicine_name === 'Sample C 200mg').id]);
  });

  await t.test('ambiguous and misspelled order lines retain their quantities until explicitly selected', async () => {
    const added = await db.query(`INSERT INTO medicines (medicine_name,generic_name,stock_quantity,unit_type,price,prescription_required)
      VALUES ('Paracetamol 500mg','Acetaminophen',20,'tablets',2,false),
             ('Pacimol 650','Paracetamol 650mg',10,'tablets',3,false),
             ('Example product','Example',8,'tablets',1,false) RETURNING id`);
    const [first,,other] = added.rows;
    intent = { intent: 'order', medicines: [{name:'Example product',quantity:2}] };
    const corrected = await api('/api/conversation/message', {sessionId,message:'Order 2 exampel tablets'});
    assert.equal(corrected.next_action, 'choose_products');
    assert.equal(corrected.pendingQuantitySelections[0].medicineId, null);
    const initial = await chat('order',[{name:'Paracetamol',quantity:2},{name:'Cetacin',quantity:3}]);
    assert.equal(initial.next_action,'choose_products');
    assert.equal(initial.orderCreated,false);
    const [a,b] = initial.pendingQuantitySelections;
    assert.deepEqual([a.medicineId,b.medicineId],[null,null]);
    assert.equal(a.candidateIds.length,2);
    assert.equal(b.candidateIds.length,0);
    assert.deepEqual([a.suggested_default_quantity,b.suggested_default_quantity],[2,3]);
    const typo = await chat('order',[{name:'paratomol',quantity:2},{name:'Cetacin',quantity:3}]);
    assert.equal(typo.pendingQuantitySelections[0].candidateIds[0],first.id);
    assert.equal((await db.query('SELECT stock_quantity FROM medicines WHERE id=$1',[first.id])).rows[0].stock_quantity,20);
    const stock = await api('/api/conversation/message',{sessionId,message:'Is paratomol in stock?'});
    assert.match(stock.message,/Paracetamol 500mg - 20 tablets in stock/);
    const selection = { sessionId,message:'Confirmed inventory products',requestId:randomUUID(),
      selectedItems:[{medicineId:first.id,quantity:2},{medicineId:other.id,quantity:3}] };
    const placed = await api('/api/conversation/message',selection);
    assert.deepEqual(placed.orderDetails.items.map(row=>row.quantity),[2,3]);
    assert.equal((await api('/api/conversation/message',selection)).orderId,placed.orderId);
    const remaining = await db.query('SELECT stock_quantity FROM medicines WHERE id = ANY($1) ORDER BY id',[[first.id,other.id]]);
    assert.deepEqual(remaining.rows.map(row=>row.stock_quantity),[18,5]);
  });

});
