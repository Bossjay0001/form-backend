require('dotenv').config();

const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const { Pool } = require('pg');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const { Resend } = require('resend');
const { GoogleGenAI } = require('@google/genai');

const ai = process.env.GEMINI_API_KEY ? new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY.trim() }) : null;

const app = express();
const PORT = process.env.PORT || 5000;

// Multer memory storage
const upload = multer({ storage: multer.memoryStorage() });

// Cloudinary setup
const hasCloudinary = process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET;
if (hasCloudinary) {
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
    api_key: process.env.CLOUDINARY_API_KEY,
    api_secret: process.env.CLOUDINARY_API_SECRET
  });
}

// Resend setup
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;

// Middleware
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// PostgreSQL Connection (Neon)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

// Auto-migration: Ensure required columns exist and drop strict constraints
async function initDatabase() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS furniture_leads (
        id SERIAL PRIMARY KEY,
        full_name VARCHAR(255),
        email VARCHAR(255),
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE furniture_leads ADD COLUMN IF NOT EXISTS phone_number VARCHAR(255);
      ALTER TABLE furniture_leads ADD COLUMN IF NOT EXISTS phone VARCHAR(255);
      ALTER TABLE furniture_leads ADD COLUMN IF NOT EXISTS location VARCHAR(255);
      ALTER TABLE furniture_leads ADD COLUMN IF NOT EXISTS category VARCHAR(255);
      ALTER TABLE furniture_leads ADD COLUMN IF NOT EXISTS furniture_type VARCHAR(255);
      ALTER TABLE furniture_leads ADD COLUMN IF NOT EXISTS material VARCHAR(255);
      ALTER TABLE furniture_leads ADD COLUMN IF NOT EXISTS dimensions TEXT;
      ALTER TABLE furniture_leads ADD COLUMN IF NOT EXISTS details TEXT;
      ALTER TABLE furniture_leads ADD COLUMN IF NOT EXISTS image_url TEXT;

      -- Drop strict NOT NULL constraints on optional columns if present
      ALTER TABLE furniture_leads ALTER COLUMN furniture_type DROP NOT NULL;
      ALTER TABLE furniture_leads ALTER COLUMN phone_number DROP NOT NULL;
    `);
    console.log('✅ PostgreSQL schema verified and synced successfully.');
  } catch (err) {
    console.log('ℹ️ Database sync check finished.');
  }
}
initDatabase();

// Health Check
app.get('/', (req, res) => {
  res.send('Custom Furniture API Backend is running.');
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
app.post('/api/leads', upload.single('referenceImage'), async (req, res) => {
  try {
    const { 
      fullName, full_name,
      email, 
      phone, contact_info, phone_number,
      location, 
      category, furniture_type, furnitureType,
      material, 
      dimensions, 
      details 
    } = req.body;

    const clientName = fullName || full_name || 'Anonymous';
    const clientContact = phone || contact_info || phone_number || 'N/A';
    const furnitureCategory = category || furniture_type || furnitureType || 'Custom Furniture';
    let imageUrl = null;

    // Image Upload to Cloudinary
    if (req.file && hasCloudinary) {
      try {
        const uploadPromise = new Promise((resolve, reject) => {
          const stream = cloudinary.uploader.upload_stream(
            { folder: 'furniture_leads' },
            (error, result) => {
              if (error) reject(error);
              else resolve(result.secure_url);
            }
          );
          stream.end(req.file.buffer);
        });
        imageUrl = await uploadPromise;
      } catch (uploadErr) {
        console.error('⚠️ Cloudinary upload skipped/failed:', uploadErr);
      }
    }

    // 2. Insert into PostgreSQL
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
        const fetch = (...args) => import('node-fetch').then(({default: fetch}) => fetch(...args));
        const nameParts = full_name.trim().split(' ');
        const firstName = nameParts[0];
        const lastName = nameParts.slice(1).join(' ') || '';

        const capiPayload = {
          data: [
            {
              event_name: 'Lead',
              event_time: Math.floor(Date.now() / 1000),
              action_source: 'website',
              event_id: `furniture_lead_${newLead.id}`,
              user_data: {
                fn: [firstName.toLowerCase()],
                ln: [lastName.toLowerCase()],
                ph: [phone_number.replace(/\D/g, '')],
                em: email ? [email.toLowerCase().trim()] : []
              },
              custom_data: {
                furniture_type: furniture_type || 'Custom Furniture'
              }
            }
          ]
        };

        await fetch(`https://graph.facebook.com/v18.0/${process.env.META_PIXEL_ID}/events?access_token=${process.env.META_ACCESS_TOKEN}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(capiPayload)
        });
        console.log('📡 Meta CAPI event dispatched successfully.');
      } catch (capiError) {
        console.error('⚠️ Meta CAPI dispatch failed:', capiError.message);
      }
    }

    if (!replyText) {
      throw lastError || new Error('All AI models busy');
    }

    res.json({ reply: replyText });
  } catch (error) {
    console.error('❌ AI Chat error:', error);
    res.status(500).json({ reply: 'I am experiencing high traffic right now. Please try sending your message again in a few seconds, or tap the WhatsApp button!' });
  }
});

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});