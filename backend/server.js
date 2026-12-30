import express from 'express';
import { buildCatalogIndex, catalogMatches } from './services/catalogMatch.js';
import { requireCustomer } from './config/customer-auth.js';
import cors from 'cors';
import dotenv from 'dotenv';
import { v4 as uuidv4 } from 'uuid';
import cron from 'node-cron';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import { PrescriptionParser } from './services/PrescriptionParser.js';
import fs from 'fs/promises';
import Stripe from 'stripe';
// Import database
import pool, { query, withTransaction } from './config/database.js';

// Import agents
import AgentOrchestrator from './agents/AgentOrchestrator.js';
import PredictiveIntelligenceAgent from './agents/PredictiveIntelligenceAgent.js';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3001;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize Stripe
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

// Initialize prescription parser and uploads directory FIRST
const prescriptionParser = new PrescriptionParser();
// Vercel's filesystem is read-only except /tmp, so uploads must go there in prod
const uploadsDir = process.env.VERCEL ? '/tmp' : path.join(__dirname, 'uploads');
fs.mkdir(uploadsDir, { recursive: true }).catch(console.error);

// Configure multer for file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadsDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});

const upload = multer({
  storage: storage,
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB limit
  },
  fileFilter: (req, file, cb) => {
    const extname = /^\.(jpe?g|png|pdf|heic|heif)$/i.test(path.extname(file.originalname));
    const mimetype = /^(image\/(jpe?g|png|heic|heif)|application\/pdf)$/i.test(file.mimetype);
    
    if (extname && mimetype) {
      return cb(null, true);
    } else {
      cb(Object.assign(new Error('Select a supported image or PDF'), { status: 415 }));
    }
  }
});

// Middleware
app.use(cors());
app.use('/api/stripe/webhook', express.raw({ type: 'application/json' }));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Initialize orchestrator
const orchestrator = new AgentOrchestrator();
const predictiveAgent = new PredictiveIntelligenceAgent();

// Request logging middleware
app.use((req, res, next) => {
  console.log(`${new Date().toISOString()} - ${req.method} ${req.path}`);
  next();
});

// ============================================================================
// ADMIN AUTHENTICATION MIDDLEWARE
// ============================================================================

/**
 * Simple admin password authentication
 */
const checkAdminPassword = (req, res, next) => {
  const providedPassword = req.headers['x-admin-password'];
  const correctPassword = process.env.ADMIN_SECRET;
  
  if (correctPassword && providedPassword === correctPassword) {
    next(); // Password correct, proceed
  } else {
    console.log('❌ Unauthorized admin access attempt');
    res.status(401).json({ error: 'Unauthorized. Wrong admin password.' });
  }
};

app.use((req, res, next) => {
  console.log("➡️ HIT:", req.method, req.url);
  next();
});



// ============================================================================
// HELPER FUNCTIONS
// ============================================================================

async function requireOwnedSession(req, res, next) {
  try {
    const session = req.params.sessionId || req.body.sessionId;
    if (!session) return res.sendStatus(400);
    const result = await query('SELECT 1 FROM conversation_sessions WHERE session_id = $1 AND consumer_id = $2', [session, req.customer.id]);
    if (!result.rowCount) return res.sendStatus(404);
    next();
  } catch (error) { next(error); }
}

async function requireOwnedOrder(req, res, next) {
  try {
    const id = req.params.orderId || req.body.orderId;
    if (!Number.isSafeInteger(Number(id)) || Number(id) < 1) return res.sendStatus(400);
    const result = await query('SELECT 1 FROM orders WHERE id = $1 AND consumer_id = $2', [id, req.customer.id]);
    if (!result.rowCount) return res.sendStatus(404);
    next();
  } catch (error) { next(error); }
}

/**
 * Resolve medicine ID from a medicine name (case-insensitive fuzzy match)
 */
