require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');

const app = express();
const PORT = process.env.PORT || 5000;

// Middleware
app.use(cors());
app.use(express.json());

// PostgreSQL Connection (Neon)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Ensure required tables exist in Neon on startup
async function initDatabase() {
  const createLeadsTable = `
    CREATE TABLE IF NOT EXISTS furniture_leads (
      id SERIAL PRIMARY KEY,
      full_name VARCHAR(255) NOT NULL,
      phone_number VARCHAR(50) NOT NULL,
      email VARCHAR(255),
      furniture_type VARCHAR(255),
      fabric_preference VARCHAR(255),
      dimensions_spec TEXT,
      budget_range VARCHAR(100),
      project_urgency VARCHAR(100),
      delivery_location VARCHAR(255),
      utm_source VARCHAR(100),
      utm_medium VARCHAR(100),
      utm_campaign VARCHAR(100),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `;
  try {
    await pool.query(createLeadsTable);
    console.log('✅ Neon PostgreSQL connected and furniture_leads table verified.');
  } catch (err) {
    console.error('❌ Database initialization error:', err.message);
  }
}

// Health Check Endpoint
app.get('/', (req, res) => {
  res.status(200).json({ status: 'ok', service: 'form-backend' });
});

// Meta Webhook Verification (GET) — Required for WhatsApp & Facebook Page Webhooks
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === process.env.META_VERIFY_TOKEN) {
    console.log('✅ Meta webhook verified successfully.');
    return res.status(200).send(challenge);
  }

  console.warn('⚠️ Meta webhook verification failed. Token mismatch.');
  return res.sendStatus(403);
});

// Meta Webhook Event Receiver (POST) — Incoming WhatsApp & Facebook Page Events
app.post('/webhook', async (req, res) => {
  try {
    const body = req.body;
    console.log('📩 Incoming Meta webhook:', JSON.stringify(body, null, 2));

    // Handle WhatsApp Cloud API messages
    if (body.object === 'whatsapp_business_account') {
      const entry = body.entry?.[0];
      const changes = entry?.changes?.[0]?.value;
      const message = changes?.messages?.[0];

      if (message) {
        const senderPhone = message.from;
        const messageText = message.text?.body || '[Non-text message]';
        console.log(`💬 WhatsApp message from ${senderPhone}: ${messageText}`);
        // TODO: Trigger Gemini reply or store in Neon
      }
      return res.sendStatus(200);
    }

    // Handle Facebook Page messages / feed events
    if (body.object === 'page') {
      const entry = body.entry?.[0];
      console.log('📘 Facebook Page event received:', entry?.id);
      return res.sendStatus(200);
    }

    return res.sendStatus(200);
  } catch (error) {
    console.error('❌ Webhook processing error:', error);
    return res.sendStatus(500);
  }
});

// Helper for Meta CAPI SHA-256 hashing
const hashSha256 = (value) =>
  value ? crypto.createHash('sha256').update(value.trim().toLowerCase()).digest('hex') : null;

// Lead Submission Endpoint
app.post('/api/leads', async (req, res) => {
  try {
    const {
      full_name,
      phone_number,
      email,
      furniture_type,
      fabric_preference,
      dimensions_spec,
      budget_range,
      project_urgency,
      delivery_location,
      utm_source,
      utm_medium,
      utm_campaign
    } = req.body;

    // 1. Basic validation
    if (!full_name || !phone_number) {
      return res.status(400).json({ success: false, message: 'Name and phone number are required.' });
    }

    // 2. Insert into Neon PostgreSQL
    const insertQuery = `
      INSERT INTO furniture_leads (
        full_name, phone_number, email, furniture_type, fabric_preference,
        dimensions_spec, budget_range, project_urgency, delivery_location,
        utm_source, utm_medium, utm_campaign
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *;
    `;

    const values = [
      full_name,
      phone_number,
      email || null,
      furniture_type || 'Custom Furniture',
      fabric_preference || null,
      dimensions_spec || null,
      budget_range || null,
      project_urgency || null,
      delivery_location || null,
      utm_source || null,
      utm_medium || null,
      utm_campaign || null
    ];

    const dbResult = await pool.query(insertQuery, values);
    const newLead = dbResult.rows[0];

    // 3. Optional: Fire Meta CAPI Event if environment variables exist
    if (process.env.META_ACCESS_TOKEN && process.env.META_PIXEL_ID) {
      try {
        const nameParts = full_name.trim().split(' ');
        const firstName = nameParts[0];
        const lastName = nameParts.slice(1).join(' ') || '';
        const cleanPhone = phone_number.replace(/\D/g, '');

        const capiPayload = {
          data: [
            {
              event_name: 'Lead',
              event_time: Math.floor(Date.now() / 1000),
              action_source: 'website',
              event_id: `furniture_lead_${newLead.id}`,
              user_data: {
                fn: [hashSha256(firstName)],
                ln: lastName ? [hashSha256(lastName)] : [],
                ph: [hashSha256(cleanPhone)],
                em: email ? [hashSha256(email)] : []
              },
              custom_data: {
                furniture_type: furniture_type || 'Custom Furniture'
              }
            }
          ]
        };

        await fetch(`https://graph.facebook.com/v25.0/${process.env.META_PIXEL_ID}/events?access_token=${process.env.META_ACCESS_TOKEN}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(capiPayload)
        });
        console.log('📡 Meta CAPI event dispatched successfully.');
      } catch (capiError) {
        console.error('⚠️ Meta CAPI dispatch failed:', capiError.message);
      }
    }

    console.log(`✅ Lead saved successfully! ID: ${newLead.id}`);
    return res.status(201).json({ success: true, lead: newLead });

  } catch (error) {
    console.error('❌ Server processing error:', error);
    return res.status(500).json({ success: false, message: 'Internal server error' });
  }
});

initDatabase().then(() => {
  app.listen(PORT, () => {
    console.log(`🚀 Server running on port ${PORT}`);
  });
});