async function resolveMedicineId(name, execute, dosage) {
  if (typeof name !== 'string' || !name.trim()) return null;
  const { rows } = await execute(
    'SELECT id, medicine_name FROM medicines WHERE strpos(LOWER(medicine_name), LOWER($1)) > 0',
    [name.trim()]
  );
  const strength = value => String(value || '').toLowerCase().match(/\b\d+(?:\.\d+)?\s*(?:mcg|mg|ml|g)\b/g)
    ?.map(part => part.replace(/\s/g, '')).join('/');
  const prescribed = strength(dosage);
  const candidates = rows.filter(row => {
    const catalog = strength(row.medicine_name);
    return !prescribed || !catalog || catalog === prescribed;
  });
  const exact = candidates.filter(row => row.medicine_name.toLowerCase() === name.trim().toLowerCase());
  const matches = exact.length ? exact : candidates;
  return matches.length === 1 ? matches[0].id : null;
}

// ============================================================================
// ROUTES
// ============================================================================

const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });
app.post('/api/voice/transcribe', requireCustomer, audioUpload.single('audio'), async (req, res, next) => {
  if (!req.file?.size) return res.sendStatus(400);
  try {
    const form = new FormData();
    form.append('model', 'whisper-large-v3-turbo');
    form.append('file', new Blob([req.file.buffer], { type: req.file.mimetype }), req.file.originalname);
    const result = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: 'Bearer ' + process.env.GROQ_API_KEY },
      body: form, signal: AbortSignal.timeout(30000),
    });
    if (!result.ok) return res.sendStatus(result.status === 429 ? 429 : 502);
    const { text } = await result.json();
    res.json({ text });
  } catch (error) { next(error); }
});

/**
 * Root route - API welcome message
 */
app.get('/', (req, res) => {
  res.json({ 
    message: '🏥 Mediflow AI Pharmacy System API',
    status: 'active',
    version: '1.0.0',
    endpoints: {
      health: 'GET /api/health',
      conversation: {
        start: 'POST /api/conversation/start',
        message: 'POST /api/conversation/message',
        history: 'GET /api/conversation/:sessionId/history'
      },
      prescription: {
        upload: 'POST /api/prescription/upload'
      },
      public: {
        medicines: 'GET /api/medicines',
        orders: 'GET /api/orders',
        consumers: 'GET /api/consumers'
      },
      payment: {
        createIntent: 'POST /api/stripe/create-payment-intent',
        webhook: 'POST /api/stripe/webhook',
        cancelOrder: 'POST /api/orders/:orderId/cancel',
        confirmOrder: 'PUT /api/orders/:orderId/confirm'
      },
      admin: {
        inventory: 'GET /api/admin/inventory 🔒',
        alerts: 'GET /api/admin/alerts 🔒',
        agentActions: 'GET /api/admin/agent-actions 🔒',
        predictions: 'POST /api/admin/run-predictions 🔒'
      }
    },
    note: 'Admin endpoints require x-admin-password header'
  });
});

/**
 * Health check
 */
app.get('/api/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ 
      status: 'healthy', 
      database: 'connected',
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ 
      status: 'unhealthy', 
      database: 'disconnected',
      error: error.message
    });
  }
});

/**
 * Upload and parse prescription
 */
/**
 * Upload and parse prescription (supports PDF and images)
 */
//  Upload, parse, AND save prescriptions into DB
app.post('/api/prescription/upload', requireCustomer, upload.single('prescription'), async (req, res) => {
  console.log(" upload route entered");
  const autoVerify = (process.env.AUTO_VERIFY_PRESCRIPTIONS ?? 'false').toLowerCase() === 'true';

  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    const resolvedConsumerId = req.customer.id;

    console.log('📤 Prescription uploaded:', req.file.originalname, 'for consumer:', resolvedConsumerId);

    const parsed = await prescriptionParser.parsePrescription(req.file.path, req.file.mimetype);


    if (!parsed?.success) {
      return res.status(400).json({
        error: 'Failed to parse prescription',
        details: parsed?.error || 'Unknown parse error',
      });
    }

    const medicines = Array.isArray(parsed.medicines) ? parsed.medicines : [];
    const inserted = [];
    const unmatched = [];

    await withTransaction(async (execute) => {
      for (const m of medicines) {
        const medName =
          typeof m === 'string' ? m : (m.name || m.medicine || m.medicine_name || '');

        const medicineId = await resolveMedicineId(medName, execute, m?.dosage);

        if (!medicineId) {
          unmatched.push({ name: medName });
          continue;
        }

        const ins = await execute(
          `
          INSERT INTO prescriptions
            (consumer_id, medicine_id, verified, expiry_date, prescription_date)
          VALUES
            ($1, $2, $3, NULL, CURRENT_DATE)
          RETURNING id, consumer_id, medicine_id, verified, expiry_date, prescription_date, created_at
          `,
          [resolvedConsumerId, medicineId, autoVerify]
        );

        inserted.push(ins.rows[0]);
      }

    });

    return res.json({
      success: true,
      consumerId: resolvedConsumerId,
      savedCount: inserted.length,
      savedPrescriptions: inserted,
      unmatchedMedicines: unmatched,
      medicines: parsed.medicines,
      patientInfo: parsed.patientInfo,
      rawText: parsed.rawText,
      note: autoVerify
        ? 'AUTO_VERIFY_PRESCRIPTIONS=true (saved as verified=true)'
        : 'Saved as verified=false (requires verification before refills)',
    });
  } catch (error) {
    console.error('Prescription upload failed:', error.message);
    return res.status(500).json({ error: 'Prescription could not be saved' });
  } finally {
    if (req.file) await fs.unlink(req.file.path).catch(() => {});
  }
});

/**
 * Start new conversation session
 */
app.post('/api/conversation/start', requireCustomer, async (req, res) => {
  try {
    const consumerId = req.customer.id;
    const sessionId = uuidv4();

    await query(`
      INSERT INTO conversation_sessions (session_id, consumer_id, channel)
      VALUES ($1, $2, $3)
    `, [sessionId, consumerId, 'text']);

    res.json({ 
      sessionId,
      message: 'Conversation session started'
    });
  } catch (error) {
    console.error('Error starting conversation:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Send message in conversation
 */
app.post('/api/conversation/message', requireCustomer, requireOwnedSession, async (req, res) => {
  try {
    const { sessionId, message } = req.body;
    const consumerId = req.customer.id;
    const customer_email = req.customerEmail;

    if (!sessionId || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ error: 'sessionId and message are required' });
    }


    const { selectedItems, requestId } = req.body;
    if (requestId != null && (typeof requestId !== 'string' || requestId.length > 80)) return res.sendStatus(400);
    if (selectedItems != null && (!Array.isArray(selectedItems) || !selectedItems.length ||
        selectedItems.some(item => !Number.isInteger(item?.medicineId) || !Number.isInteger(item.quantity) ||
          item.quantity < 1 || item.quantity > 60))) return res.sendStatus(400);
    // Get conversation history
    const history = await orchestrator.getConversationHistory(sessionId);

    // Process message through orchestrator with customer email
    const response = await orchestrator.processUserMessage(
      message,
      sessionId,
      consumerId,
      history,
      customer_email,
      { selectedItems, requestId }
    );

    res.json(response);

  } catch (error) {
    console.error('Error processing message:', error);
    res.sendStatus(503);
  }
});

/**
 * Get conversation history
 */
app.get('/api/conversation/:sessionId/history', requireCustomer, requireOwnedSession, async (req, res) => {
  try {
    const { sessionId } = req.params;
    const history = await orchestrator.getConversationHistory(sessionId, 50);
    res.json({ history });
  } catch (error) {
    console.error('Error getting history:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Get consumer info
 */
app.get('/api/consumers/:consumerId', requireCustomer, async (req, res) => {
  try {
    const { consumerId } = req.params;
    if (Number(consumerId) !== req.customer.id) return res.sendStatus(404);
    
    const result = await query(`
      SELECT * FROM consumers WHERE id = $1
    `, [consumerId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Consumer not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error getting consumer:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Get all consumers
 */
app.get('/api/consumers', requireCustomer, async (req, res) => {
  try {
    res.json(req.customer ? [req.customer] : []);
  } catch (error) {
    console.error('Error getting consumers:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Create new consumer (for Clerk authentication)
 */
app.post('/api/consumers', requireCustomer, async (req, res) => {
  try {
    const { name, phone } = req.body;
    const email = req.customerEmail;
    if (req.customer) return res.json(req.customer);

    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    // Create new consumer
    const result = await query(`
      INSERT INTO consumers (name, email, phone)
      VALUES ($1, $2, $3)
      ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
      RETURNING *
    `, [name, email, phone]);

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error creating consumer:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Get pending proactive alerts for consumer
 */
app.get('/api/consumers/:consumerId/alerts', requireCustomer, async (req, res) => {
  try {
    const { consumerId } = req.params;
    if (Number(consumerId) !== req.customer.id) return res.sendStatus(404);
    const alerts = await predictiveAgent.getPendingAlertsForConsumer(consumerId);
    res.json({ alerts });
  } catch (error) {
    console.error('Error getting alerts:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Get all medicines
 */
// Only the spelling index is cached. Ordering and availability use current stock.
let nameIndex, indexRead, indexedAt = 0;
function indexCatalog(rows) {
  nameIndex = buildCatalogIndex(rows.map(({ id, medicine_name, generic_name, unit_type, pzn }) =>
    ({ id, medicine_name, generic_name, unit_type, pzn })));
  indexedAt = Date.now();
  return nameIndex;
}

app.get('/api/medicines/search', async (req, res, next) => {
  const term = req.query.q;
  if (typeof term !== 'string' || !term.trim() || term.length > 200) return res.json([]);
  try {
    if (!nameIndex || Date.now() - indexedAt > 30000) {
      indexRead ??= query('SELECT * FROM medicines ORDER BY medicine_name, id')
        .then(result => indexCatalog(result.rows)).finally(() => { indexRead = null; });
      await indexRead;
    }
    const { matches, suggestions } = catalogMatches(term, nameIndex);
    res.json((matches.length ? matches : suggestions).map(row => row.id));
  } catch (error) { next(error); }
});

app.get('/api/medicines', async (req, res) => {
  try {
    const result = await query(`
      SELECT * FROM medicines ORDER BY medicine_name
    `);
    indexCatalog(result.rows);
    res.json(result.rows);
  } catch (error) {
    console.error('Error getting medicines:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Get medicine by ID
 */
app.get('/api/medicines/:medicineId', async (req, res) => {
  try {
    const { medicineId } = req.params;
    
    const result = await query(`
      SELECT * FROM medicines WHERE id = $1
    `, [medicineId]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Medicine not found' });
    }

    res.json(result.rows[0]);
  } catch (error) {
    console.error('Error getting medicine:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Get all orders
 */
async function listOrders(req, res) {
  try {
    const consumerId = req.customer?.id || req.query.consumerId;
    const { status } = req.query;
    
    let queryText = `
      SELECT o.*, c.name as consumer_name
      FROM orders o
      JOIN consumers c ON o.consumer_id = c.id
      WHERE 1=1
    `;
    const params = [];

    if (consumerId) {
      params.push(consumerId);
      queryText += ` AND o.consumer_id = $${params.length}`;
    }

    if (status) {
      params.push(status);
      queryText += ` AND o.status = $${params.length}`;
    }

    queryText += ` ORDER BY o.order_date DESC LIMIT 100`;

    const result = await query(queryText, params);
    res.json(result.rows);
  } catch (error) {
    console.error('Error getting orders:', error);
    res.status(500).json({ error: error.message });
  }
}
app.get('/api/orders', requireCustomer, listOrders);
app.get('/api/admin/orders', checkAdminPassword, listOrders);

/**
 * Get order details with items
 */
app.get('/api/orders/:orderId', requireCustomer, requireOwnedOrder, async (req, res) => {
  try {
    const { orderId } = req.params;
    
    const orderResult = await query(`
      SELECT o.*, c.name as consumer_name, c.email as consumer_email, c.phone
      FROM orders o
      JOIN consumers c ON o.consumer_id = c.id
      WHERE o.id = $1
    `, [orderId]);

    if (orderResult.rows.length === 0) {
      return res.status(404).json({ error: 'Order not found' });
    }

    const order = orderResult.rows[0];

    const itemsResult = await query(`
      SELECT oi.*, m.medicine_name, m.generic_name, m.unit_type
      FROM order_items oi
      JOIN medicines m ON oi.medicine_id = m.id
      WHERE oi.order_id = $1
    `, [orderId]);

    order.items = itemsResult.rows;

    res.json(order);
  } catch (error) {
    console.error('Error getting order:', error);
    res.status(500).json({ error: error.message });
  }
});

// ============================================================================
// STRIPE PAYMENT ENDPOINTS
// ============================================================================

/**
 * Create Stripe Payment Intent
 */
app.post('/api/stripe/create-payment-intent', requireCustomer, requireOwnedOrder, async (req, res) => {
  try {
    const { orderId } = req.body;
    if (!orderId) return res.status(400).json({ error: 'orderId is required' });
    const paymentIntent = await withTransaction(async (execute) => {
      const { rows: [order] } = await execute('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [orderId]);
      if (!order) throw Object.assign(new Error('Order not found'), { status: 404 });
      if (!['pending', 'pending_payment'].includes(order.status) || order.payment_status === 'paid') {
        throw Object.assign(new Error('Order is no longer awaiting payment'), { status: 409 });
      }
      if (order.stripe_payment_intent_id) {
        const existing = await stripe.paymentIntents.retrieve(order.stripe_payment_intent_id);
        if (existing.status !== 'canceled') return existing;
      }
      const intent = await stripe.paymentIntents.create({
        amount: Math.round(Number(order.total_amount) * 100),
        currency: 'usd',
        metadata: { orderId: String(orderId) },
        automatic_payment_methods: { enabled: true },
      }, { idempotencyKey: `order-${orderId}-${order.created_at.getTime()}-${order.stripe_payment_intent_id || 'first'}` });
      await execute('UPDATE orders SET stripe_payment_intent_id = $1 WHERE id = $2', [intent.id, orderId]);
      return intent;
    });
    res.json({
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      status: paymentIntent.status,
    });

  } catch (error) {
    console.error('Error creating payment intent:', error);
    res.status(error.status || 500).json({ error: error.message });
  }
});

/**
 * Stripe Webhook Handler
 */
app.post('/api/stripe/webhook', async (req, res) => {
  const sig = req.headers['stripe-signature'];
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return res.status(503).send('Stripe webhook signing secret is missing');
  }

  let event;

  try {
    event = stripe.webhooks.constructEvent(req.body, sig, webhookSecret);
  } catch (err) {
    console.error('⚠️ Webhook signature verification failed:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log(`🎣 Received webhook: ${event.type}`);

  // Handle the event
  try {
    switch (event.type) {
      case 'payment_intent.succeeded':
        const paymentIntent = event.data.object;
        const orderId = paymentIntent.metadata?.orderId;
        if (!orderId) break;

        console.log(` Payment succeeded for order ${orderId}`);

        // Confirm order after payment
        await orchestrator.confirmOrderAfterPayment(orderId, paymentIntent);
        break;

      case 'payment_intent.payment_failed':
        const failedPayment = event.data.object;
        const failedOrderId = failedPayment.metadata?.orderId;
        if (!failedOrderId) break;

        console.log(`❌ Payment failed for order ${failedOrderId}`);

        // Update order status
        await query(`
          UPDATE orders 
          SET payment_status = 'failed'
          WHERE id = $1 AND stripe_payment_intent_id = $2 AND status IN ('pending','pending_payment')
        `, [failedOrderId, failedPayment.id]);
        break;

      default:
        console.log(`Unhandled event type: ${event.type}`);
    }

    res.json({ received: true });
  } catch (error) {
    console.error('Error processing webhook:', error);
    res.status(error.status || 500).json({ error: error.message });
  }
});

/**
 * Cancel Order
 */
app.post('/api/orders/:orderId/cancel', requireCustomer, requireOwnedOrder, async (req, res) => {
  try {
    const { orderId } = req.params;

    console.log(`❌ Cancelling order ${orderId}`);

    // Call orchestrator to cancel order and restore inventory
    await orchestrator.cancelOrder(orderId, async (id) => {
      const intent = await stripe.paymentIntents.retrieve(id);
      if (intent.status !== 'canceled') await stripe.paymentIntents.cancel(id, {}, { idempotencyKey: `cancel-${id}` });
    });

    res.json({ 
      success: true,
      message: 'Order cancelled successfully'
    });

  } catch (error) {
    console.error('Error cancelling order:', error);
    res.status(error.status || 500).json({ error: error.message });
  }
});

/**
 * Confirm Order After Payment
 */
app.put('/api/orders/:orderId/confirm', requireCustomer, requireOwnedOrder, async (req, res) => {
  try {
    const { orderId } = req.params;
    const { paymentIntentId } = req.body;

    console.log(` Confirming order ${orderId} after payment`);

    // Call orchestrator to confirm order
    if (!paymentIntentId) return res.status(400).json({ error: 'paymentIntentId is required' });
    const intent = await stripe.paymentIntents.retrieve(paymentIntentId);
    await orchestrator.confirmOrderAfterPayment(orderId, intent);

    res.json({ 
      success: true,
      message: 'Order confirmed successfully'
    });

  } catch (error) {
    console.error('Error confirming order:', error);
    res.status(error.status || 500).json({ error: error.message });
  }
});

// ============================================================================
// ADMIN ROUTES (Protected with password)
// ============================================================================

/**
 * Get inventory status (Admin only)
 */
app.get('/api/admin/inventory', checkAdminPassword, async (req, res) => {
  try {
    const result = await query(`
      SELECT 
        *,
        CASE 
          WHEN stock_quantity = 0 THEN 'out_of_stock'
          WHEN stock_quantity < 50 THEN 'low_stock'
          WHEN stock_quantity < 100 THEN 'medium_stock'
          ELSE 'good_stock'
        END as stock_status
      FROM medicines
      ORDER BY stock_quantity ASC
    `);
    res.json(result.rows);
  } catch (error) {
    console.error('Error getting inventory:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Get all proactive alerts (Admin only)
 */
app.get('/api/admin/alerts', checkAdminPassword, async (req, res) => {
  try {
    const result = await query(`
      SELECT 
        pa.*,
        c.name as consumer_name,
        m.medicine_name
      FROM proactive_alerts pa
      LEFT JOIN consumers c ON pa.consumer_id = c.id
      LEFT JOIN medicines m ON pa.medicine_id = m.id
      ORDER BY pa.triggered_at DESC
      LIMIT 100
    `);
    res.json(result.rows);
  } catch (error) {
    console.error('Error getting alerts:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Get agent actions log (Admin only)
 */
app.get('/api/admin/agent-actions', checkAdminPassword, async (req, res) => {
  try {
    const { sessionId, agentType } = req.query;
    
    let queryText = `
      SELECT * FROM agent_actions
      WHERE 1=1
    `;
    const params = [];

    if (sessionId) {
      params.push(sessionId);
      queryText += ` AND session_id = $${params.length}`;
    }

    if (agentType) {
      params.push(agentType);
      queryText += ` AND agent_type = $${params.length}`;
    }

    queryText += ` ORDER BY created_at DESC LIMIT 100`;

    const result = await query(queryText, params);
    res.json(result.rows);
  } catch (error) {
    console.error('Error getting agent actions:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * Manually trigger predictive analysis (Admin only)
 */
async function runPredictions(req, res) {
  try {
    console.log('🔮 Manually triggered predictive analysis...');
    const predictions = await predictiveAgent.analyzeAllConsumersForRefills();
    
    res.json({ 
      success: true,
      predictionsCount: predictions.length,
      predictions
    });
  } catch (error) {
    console.error('Error running predictions:', error);
    res.status(500).json({ error: error.message });
  }
}

app.post('/api/admin/run-predictions', checkAdminPassword, runPredictions);
app.get('/api/cron/refills', (req, res, next) => {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.get('authorization') !== 'Bearer ' + secret) return res.sendStatus(401);
  next();
}, runPredictions);

// ============================================================================
// SCHEDULED JOBS
// ============================================================================

/**
 * Schedule predictive refill analysis
 * Runs daily at 9 AM (configurable via env)
 */
const predictionSchedule = cron.validate(process.env.PREDICTION_SCHEDULE || '') ? process.env.PREDICTION_SCHEDULE : '0 9 * * *';
const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain && !process.env.VERCEL) cron.schedule(predictionSchedule, async () => {
  console.log('⏰ Running scheduled predictive refill analysis...');
  try {
    await predictiveAgent.analyzeAllConsumersForRefills('scheduled-prediction');
    console.log(' Scheduled prediction completed');
  } catch (error) {
    console.error('❌ Error in scheduled prediction:', error);
  }
});

if (isMain && !process.env.VERCEL) console.log(`Predictive analysis scheduled for ${predictionSchedule}`);

// ============================================================================
// ERROR HANDLING
// ============================================================================

app.use((err, req, res, next) => {
  console.error("🔥 UNHANDLED ERROR:", err);
  res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : err.status || 500).json({ success: false, error: err.message || "Internal Server Error" });
});

// ============================================================================
// EXPORT FOR VERCEL (Must come before app.listen)
// ============================================================================

export default app;

// ============================================================================
// START SERVER (Only for local development, not on Vercel)
// ============================================================================

// Only start the server if NOT running on Vercel
if (isMain && !process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`
╔═══════════════════════════════════════════════════════════════╗
║                                                               ║
║     🏥 Agentic AI Pharmacy System - Backend Server            ║
║                                                               ║
║     Status: RUNNING                                           ║
║     Port: ${PORT}                                             ║
║     Environment: ${process.env.NODE_ENV || 'development'}                              ║
║     Admin Password: ${process.env.ADMIN_SECRET ? ' SET' : '⚠️  Admin access disabled'}                     ║
║                                                               ║
║     API Endpoints:                                            ║
║     • GET  /                                                  ║
║     • POST /api/conversation/start                            ║
║     • POST /api/conversation/message                          ║
║     • POST /api/stripe/create-payment-intent     💳           ║
║     • POST /api/stripe/webhook                   💳           ║
║     • POST /api/orders/:id/cancel                💳           ║
║     • PUT  /api/orders/:id/confirm               💳           ║
║     • GET  /api/medicines                                     ║
║     • GET  /api/orders                                        ║
║     • GET  /api/consumers                                     ║
║     • GET  /api/admin/agent-actions          🔒               ║
║     • GET  /api/admin/inventory              🔒               ║
║     • GET  /api/admin/alerts                 🔒               ║
║     • POST /api/admin/run-predictions        🔒               ║
║                                                               ║
╚═══════════════════════════════════════════════════════════════╝
    `);
  });
}
