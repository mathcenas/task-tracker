import express from 'express';
import cors from 'cors';
import sqlite3 from 'sqlite3';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import crypto from 'crypto';
import { Resend } from 'resend';
import rateLimit from 'express-rate-limit';
import UptimeKumaService from './uptime-kuma-service.js';
import { buildFullBackup, restoreFullBackup } from './backup-tables.js';

const { verbose } = sqlite3;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// Trust the reverse proxy in front of the container (nginx/Caddy/etc.) so
// req.ip reflects the real client IP instead of the proxy's, which the
// onboarding rate limiter below relies on.
app.set('trust proxy', 1);

const JWT_SECRET = process.env.JWT_SECRET || 'dev-only-insecure-secret-change-me';
if (!process.env.JWT_SECRET) {
  console.warn('⚠️  JWT_SECRET is not set - using an insecure default. Set JWT_SECRET in production!');
}
const JWT_EXPIRES_IN = '24h'; // matches the client-side session lifetime in src/services/api.ts

// Middleware
app.use(cors({
  origin: true,
  credentials: true,
  allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Database setup
const dbPath = process.env.NODE_ENV === 'production' 
  ? '/app/data/tasktracker.db' 
  : path.join(__dirname, 'tasktracker.db');

const db = new (verbose().Database)(dbPath, (err) => {
  if (err) {
    console.error('❌ Error opening database:', err);
  } else {
    console.log('✅ Connected to SQLite database at:', dbPath);
    console.log('📁 Database file exists:', fs.existsSync(dbPath));
  }
});

// Resend client for transactional email (onboarding/offboarding confirmations)
const resend = process.env.RESEND_API_KEY ? new Resend(process.env.RESEND_API_KEY) : null;
if (!resend) {
  console.warn('⚠️  RESEND_API_KEY not set - onboarding confirmation emails will be skipped');
}

// Initialize database tables
const initDB = () => {
  const tables = [
    `CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      email TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      last_login DATETIME,
      login_attempts INTEGER DEFAULT 0,
      locked_until DATETIME,
      is_active BOOLEAN DEFAULT 1
    )`,
    
    `CREATE TABLE IF NOT EXISTS clients (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      hourly_rate REAL NOT NULL DEFAULT 0,
      contact_person TEXT,
      email TEXT,
      phone TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    
    `CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      start_date DATE,
      status TEXT NOT NULL DEFAULT 'active',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES clients (id)
    )`,
    
    `CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      description TEXT NOT NULL,
      hours REAL,
      cost REAL,
      date DATE NOT NULL,
      type TEXT NOT NULL DEFAULT 'request',
      status TEXT NOT NULL DEFAULT 'in_progress',
      priority TEXT NOT NULL DEFAULT 'medium',
      finished BOOLEAN DEFAULT 0,
      notes TEXT,
      completed_at DATETIME,
      assigned_to TEXT,
      is_recurring BOOLEAN DEFAULT 0,
      recurring_day INTEGER,
      recurring_weekend BOOLEAN DEFAULT 0,
      recurring_weekend_type TEXT,
      recurring_weekend_day TEXT,
      recurring_end_date DATE,
      billed BOOLEAN DEFAULT 0,
      billedAt DATETIME,
      paid BOOLEAN DEFAULT 0,
      paidAt DATETIME,
      invoiceNumber TEXT,
      reported_by TEXT,
      published_at DATETIME,
      recurring_task_id TEXT,
      client_selected_at DATETIME,
      client_excluded_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES clients (id),
      FOREIGN KEY (project_id) REFERENCES projects (id)
    )`,

    `CREATE TABLE IF NOT EXISTS recurring_tasks (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'request',
      priority TEXT NOT NULL DEFAULT 'medium',
      client_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      day_of_month INTEGER,
      estimated_hours REAL,
      estimated_cost REAL,
      is_active BOOLEAN DEFAULT 1,
      last_generated DATE,
      next_due DATE NOT NULL,
      recurring_weekend BOOLEAN DEFAULT 0,
      recurring_weekend_type TEXT,
      recurring_weekend_day TEXT,
      recurring_end_date DATE,
      frequency TEXT NOT NULL DEFAULT 'monthly',
      month_of_year INTEGER,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES clients (id),
      FOREIGN KEY (project_id) REFERENCES projects (id)
    )`,

    `CREATE TABLE IF NOT EXISTS uptime_kuma_config (
      id INTEGER PRIMARY KEY DEFAULT 1,
      enabled BOOLEAN DEFAULT 0,
      url TEXT,
      username TEXT,
      password TEXT,
      create_tasks_on_down BOOLEAN DEFAULT 1,
      create_tasks_on_up BOOLEAN DEFAULT 0,
      auto_assign_client TEXT,
      auto_assign_project TEXT,
      min_downtime_seconds INTEGER DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE TABLE IF NOT EXISTS activity_logs (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT,
      entity_name TEXT,
      details TEXT,
      user_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users (id)
    )`,

    `CREATE TABLE IF NOT EXISTS status_pages (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      organization_name TEXT NOT NULL,
      description TEXT,
      enabled BOOLEAN DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE TABLE IF NOT EXISTS monitor_mappings (
      monitor_id INTEGER PRIMARY KEY,
      client_id TEXT,
      project_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES clients (id),
      FOREIGN KEY (project_id) REFERENCES projects (id)
    )`,

    `CREATE TABLE IF NOT EXISTS company_settings (
      id INTEGER PRIMARY KEY DEFAULT 1,
      company_name TEXT DEFAULT 'TaskTracker Pro',
      logo_url TEXT,
      address TEXT,
      phone TEXT,
      email TEXT,
      website TEXT,
      tax_id TEXT,
      pdf_footer_message TEXT DEFAULT 'Thank you for your business!',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    `CREATE TABLE IF NOT EXISTS quotes (
      id TEXT PRIMARY KEY,
      quote_number TEXT UNIQUE NOT NULL,
      client_id TEXT NOT NULL,
      title TEXT NOT NULL,
      date DATE NOT NULL,
      expiry_date DATE,
      status TEXT DEFAULT 'draft',
      notes TEXT,
      terms TEXT,
      subtotal REAL DEFAULT 0,
      tax_rate REAL DEFAULT 0,
      tax_amount REAL DEFAULT 0,
      total REAL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES clients (id)
    )`,

    `CREATE TABLE IF NOT EXISTS quote_items (
      id TEXT PRIMARY KEY,
      quote_id TEXT NOT NULL,
      description TEXT NOT NULL,
      quantity REAL DEFAULT 1,
      unit_price REAL DEFAULT 0,
      amount REAL DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      FOREIGN KEY (quote_id) REFERENCES quotes (id) ON DELETE CASCADE
    )`,

    `CREATE TABLE IF NOT EXISTS onboarding_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      manager_email TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('alta', 'baja')),
      employee_name TEXT NOT NULL,
      role TEXT,
      effective_date TEXT,
      details TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'completed')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      client_id TEXT,
      project_id TEXT,
      task_id TEXT,
      extra_services TEXT,
      cc_emails TEXT,
      reminder_sent_at DATETIME,
      access_types TEXT,
      access_types_done TEXT,
      source TEXT
    )`,

    `CREATE TABLE IF NOT EXISTS task_notes (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      note TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (task_id) REFERENCES tasks (id) ON DELETE CASCADE
    )`,

    `CREATE TABLE IF NOT EXISTS onboarding_updates (
      id TEXT PRIMARY KEY,
      onboarding_request_id INTEGER NOT NULL,
      kind TEXT NOT NULL DEFAULT 'note' CHECK(kind IN ('checklist', 'note')),
      message TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (onboarding_request_id) REFERENCES onboarding_requests (id) ON DELETE CASCADE
    )`,

    `CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,

    // A snapshot of which tasks were included in a client PDF export, so a
    // whole "report" (sometimes covering months of work, paid in one lump
    // sum) can be marked paid in one action instead of hunting down each
    // task individually. task_ids is a JSON array - fixed at export time,
    // not a live date-range query, so marking paid stays correct even if
    // later edits change which tasks fall in that period.
    // Was only ever created via init-db.js (fresh installs) and migrate.js
    // (existing DBs) - both run before this file in start-with-cron.sh, so
    // it's always present in practice, but add it here too for consistency
    // with every other table, in case this file is ever run standalone.
    `CREATE TABLE IF NOT EXISTS client_yearly_rates (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      year INTEGER NOT NULL,
      hourly_rate REAL NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (client_id) REFERENCES clients (id) ON DELETE CASCADE,
      UNIQUE(client_id, year)
    )`,

    `CREATE TABLE IF NOT EXISTS billing_reports (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      report_number TEXT,
      period_label TEXT,
      period_start DATE,
      period_end DATE,
      task_ids TEXT NOT NULL,
      total_amount REAL DEFAULT 0,
      generated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      paid BOOLEAN DEFAULT 0,
      paid_at DATETIME,
      FOREIGN KEY (client_id) REFERENCES clients (id)
    )`
  ];

  tables.forEach(sql => {
    db.run(sql, (err) => {
      if (err) console.error('Error creating table:', err);
    });
  });

  // Create default users with environment variable credentials
  const adminUsername = process.env.ADMIN_USERNAME || 'admin';
  const adminPasswordPlain = process.env.ADMIN_PASSWORD || 'TaskTracker2025!';
  const userUsername = process.env.USER_USERNAME || 'user';
  const userPasswordPlain = process.env.USER_PASSWORD || 'User2025!';

  const adminPassword = bcrypt.hashSync(adminPasswordPlain, 10);
  const userPassword = bcrypt.hashSync(userPasswordPlain, 10);

  db.run(`INSERT OR IGNORE INTO users (id, username, password_hash, email, role) VALUES
    ('admin-1', ?, ?, 'admin@tasktracker.pro', 'admin'),
    ('user-1', ?, ?, 'user@tasktracker.pro', 'user')`,
    [adminUsername, adminPassword, userUsername, userPassword],
    (err) => {
      if (!err) {
        console.log(`Default users initialized: ${adminUsername} (admin), ${userUsername} (user)`);
      }
    });

  // Optional dedicated service account for automated integrations (e.g. the
  // client-messaging system creating incident/roadmap tasks) so their
  // activity isn't attributed to a personal login. Only created when both
  // env vars are set - unlike admin/user, there's no hardcoded fallback,
  // since this account shouldn't exist unless explicitly configured.
  const apiUsername = process.env.API_USERNAME;
  const apiPasswordPlain = process.env.API_PASSWORD;

  if (apiUsername && apiPasswordPlain) {
    const apiPassword = bcrypt.hashSync(apiPasswordPlain, 10);
    db.run(`INSERT OR IGNORE INTO users (id, username, password_hash, email, role) VALUES
      ('api-1', ?, ?, 'api@tasktracker.pro', 'user')`,
      [apiUsername, apiPassword],
      (err) => {
        if (!err) {
          console.log(`Service account initialized: ${apiUsername} (user)`);
        }
      });
  }
};

initDB();

// Run migrations to add new columns to existing tables
const runMigrations = () => {
  const migrations = [
    `ALTER TABLE clients ADD COLUMN archived BOOLEAN DEFAULT 0`,
    `ALTER TABLE clients ADD COLUMN task_selection_enabled BOOLEAN DEFAULT 0`,
    `ALTER TABLE tasks ADD COLUMN billed BOOLEAN DEFAULT 0`,
    `ALTER TABLE tasks ADD COLUMN billedAt DATETIME`,
    `ALTER TABLE tasks ADD COLUMN paid BOOLEAN DEFAULT 0`,
    `ALTER TABLE tasks ADD COLUMN paidAt DATETIME`,
    `ALTER TABLE tasks ADD COLUMN invoiceNumber TEXT`,
    `ALTER TABLE tasks ADD COLUMN accepted BOOLEAN DEFAULT 0`,
    `ALTER TABLE tasks ADD COLUMN accepted_at DATETIME`,
    `ALTER TABLE recurring_tasks ADD COLUMN recurring_start_date DATE`,
    `ALTER TABLE quotes ADD COLUMN quote_type TEXT DEFAULT 'standard'`,
    `ALTER TABLE onboarding_requests ADD COLUMN client_id TEXT`,
    `ALTER TABLE onboarding_requests ADD COLUMN project_id TEXT`,
    `ALTER TABLE onboarding_requests ADD COLUMN task_id TEXT`,
    `ALTER TABLE onboarding_requests ADD COLUMN extra_services TEXT`,
    `ALTER TABLE onboarding_requests ADD COLUMN cc_emails TEXT`,
    `ALTER TABLE onboarding_requests ADD COLUMN reminder_sent_at DATETIME`,
    `ALTER TABLE onboarding_requests ADD COLUMN access_types TEXT`,
    `ALTER TABLE onboarding_requests ADD COLUMN access_types_done TEXT`,
    `ALTER TABLE onboarding_requests ADD COLUMN source TEXT`,
    `ALTER TABLE company_settings ADD COLUMN pdf_footer_message TEXT DEFAULT 'Thank you for your business!'`,
    `ALTER TABLE tasks ADD COLUMN reported_by TEXT`,
    `ALTER TABLE tasks ADD COLUMN published_at DATETIME`,
    `ALTER TABLE tasks ADD COLUMN recurring_task_id TEXT`,
    `ALTER TABLE tasks ADD COLUMN client_selected_at DATETIME`,
    `ALTER TABLE tasks ADD COLUMN client_excluded_at DATETIME`,
    `ALTER TABLE tasks ADD COLUMN approved_by TEXT`,
    `ALTER TABLE tasks ADD COLUMN vendor TEXT`,
    `ALTER TABLE tasks ADD COLUMN receipt_ref TEXT`,
    `ALTER TABLE tasks ADD COLUMN approval_status TEXT DEFAULT 'pending'`,
    // These four were only ever in the CREATE TABLE, never migrated in - any
    // database older than that addition is missing them, and recurring-task
    // create/update unconditionally references all four.
    `ALTER TABLE recurring_tasks ADD COLUMN recurring_weekend BOOLEAN DEFAULT 0`,
    `ALTER TABLE recurring_tasks ADD COLUMN recurring_weekend_type TEXT`,
    `ALTER TABLE recurring_tasks ADD COLUMN recurring_weekend_day TEXT`,
    `ALTER TABLE recurring_tasks ADD COLUMN recurring_end_date DATE`,
    `ALTER TABLE recurring_tasks ADD COLUMN frequency TEXT NOT NULL DEFAULT 'monthly'`,
    `ALTER TABLE recurring_tasks ADD COLUMN month_of_year INTEGER`,
    // Token del link del reporte mensual público (?k=…): sin él el slug solo no alcanza
    `ALTER TABLE clients ADD COLUMN report_token TEXT`,
  ];

  migrations.forEach(sql => {
    db.run(sql, (err) => {
      if (err && !err.message.includes('duplicate column name')) {
        console.error('Migration error:', err.message, 'SQL:', sql);
      }
    });
  });
};

runMigrations();

// ── Reporte mensual público: acceso con token ───────────────────────────────
// El link del reporte lleva ?k=<report_token> (32 caracteres al azar, uno por cliente,
// se regenera desde la ficha del cliente). El slug sale del nombre y se adivina, así que
// solo no alcanza. Hasta REPORT_SLUG_ONLY_UNTIL (por defecto 2026-12-31) los links viejos
// sin token se pueden seguir viendo, pero no se puede enviar la selección de tareas.
const REPORT_SLUG_ONLY_UNTIL = process.env.REPORT_SLUG_ONLY_UNTIL || '2026-12-31';
const newReportToken = () => crypto.randomBytes(16).toString('hex');
const ensureReportTokens = () => {
  db.all("SELECT id FROM clients WHERE report_token IS NULL OR report_token = ''", (err, rows) => {
    if (err) return console.error('report_token:', err.message);
    (rows || []).forEach(r => db.run('UPDATE clients SET report_token = ? WHERE id = ?', [newReportToken(), r.id]));
  });
};
setTimeout(ensureReportTokens, 3000);   // después de las migraciones
const reportTokenMatches = (client, k) => {
  if (!client.report_token || typeof k !== 'string' || k.length !== client.report_token.length) return false;
  return crypto.timingSafeEqual(Buffer.from(k), Buffer.from(client.report_token));
};
// 'token' = link nuevo; 'legacy' = link viejo sin token, todavía aceptado; null = sin acceso
const reportAccess = (client, k) => {
  if (reportTokenMatches(client, k)) return 'token';
  return new Date() <= new Date(`${REPORT_SLUG_ONLY_UNTIL}T23:59:59`) ? 'legacy' : null;
};

// Período del reporte público: un mes (1-12) o el año entero (month = 'all', para que el cliente
// confirme todo el año de una vez). Fechas YYYY-MM-DD como se guardan en tasks.date.
const reportRange = (year, month) => {
  const y = parseInt(year, 10);
  if (!Number.isInteger(y) || y < 2000 || y > 2100) return null;
  if (month === 'all') return { from: `${y}-01-01`, to: `${y}-12-31` };
  const m = parseInt(month, 10);
  if (!Number.isInteger(m) || m < 1 || m > 12) return null;
  const last = new Date(y, m, 0).getDate();
  const mm = String(m).padStart(2, '0');
  return { from: `${y}-${mm}-01`, to: `${y}-${mm}-${String(last).padStart(2, '0')}` };
};

// Filtro opcional de proyectos del link público (?p=id1,id2): solo esas tareas se muestran y se
// confirman. Devuelve el fragmento SQL y sus parámetros ('' si no hay filtro).
const reportProjectFilter = (p) => {
  const ids = String(p || '').split(',').map(x => x.trim()).filter(x => /^[\w-]{1,64}$/.test(x)).slice(0, 50);
  return ids.length ? { sql: ` AND project_id IN (${ids.map(() => '?').join(',')})`, params: ids } : { sql: '', params: [] };
};

// Activity logging helper function
const logActivity = (action, entityType, entityId, entityName, details = null, userId = 'system') => {
  const id = `log-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const detailsJson = details ? JSON.stringify(details) : null;

  db.run(
    `INSERT INTO activity_logs (id, action, entity_type, entity_id, entity_name, details, user_id)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, action, entityType, entityId, entityName, detailsJson, userId],
    (err) => {
      if (err) console.error('Error logging activity:', err);
    }
  );
};

// Authentication middleware
const authenticateToken = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }
    req.user = { id: decoded.id, username: decoded.username, role: decoded.role };
    next();
  });
};

// Same as authenticateToken, plus a static shared-secret bypass for
// external integrations (e.g. the client-messaging portal pushing
// incident/roadmap tasks) that don't want to manage JWT login/refresh.
// Only applied to the specific routes an integration actually needs -
// everything else still requires a real user JWT.
const authenticateTokenOrApiKey = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({ error: 'Access token required' });
  }

  const integrationKey = process.env.INTEGRATION_API_KEY;
  if (integrationKey && token === integrationKey) {
    req.user = { id: 'api-integration', username: 'integration-api-key', role: 'user' };
    return next();
  }

  jwt.verify(token, JWT_SECRET, (err, decoded) => {
    if (err) {
      return res.status(403).json({ error: 'Invalid or expired token' });
    }
    req.user = { id: decoded.id, username: decoded.username, role: decoded.role };
    next();
  });
};

// Rutas públicas (reporte mensual, páginas de estado): límite por IP para que no se puedan
// recorrer slugs o meses a fuerza bruta
app.use('/api/public/', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 150,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados pedidos. Probá de nuevo en unos minutos.' }
}));

const loginRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiados intentos de inicio de sesión. Por favor intentá nuevamente en unos minutos.' }
});

// Auth routes
app.post('/api/auth/login', loginRateLimiter, (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password required' });
  }

  db.get('SELECT * FROM users WHERE username = ? AND is_active = 1', [username], (err, user) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }

    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    bcrypt.compare(password, user.password_hash, (err, isValid) => {
      if (err || !isValid) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }

      // Update last login
      db.run('UPDATE users SET last_login = CURRENT_TIMESTAMP WHERE id = ?', [user.id]);

      const token = jwt.sign(
        { id: user.id, username: user.username, role: user.role },
        JWT_SECRET,
        { expiresIn: JWT_EXPIRES_IN }
      );

      res.json({
        success: true,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          role: user.role
        },
        token
      });
    });
  });
});

// Client routes
app.get('/api/clients', authenticateTokenOrApiKey, (req, res) => {
  db.all('SELECT * FROM clients ORDER BY name', (err, clients) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }

    // Fetch yearly rates for each client
    const clientsWithRates = [];
    let processed = 0;

    if (clients.length === 0) {
      return res.json([]);
    }

    clients.forEach(client => {
      db.all('SELECT * FROM client_yearly_rates WHERE client_id = ? ORDER BY year DESC',
        [client.id],
        (err, rates) => {
          if (!err && rates) {
            client.yearly_rates = rates;
          }
          clientsWithRates.push(client);
          processed++;

          if (processed === clients.length) {
            res.json(clientsWithRates);
          }
        }
      );
    });
  });
});

app.post('/api/clients', authenticateToken, (req, res) => {
  const { id, name, slug, hourlyRate, contactPerson, email, phone } = req.body;

  console.log('📝 [API] Creating client with data:', { id, name, slug, hourlyRate, contactPerson, email, phone });

  // Validate required fields
  if (!id || !name || !slug) {
    console.error('❌ [API] Missing required fields:', { id, name, slug });
    return res.status(400).json({ error: 'Missing required fields: id, name, and slug are required' });
  }

  db.run(`INSERT INTO clients (id, name, slug, hourly_rate, contact_person, email, phone)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, name, slug, hourlyRate || 0, contactPerson || null, email || null, phone || null],
    function(err) {
      if (err) {
        console.error('❌ [API] Error creating client:', err);
        console.error('❌ [API] Error code:', err.code);
        console.error('❌ [API] Error message:', err.message);
        if (err.message.includes('UNIQUE constraint')) {
          return res.status(400).json({ error: 'Client with this name or slug already exists' });
        }
        return res.status(500).json({ error: 'Database error: ' + err.message });
      }
      console.log('✅ [API] Client created successfully with id:', id);
      db.run('UPDATE clients SET report_token = ? WHERE id = ?', [newReportToken(), id]);

      // Log activity
      logActivity('created', 'client', id, name, { hourlyRate, email, phone }, req.user?.id);

      // Verify the client was saved by reading it back
      db.get('SELECT * FROM clients WHERE id = ?', [id], (err, client) => {
        if (err) {
          console.error('❌ [API] Error verifying client:', err);
        } else if (client) {
          console.log('✅ [API] Client verified in database:', client);
        } else {
          console.error('❌ [API] Client not found after insert!');
        }
      });

      res.json({ success: true, id });
    }
  );
});

app.put('/api/clients/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { name, slug, hourlyRate, contactPerson, email, phone } = req.body;

  db.run(
    `UPDATE clients SET name = ?, slug = ?, hourly_rate = ?, contact_person = ?, email = ?, phone = ?
     WHERE id = ?`,
    [name, slug, hourlyRate, contactPerson, email, phone, id],
    function(err) {
      if (err) {
        console.error('Error updating client:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      // Log activity
      logActivity('updated', 'client', id, name, { hourlyRate, email, phone }, req.user?.id);
      res.json({ success: true });
    }
  );
});

app.patch('/api/clients/:id/archive', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { archived } = req.body;
  db.run(`UPDATE clients SET archived = ? WHERE id = ?`, [archived ? 1 : 0, id], function(err) {
    if (err) return res.status(500).json({ error: 'Database error' });
    db.get('SELECT name FROM clients WHERE id = ?', [id], (_, client) => {
      logActivity(archived ? 'archived' : 'unarchived', 'client', id, client?.name || id, {}, req.user?.id);
    });
    res.json({ success: true, archived: Boolean(archived) });
  });
});

// Toggle a temporary feature: lets this client mark which tasks on their
// public report they're claiming (see the /selections endpoint below).
// Off by default for every client; turn it on only for the one client who
// needs it for a given report.
app.patch('/api/clients/:id/task-selection', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { enabled } = req.body;
  db.run(`UPDATE clients SET task_selection_enabled = ? WHERE id = ?`, [enabled ? 1 : 0, id], function(err) {
    if (err) return res.status(500).json({ error: 'Database error' });
    db.get('SELECT name FROM clients WHERE id = ?', [id], (_, client) => {
      logActivity(enabled ? 'enabled task selection' : 'disabled task selection', 'client', id, client?.name || id, {}, req.user?.id);
    });
    res.json({ success: true, taskSelectionEnabled: Boolean(enabled) });
  });
});

app.delete('/api/clients/:id', authenticateToken, (req, res) => {
  const { id } = req.params;

  // Delete in correct order: tasks first, then projects, then client
  db.serialize(() => {
    db.run('DELETE FROM tasks WHERE client_id = ?', [id], function(err) {
      if (err) {
        console.error('Error deleting client tasks:', err);
        return res.status(500).json({ error: 'Database error' });
      }

      db.run('DELETE FROM projects WHERE client_id = ?', [id], function(err) {
        if (err) {
          console.error('Error deleting client projects:', err);
          return res.status(500).json({ error: 'Database error' });
        }

        db.run('DELETE FROM clients WHERE id = ?', [id], function(err) {
          if (err) {
            console.error('Error deleting client:', err);
            return res.status(500).json({ error: 'Database error' });
          }
          console.log('✅ Client and related data deleted successfully:', id);
          res.json({ success: true });
        });
      });
    });
  });
});

// Client Yearly Rates routes
app.get('/api/clients/:clientId/yearly-rates', authenticateToken, (req, res) => {
  const { clientId } = req.params;

  db.all('SELECT * FROM client_yearly_rates WHERE client_id = ? ORDER BY year DESC',
    [clientId],
    (err, rates) => {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      res.json(rates || []);
    }
  );
});

app.post('/api/clients/:clientId/yearly-rates', authenticateToken, (req, res) => {
  const { clientId } = req.params;
  const { id, year, hourlyRate } = req.body;

  if (!id || !year || hourlyRate === undefined) {
    return res.status(400).json({ error: 'Missing required fields: id, year, and hourlyRate' });
  }

  db.run(
    `INSERT INTO client_yearly_rates (id, client_id, year, hourly_rate)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(client_id, year) DO UPDATE SET hourly_rate = ?, updated_at = CURRENT_TIMESTAMP`,
    [id, clientId, year, hourlyRate, hourlyRate],
    function(err) {
      if (err) {
        console.error('Error saving yearly rate:', err);
        return res.status(500).json({ error: 'Database error' });
      }

      // Log activity
      db.get('SELECT name FROM clients WHERE id = ?', [clientId], (err, client) => {
        if (client) {
          logActivity('updated', 'client_rate', clientId, client.name,
            { year, hourlyRate }, req.user?.id);
        }
      });

      res.json({ success: true, id });
    }
  );
});

app.delete('/api/clients/:clientId/yearly-rates/:rateId', authenticateToken, (req, res) => {
  const { rateId } = req.params;

  db.run('DELETE FROM client_yearly_rates WHERE id = ?', [rateId], function(err) {
    if (err) {
      console.error('Error deleting yearly rate:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    res.json({ success: true });
  });
});

// Helper function to get hourly rate for a specific year
function getHourlyRateForYear(clientId, year, callback) {
  db.get(
    `SELECT hourly_rate FROM client_yearly_rates
     WHERE client_id = ? AND year = ?`,
    [clientId, year],
    (err, rate) => {
      if (err) {
        return callback(err, null);
      }

      if (rate) {
        return callback(null, rate.hourly_rate);
      }

      // Fallback to client's default rate
      db.get('SELECT hourly_rate FROM clients WHERE id = ?', [clientId], (err, client) => {
        if (err || !client) {
          return callback(err || new Error('Client not found'), null);
        }
        callback(null, client.hourly_rate);
      });
    }
  );
}

// Project routes
app.get('/api/projects', authenticateTokenOrApiKey, (req, res) => {
  db.all('SELECT * FROM projects ORDER BY name', (err, projects) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json(projects);
  });
});

app.post('/api/projects', authenticateToken, (req, res) => {
  const { id, clientId, name, description, startDate, status } = req.body;

  db.run(`INSERT INTO projects (id, client_id, name, description, start_date, status)
          VALUES (?, ?, ?, ?, ?, ?)`,
    [id, clientId, name, description, startDate, status],
    function(err) {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ success: true, id });
    }
  );
});

app.put('/api/projects/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { clientId, name, description, startDate, status } = req.body;

  db.get('SELECT client_id FROM projects WHERE id = ?', [id], (err, project) => {
    if (err) {
      console.error('Error fetching project:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!project) {
      return res.status(404).json({ error: 'Project not found' });
    }

    const clientChanged = project.client_id !== clientId;

    db.run(
      `UPDATE projects SET client_id = ?, name = ?, description = ?, start_date = ?, status = ?
       WHERE id = ?`,
      [clientId, name, description, startDate, status, id],
      function(err) {
        if (err) {
          console.error('Error updating project:', err);
          return res.status(500).json({ error: 'Database error' });
        }

        if (!clientChanged) {
          return res.json({ success: true });
        }

        // Moving a project to a different client also moves its existing
        // tasks, so billing/reports for both clients stay consistent with
        // who actually owns the project now.
        db.run('UPDATE tasks SET client_id = ? WHERE project_id = ?', [clientId, id], (err) => {
          if (err) {
            console.error('Error moving project tasks to new client:', err);
            return res.status(500).json({ error: 'Database error' });
          }
          res.json({ success: true, tasksMoved: true });
        });
      }
    );
  });
});

app.delete('/api/projects/:id', authenticateToken, (req, res) => {
  const { id } = req.params;

  // Delete tasks first, then project
  db.serialize(() => {
    db.run('DELETE FROM tasks WHERE project_id = ?', [id], function(err) {
      if (err) {
        console.error('Error deleting project tasks:', err);
        return res.status(500).json({ error: 'Database error' });
      }

      db.run('DELETE FROM projects WHERE id = ?', [id], function(err) {
        if (err) {
          console.error('Error deleting project:', err);
          return res.status(500).json({ error: 'Database error' });
        }
        console.log('✅ Project and related tasks deleted successfully:', id);
        res.json({ success: true });
      });
    });
  });
});

// Task routes
app.get('/api/tasks', authenticateToken, (req, res) => {
  db.all('SELECT * FROM tasks ORDER BY date DESC', (err, tasks) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json(tasks.map(task => ({
      ...task,
      clientId: task.client_id,
      projectId: task.project_id,
      finished: Boolean(task.finished),
      isRecurring: Boolean(task.is_recurring),
      recurringWeekend: Boolean(task.recurring_weekend),
      billed: Boolean(task.billed),
      paid: Boolean(task.paid),
      approvedBy: task.approved_by,
      receiptRef: task.receipt_ref,
      approvalStatus: task.approval_status || 'pending',
      reportedBy: task.reported_by,
      publishedAt: task.published_at
    })));
  });
});

app.post('/api/tasks', authenticateTokenOrApiKey, (req, res) => {
  const {
    id, clientId, projectId, description, hours, cost, date, type,
    status, priority, finished, notes, completedAt, assignedTo,
    isRecurring, recurringDay, recurringWeekend, recurringWeekendType,
    recurringWeekendDay, recurringEndDate, accepted, acceptedAt, reportedBy
  } = req.body;

  const missingFields = [];
  if (!id) missingFields.push('id');
  if (!clientId) missingFields.push('clientId');
  if (!projectId) missingFields.push('projectId');
  if (!description) missingFields.push('description');
  if (!date) missingFields.push('date');
  if (!type) missingFields.push('type');
  if (!status) missingFields.push('status');
  if (!priority) missingFields.push('priority');

  const VALID_TYPES = ['incident', 'problem', 'change', 'request', 'insumos'];
  const VALID_STATUSES = ['not_started', 'in_progress', 'review', 'completed'];
  const VALID_PRIORITIES = ['low', 'medium', 'high'];
  const invalidFields = [];
  if (type && !VALID_TYPES.includes(type)) invalidFields.push(`type "${type}" (must be one of: ${VALID_TYPES.join(', ')})`);
  if (status && !VALID_STATUSES.includes(status)) invalidFields.push(`status "${status}" (must be one of: ${VALID_STATUSES.join(', ')})`);
  if (priority && !VALID_PRIORITIES.includes(priority)) invalidFields.push(`priority "${priority}" (must be one of: ${VALID_PRIORITIES.join(', ')})`);

  if (missingFields.length > 0 || invalidFields.length > 0) {
    const parts = [];
    if (missingFields.length > 0) parts.push(`Missing required field(s): ${missingFields.join(', ')}`);
    if (invalidFields.length > 0) parts.push(`Invalid field(s): ${invalidFields.join('; ')}`);
    const errorMessage = parts.join('. ');
    console.error('❌ [API] Rejected task creation:', errorMessage);
    logActivity('error', 'task', id || null, description || 'Untitled Task', {
      error: errorMessage,
      clientId,
      projectId
    }, req.user?.id);
    return res.status(400).json({ error: errorMessage });
  }

  console.log('📝 [API] Creating task with data:', { id, clientId, projectId, description });

  db.run(`INSERT INTO tasks (
    id, client_id, project_id, description, hours, cost, date, type,
    status, priority, finished, notes, completed_at, assigned_to,
    is_recurring, recurring_day, recurring_weekend, recurring_weekend_type,
    recurring_weekend_day, recurring_end_date, accepted, accepted_at, reported_by
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id, clientId, projectId, description, hours, cost, date, type,
      status, priority, finished ? 1 : 0, notes, completedAt, assignedTo,
      isRecurring ? 1 : 0, recurringDay, recurringWeekend ? 1 : 0,
      recurringWeekendType, recurringWeekendDay, recurringEndDate,
      accepted ? 1 : 0, acceptedAt, reportedBy || null
    ],
    function(err) {
      if (err) {
        console.error('❌ [API] Error inserting task:', err);
        logActivity('error', 'task', id || null, description || 'Untitled Task', {
          error: err.message,
          type,
          clientId,
          projectId
        }, req.user?.id);
        return res.status(500).json({ error: 'Database error: ' + err.message });
      }
      console.log('✅ [API] Task created successfully with id:', id);

      // Log activity
      logActivity('created', 'task', id, description || 'Untitled Task', {
        type,
        hours,
        cost,
        status,
        finished,
        date,
        clientId,
        projectId
      }, req.user?.id);

      publishTaskOpenedIfApplicable({ id, clientId, projectId, type, description, reportedBy });

      // Verify the task was saved by reading it back
      db.get('SELECT * FROM tasks WHERE id = ?', [id], (err, task) => {
        if (err) {
          console.error('❌ [API] Error verifying task:', err);
        } else if (task) {
          console.log('✅ [API] Task verified in database:', task);
        } else {
          console.error('❌ [API] Task not found after insert!');
        }
      });

      res.json({ success: true, id });
    }
  );
});

app.put('/api/tasks/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const {
    clientId, projectId,
    description, hours, cost, date, type, status, priority,
    finished, notes, completedAt, accepted, acceptedAt,
    billed, billedAt, paid, paidAt, invoiceNumber,
    isRecurring, approvedBy, vendor, receiptRef, approvalStatus, reportedBy
  } = req.body;

  db.run(`UPDATE tasks SET
    client_id = COALESCE(?, client_id), project_id = COALESCE(?, project_id),
    description = ?, hours = ?, cost = ?, date = ?, type = ?,
    status = ?, priority = ?, finished = ?, notes = ?, completed_at = ?,
    accepted = ?, accepted_at = ?,
    billed = ?, billedAt = ?, paid = ?, paidAt = ?, invoiceNumber = ?,
    is_recurring = ?,
    approved_by = COALESCE(?, approved_by),
    vendor = COALESCE(?, vendor),
    receipt_ref = COALESCE(?, receipt_ref),
    approval_status = COALESCE(?, approval_status),
    reported_by = COALESCE(?, reported_by)
    WHERE id = ?`,
    [clientId || null, projectId || null,
     description, hours, cost, date, type, status, priority,
     finished ? 1 : 0, notes, completedAt, accepted ? 1 : 0, acceptedAt,
     billed ? 1 : 0, billedAt, paid ? 1 : 0, paidAt, invoiceNumber,
     isRecurring ? 1 : 0,
     approvedBy || null, vendor || null, receiptRef || null, approvalStatus || null,
     reportedBy || null,
     id],
    function(err) {
      if (err) {
        console.error('❌ Database error updating task:', err);
        return res.status(500).json({ error: 'Database error', details: err.message });
      }
      if (this.changes === 0) {
        console.warn('⚠️ No task found with id:', id);
        return res.status(404).json({ error: 'Task not found' });
      }
      console.log('✅ Task updated successfully:', id);
      // Log activity
      logActivity('updated', 'task', id, description || 'Untitled Task', {
        type,
        hours,
        cost,
        status,
        finished,
        date,
        clientId,
        projectId
      }, req.user?.id);
      res.json({ success: true });
    }
  );
});

// Push a Problem/Change to an external portal, if configured, on both the
// 'opened' (creation) and 'closed' (resolution) events - the portal tells
// them apart via payload.event. No-op (not an error) when
// EXTERNAL_PORTAL_WEBHOOK_URL isn't set.
const publishTaskToExternalPortal = async (task, client, project, notes, event) => {
  const webhookUrl = process.env.EXTERNAL_PORTAL_WEBHOOK_URL;
  if (!webhookUrl) return { attempted: false };

  const payload = {
    event, // 'opened' | 'closed'
    id: task.id,
    type: task.type,
    description: task.description,
    reportedBy: task.reported_by || null,
    client: client ? { id: client.id, name: client.name, slug: client.slug } : null,
    project: project ? { id: project.id, name: project.name } : null,
    notes: notes.map((n) => ({ note: n.note, createdAt: n.created_at })),
    timestamp: new Date().toISOString()
  };

  try {
    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(process.env.EXTERNAL_PORTAL_WEBHOOK_TOKEN
          ? { Authorization: `Bearer ${process.env.EXTERNAL_PORTAL_WEBHOOK_TOKEN}` }
          : {})
      },
      body: JSON.stringify(payload)
    });

    if (!response.ok) {
      console.error(`❌ [Portal] Webhook rejected the ${event} publish (HTTP ${response.status})`);
      return { attempted: true, success: false, status: response.status };
    }

    console.log(`✅ [Portal] Published task ${task.id} (${event}) to the external portal`);
    return { attempted: true, success: true };
  } catch (error) {
    console.error(`❌ [Portal] Error publishing the ${event} event to the external portal:`, error);
    return { attempted: true, success: false, error: error.message };
  }
};

// Fire the 'opened' portal event right after a Problem/Change task is
// created. Fire-and-forget: never blocks or fails the task creation.
const publishTaskOpenedIfApplicable = (task) => {
  if (!process.env.EXTERNAL_PORTAL_WEBHOOK_URL) return;
  if (!['problem', 'change'].includes(task.type)) return;

  db.get('SELECT * FROM clients WHERE id = ?', [task.clientId], (err, client) => {
    if (err) {
      console.error('❌ [Portal] Error fetching client for opened-event publish:', err);
      return;
    }
    db.get('SELECT * FROM projects WHERE id = ?', [task.projectId], (err2, project) => {
      if (err2) {
        console.error('❌ [Portal] Error fetching project for opened-event publish:', err2);
        return;
      }
      publishTaskToExternalPortal(
        { id: task.id, type: task.type, description: task.description, reported_by: task.reportedBy },
        client,
        project,
        [],
        'opened'
      );
    });
  });
};

// Email the client a summary of a closed Problem/Change, reusing the same
// branded header/footer as the onboarding emails. No-op if Resend isn't
// configured or the client has no email on file.
const sendTaskCloseSummaryEmail = async (task, client, project, notes) => {
  if (!resend) return { attempted: false };
  if (!client?.email) return { attempted: false, reason: 'client has no email on file' };

  const typeLabel = task.type === 'problem' ? 'Problema' : 'Cambio';
  const html = `
    <div style="font-family: Arial, Helvetica, sans-serif; max-width: 560px; margin: 0 auto; color: #1f2937;">
      ${emailHeader()}
      <h2 style="color: #0B192C;">${escapeHtml(typeLabel)} resuelto</h2>
      <p>Hola,</p>
      <p>Te confirmamos que el siguiente ${escapeHtml(typeLabel.toLowerCase())}${project ? ` de <strong>${escapeHtml(project.name)}</strong>` : ''} fue resuelto:</p>
      <p style="background: #f9fafb; border-radius: 8px; padding: 12px; font-size: 13px; white-space: pre-wrap;">${escapeHtml(task.description)}</p>
      ${task.reported_by ? `<p style="font-size: 13px; color: #6b7280;">Reportado por: ${escapeHtml(task.reported_by)}</p>` : ''}

      ${notes.length > 0 ? `
        <h3 style="color: #0B192C; margin-top: 24px;">Detalle de lo realizado</h3>
        <ul style="padding-left: 20px;">
          ${notes.map((n) => `<li style="margin-bottom: 6px; font-size: 13px;">${escapeHtml(n.note)}</li>`).join('')}
        </ul>
      ` : ''}

      ${emailFooter()}
    </div>
  `;

  const fromAddress = process.env.RESEND_FROM_EMAIL || 'onboarding@tasktracker.pro';

  try {
    const { data, error } = await resend.emails.send({
      from: fromAddress,
      to: client.email,
      ...(adminNotificationEmail ? { bcc: adminNotificationEmail } : {}),
      reply_to: emailReplyTo,
      subject: `${typeLabel} resuelto - ${task.description.slice(0, 80)}`,
      html
    });

    if (error) {
      console.error('❌ [Task Close] Resend rejected the summary email:', error);
      return { attempted: true, success: false, error };
    }

    console.log(`✅ [Task Close] Summary email sent to ${client.email} (id: ${data?.id})`);
    return { attempted: true, success: true, id: data?.id };
  } catch (error) {
    console.error('❌ [Task Close] Error sending summary email:', error);
    return { attempted: true, success: false, error: error.message };
  }
};

// Notes ("apuntes") on a task - a running log used mainly for Problem/Change
// tasks while they're being worked, surfaced later in the close summary
app.get('/api/tasks/:id/notes', authenticateToken, (req, res) => {
  db.all(
    'SELECT * FROM task_notes WHERE task_id = ? ORDER BY created_at ASC',
    [req.params.id],
    (err, rows) => {
      if (err) {
        console.error('❌ Error fetching task notes:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json(rows.map((r) => ({ id: r.id, taskId: r.task_id, note: r.note, createdAt: r.created_at })));
    }
  );
});

// Con la API key (integraciones como Service Catalog) solo se puede agregar notas a tareas creadas
// por una integración (reported_by "integration:*"): así una alerta abierta suma novedades a su tarea.
app.post('/api/tasks/:id/notes', authenticateTokenOrApiKey, (req, res) => {
  const { id } = req.params;
  const { note } = req.body;

  if (!note || !note.trim()) {
    return res.status(400).json({ error: 'note is required' });
  }

  const insert = () => {
    const noteId = crypto.randomUUID();
    db.run(
      'INSERT INTO task_notes (id, task_id, note) VALUES (?, ?, ?)',
      [noteId, id, note.trim()],
      (err) => {
        if (err) {
          console.error('❌ Error adding task note:', err);
          return res.status(500).json({ error: 'Database error' });
        }
        res.json({ success: true, id: noteId });
      }
    );
  };

  if (req.user?.id !== 'api-integration') return insert();
  db.get('SELECT reported_by FROM tasks WHERE id = ?', [id], (err, task) => {
    if (err) {
      console.error('❌ Error fetching task for note:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (!String(task.reported_by || '').startsWith('integration:')) {
      return res.status(403).json({ error: 'Only tasks created by an integration accept notes with the API key' });
    }
    insert();
  });
});

// Cierre automático desde integraciones (Service Catalog): cuando la alerta que abrió la
// tarea desaparece, se marca completada con una nota. No manda mail al cliente ni publica al
// portal (eso queda para /close, que es el cierre manual de problem/change).
// Con la API key solo se pueden resolver tareas creadas por una integración (reported_by
// empieza con "integration:"); un usuario logueado puede resolver cualquiera.
app.post('/api/tasks/:id/resolve', authenticateTokenOrApiKey, (req, res) => {
  const { id } = req.params;
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  // Horas a cargar si la tarea no tiene (Service Catalog manda 1 cuando la alerta estuvo abierta
  // más de 24 h: alguien trabajó en ella). Si ya tiene horas cargadas a mano, no se tocan.
  const addHours = Number(req.body?.hours);
  const setHours = Number.isFinite(addHours) && addHours > 0 && addHours <= 24 ? addHours : null;

  db.get('SELECT * FROM tasks WHERE id = ?', [id], (err, task) => {
    if (err) {
      console.error('❌ Error fetching task to resolve:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (req.user?.id === 'api-integration' && !String(task.reported_by || '').startsWith('integration:')) {
      return res.status(403).json({ error: 'Only tasks created by an integration can be resolved with the API key' });
    }
    if (task.status === 'completed') return res.json({ success: true, alreadyCompleted: true });

    const now = new Date().toISOString();
    const hoursSql = setHours && !(Number(task.hours) > 0) ? ', hours = ?' : '';
    const finish = () => db.run(
      `UPDATE tasks SET status = 'completed', finished = 1, completed_at = ?${hoursSql} WHERE id = ?`,
      hoursSql ? [now, setHours, id] : [now, id],
      (updateErr) => {
        if (updateErr) {
          console.error('❌ Error resolving task:', updateErr);
          return res.status(500).json({ error: 'Database error resolving task' });
        }
        logActivity('completed', 'task', id, task.description, { type: task.type, reportedBy: task.reported_by, auto: true, hours: hoursSql ? setHours : undefined }, req.user?.id);
        res.json({ success: true });
      }
    );

    if (!note) return finish();
    db.run('INSERT INTO task_notes (id, task_id, note) VALUES (?, ?, ?)', [crypto.randomUUID(), id, note], (noteErr) => {
      if (noteErr) console.error('❌ Error adding resolve note:', noteErr);
      finish();
    });
  });
});

// Reapertura desde integraciones (Service Catalog): la misma alerta volvió dentro de las 24 h del
// cierre automático, así que se reabre esa tarea con una nota en vez de crear otra.
app.post('/api/tasks/:id/reopen', authenticateTokenOrApiKey, (req, res) => {
  const { id } = req.params;
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  db.get('SELECT * FROM tasks WHERE id = ?', [id], (err, task) => {
    if (err) return res.status(500).json({ error: 'Database error' });
    if (!task) return res.status(404).json({ error: 'Task not found' });
    if (req.user?.id === 'api-integration' && !String(task.reported_by || '').startsWith('integration:')) {
      return res.status(403).json({ error: 'Only tasks created by an integration can be reopened with the API key' });
    }
    db.run(`UPDATE tasks SET status = 'in_progress', finished = 0, completed_at = NULL WHERE id = ?`, [id], (uErr) => {
      if (uErr) return res.status(500).json({ error: 'Database error reopening task' });
      logActivity('reopened', 'task', id, task.description, { reportedBy: task.reported_by, auto: true }, req.user?.id);
      if (!note) return res.json({ success: true });
      db.run('INSERT INTO task_notes (id, task_id, note) VALUES (?, ?, ?)', [crypto.randomUUID(), id, note], () => res.json({ success: true }));
    });
  });
});

// Unificar tareas de integraciones: la misma alerta se abrió y cerró varias veces (un problema que no
// se terminó de arreglar). Las notas y la descripción de cada tarea "from" pasan como nota a la que
// queda (:id) y las "from" se borran. "hours" se carga en la que queda si no tiene horas.
app.post('/api/tasks/:id/merge', authenticateTokenOrApiKey, async (req, res) => {
  const { id } = req.params;
  const from = Array.isArray(req.body?.from) ? req.body.from.map(String).filter(x => x && x !== id) : [];
  const note = typeof req.body?.note === 'string' ? req.body.note.trim() : '';
  const hours = Number(req.body?.hours);
  if (!from.length) return res.status(400).json({ error: 'from (lista de ids) es obligatorio' });
  const get = (sql, p) => new Promise((ok, ko) => db.get(sql, p, (e, r) => e ? ko(e) : ok(r)));
  const all = (sql, p) => new Promise((ok, ko) => db.all(sql, p, (e, r) => e ? ko(e) : ok(r)));
  const run = (sql, p) => new Promise((ok, ko) => db.run(sql, p, (e) => e ? ko(e) : ok()));
  const isIntegration = (t) => String(t?.reported_by || '').startsWith('integration:');
  try {
    const keep = await get('SELECT * FROM tasks WHERE id = ?', [id]);
    if (!keep) return res.status(404).json({ error: 'Task not found' });
    if (req.user?.id === 'api-integration' && !isIntegration(keep)) {
      return res.status(403).json({ error: 'Only tasks created by an integration can be merged with the API key' });
    }
    const others = await all(`SELECT * FROM tasks WHERE id IN (${from.map(() => '?').join(',')}) ORDER BY date ASC`, from);
    let merged = 0;
    for (const t of others) {
      if (req.user?.id === 'api-integration' && !isIntegration(t)) continue;
      const notes = await all('SELECT note, created_at FROM task_notes WHERE task_id = ? ORDER BY created_at ASC', [t.id]);
      const head = String(t.description || '').split('\n')[0];
      const body = [`Unificada (tarea del ${t.date}): ${head}`, ...notes.map(n => `— ${n.note}`)].join('\n');
      await run('INSERT INTO task_notes (id, task_id, note) VALUES (?, ?, ?)', [crypto.randomUUID(), id, body]);
      await run('DELETE FROM task_notes WHERE task_id = ?', [t.id]);
      await run('DELETE FROM tasks WHERE id = ?', [t.id]);
      logActivity('deleted', 'task', t.id, t.description, { mergedInto: id, auto: true }, req.user?.id);
      merged++;
    }
    if (Number.isFinite(hours) && hours > 0 && hours <= 24 && !(Number(keep.hours) > 0)) {
      await run('UPDATE tasks SET hours = ? WHERE id = ?', [hours, id]);
    }
    if (note) await run('INSERT INTO task_notes (id, task_id, note) VALUES (?, ?, ?)', [crypto.randomUUID(), id, note]);
    res.json({ success: true, merged });
  } catch (e) {
    console.error('❌ Error merging tasks:', e);
    res.status(500).json({ error: 'Database error merging tasks' });
  }
});

app.delete('/api/tasks/:id/notes/:noteId', authenticateToken, (req, res) => {
  db.run(
    'DELETE FROM task_notes WHERE id = ? AND task_id = ?',
    [req.params.noteId, req.params.id],
    (err) => {
      if (err) {
        console.error('❌ Error deleting task note:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ success: true });
    }
  );
});

// Quick Notes - free-text scratchpad, not linked to any client/task/ticket.
// Deliberately minimal (no title, tags, or client): a fast-capture list,
// newest first.
app.get('/api/notes', authenticateToken, (req, res) => {
  db.all('SELECT * FROM notes ORDER BY created_at DESC', (err, rows) => {
    if (err) {
      console.error('❌ Error fetching notes:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    res.json(rows.map((r) => ({ id: r.id, content: r.content, createdAt: r.created_at, updatedAt: r.updated_at })));
  });
});

app.post('/api/notes', authenticateToken, (req, res) => {
  const { content } = req.body;
  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'content is required' });
  }

  const id = crypto.randomUUID();
  db.run(
    'INSERT INTO notes (id, content) VALUES (?, ?)',
    [id, content.trim()],
    (err) => {
      if (err) {
        console.error('❌ Error creating note:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ id, content: content.trim() });
    }
  );
});

app.put('/api/notes/:id', authenticateToken, (req, res) => {
  const { content } = req.body;
  if (!content || !content.trim()) {
    return res.status(400).json({ error: 'content is required' });
  }

  db.run(
    'UPDATE notes SET content = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [content.trim(), req.params.id],
    (err) => {
      if (err) {
        console.error('❌ Error updating note:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ success: true });
    }
  );
});

app.delete('/api/notes/:id', authenticateToken, (req, res) => {
  db.run('DELETE FROM notes WHERE id = ?', [req.params.id], (err) => {
    if (err) {
      console.error('❌ Error deleting note:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    res.json({ success: true });
  });
});

// Close a Problem/Change task: mark it completed, publish it to the external
// portal webhook (if configured) and email the client a summary via Resend
// (if the client has an email on file). Both are best-effort - a failure in
// either doesn't block the close, but is reported back so the admin knows.
app.post('/api/tasks/:id/close', authenticateToken, (req, res) => {
  const { id } = req.params;

  db.get('SELECT * FROM tasks WHERE id = ?', [id], (err, task) => {
    if (err) {
      console.error('❌ Error fetching task to close:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!task) {
      return res.status(404).json({ error: 'Task not found' });
    }
    if (!['problem', 'change'].includes(task.type)) {
      return res.status(400).json({ error: 'Only problem/change tasks can be closed this way' });
    }
    if (task.status === 'completed') {
      return res.status(400).json({ error: 'This task is already closed' });
    }

    db.get('SELECT * FROM clients WHERE id = ?', [task.client_id], (err, client) => {
      if (err) {
        console.error('❌ Error fetching client for task close:', err);
        return res.status(500).json({ error: 'Database error' });
      }

      db.get('SELECT * FROM projects WHERE id = ?', [task.project_id], (err, project) => {
        if (err) {
          console.error('❌ Error fetching project for task close:', err);
          return res.status(500).json({ error: 'Database error' });
        }

        db.all('SELECT * FROM task_notes WHERE task_id = ? ORDER BY created_at ASC', [id], async (err, notes) => {
          if (err) {
            console.error('❌ Error fetching notes for task close:', err);
            return res.status(500).json({ error: 'Database error' });
          }

          const now = new Date().toISOString();

          db.run(
            `UPDATE tasks SET status = 'completed', finished = 1, completed_at = ? WHERE id = ?`,
            [now, id],
            async (updateErr) => {
              if (updateErr) {
                console.error('❌ Error closing task:', updateErr);
                return res.status(500).json({ error: 'Database error closing task' });
              }

              logActivity('completed', 'task', id, task.description, {
                type: task.type,
                reportedBy: task.reported_by
              }, req.user?.id);

              const [webhookResult, emailResult] = await Promise.all([
                publishTaskToExternalPortal(task, client, project, notes, 'closed'),
                sendTaskCloseSummaryEmail(task, client, project, notes)
              ]);

              if (webhookResult.attempted && webhookResult.success) {
                db.run('UPDATE tasks SET published_at = ? WHERE id = ?', [new Date().toISOString(), id]);
              }

              res.json({ success: true, webhook: webhookResult, email: emailResult });
            }
          );
        });
      });
    });
  });
});

app.delete('/api/tasks/:id', authenticateToken, (req, res) => {
  const { id } = req.params;

  // Get task details before deletion
  db.get('SELECT description FROM tasks WHERE id = ?', [id], (err, task) => {
    const taskName = task?.description || 'Unknown Task';

    db.run('DELETE FROM tasks WHERE id = ?', [id], function(err) {
      if (err) {
        return res.status(500).json({ error: 'Database error' });
      }
      // Log activity
      logActivity('deleted', 'task', id, taskName, null, req.user?.id);
      res.json({ success: true });
    });
  });
});

// Recurring Tasks routes
app.get('/api/recurring-tasks', authenticateToken, (req, res) => {
  db.all('SELECT * FROM recurring_tasks ORDER BY next_due ASC', (err, rows) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json(rows);
  });
});

app.post('/api/recurring-tasks', authenticateToken, (req, res) => {
  const {
    id, name, description, type, priority, clientId, projectId,
    dayOfMonth, estimatedHours, estimatedCost, isActive, nextDue, recurringStartDate,
    recurringWeekend, recurringWeekendType, recurringWeekendDay, recurringEndDate,
    frequency, monthOfYear
  } = req.body;

  db.run(
    `INSERT INTO recurring_tasks
    (id, name, description, type, priority, client_id, project_id, day_of_month,
     estimated_hours, estimated_cost, is_active, next_due, recurring_start_date, recurring_weekend,
     recurring_weekend_type, recurring_weekend_day, recurring_end_date, frequency, month_of_year)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, name, description, type, priority, clientId, projectId, dayOfMonth,
     estimatedHours, estimatedCost, isActive ? 1 : 0, nextDue, recurringStartDate, recurringWeekend ? 1 : 0,
     recurringWeekendType, recurringWeekendDay, recurringEndDate, frequency || 'monthly', monthOfYear],
    function(err) {
      if (err) {
        console.error('Error creating recurring task:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ success: true, id });
    }
  );
});

app.put('/api/recurring-tasks/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const {
    name, description, type, priority, clientId, projectId, dayOfMonth,
    estimatedHours, estimatedCost, isActive, lastGenerated, nextDue, recurringStartDate,
    recurringWeekend, recurringWeekendType, recurringWeekendDay, recurringEndDate,
    frequency, monthOfYear
  } = req.body;

  db.run(
    `UPDATE recurring_tasks SET
    name = ?, description = ?, type = ?, priority = ?, client_id = ?,
    project_id = ?, day_of_month = ?, estimated_hours = ?, estimated_cost = ?,
    is_active = ?, last_generated = ?, next_due = ?, recurring_start_date = ?, recurring_weekend = ?,
    recurring_weekend_type = ?, recurring_weekend_day = ?, recurring_end_date = ?,
    frequency = ?, month_of_year = ?
    WHERE id = ?`,
    [name, description, type, priority, clientId, projectId, dayOfMonth,
     estimatedHours, estimatedCost, isActive ? 1 : 0, lastGenerated, nextDue, recurringStartDate,
     recurringWeekend ? 1 : 0, recurringWeekendType, recurringWeekendDay, recurringEndDate,
     frequency || 'monthly', monthOfYear, id],
    function(err) {
      if (err) {
        console.error('Error updating recurring task:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ success: true });
    }
  );
});

app.delete('/api/recurring-tasks/:id', authenticateToken, (req, res) => {
  const { id } = req.params;

  db.run('DELETE FROM recurring_tasks WHERE id = ?', [id], function(err) {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json({ success: true });
  });
});

// Task Templates routes
app.get('/api/task-templates', authenticateToken, (req, res) => {
  db.all('SELECT * FROM task_templates ORDER BY name ASC', (err, rows) => {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json(rows);
  });
});

app.post('/api/task-templates', authenticateToken, (req, res) => {
  const {
    id, name, description, type, priority, clientId, projectId,
    estimatedHours, estimatedCost, tags
  } = req.body;

  db.run(
    `INSERT INTO task_templates
    (id, name, description, type, priority, client_id, project_id,
     estimated_hours, estimated_cost, tags)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, name, description, type, priority, clientId, projectId,
     estimatedHours, estimatedCost, tags],
    function(err) {
      if (err) {
        console.error('Error creating task template:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ success: true, id });
    }
  );
});

app.put('/api/task-templates/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const {
    name, description, type, priority, clientId, projectId,
    estimatedHours, estimatedCost, tags
  } = req.body;

  db.run(
    `UPDATE task_templates SET
    name = ?, description = ?, type = ?, priority = ?, client_id = ?,
    project_id = ?, estimated_hours = ?, estimated_cost = ?, tags = ?
    WHERE id = ?`,
    [name, description, type, priority, clientId, projectId,
     estimatedHours, estimatedCost, tags, id],
    function(err) {
      if (err) {
        console.error('Error updating task template:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json({ success: true });
    }
  );
});

app.delete('/api/task-templates/:id', authenticateToken, (req, res) => {
  const { id } = req.params;

  db.run('DELETE FROM task_templates WHERE id = ?', [id], function(err) {
    if (err) {
      return res.status(500).json({ error: 'Database error' });
    }
    res.json({ success: true });
  });
});

// User routes
app.put('/api/users/:id/password', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { currentPassword, newPassword } = req.body;

  // Verify user is updating their own password or is admin
  if (req.user.id !== id && req.user.role !== 'admin') {
    return res.status(403).json({ error: 'Unauthorized' });
  }

  // Get user from database
  db.get('SELECT * FROM users WHERE id = ?', [id], (err, user) => {
    if (err || !user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Verify current password
    bcrypt.compare(currentPassword, user.password_hash, (err, isValid) => {
      if (err || !isValid) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }

      // Hash new password
      const newPasswordHash = bcrypt.hashSync(newPassword, 10);

      // Update password
      db.run('UPDATE users SET password_hash = ? WHERE id = ?', [newPasswordHash, id], (err) => {
        if (err) {
          console.error('Error updating password:', err);
          return res.status(500).json({ error: 'Database error' });
        }
        res.json({ success: true });
      });
    });
  });
});

// Public endpoint for client reports
// Regenera el token del link del reporte (el link anterior deja de funcionar)
app.post('/api/clients/:id/report-token', authenticateToken, (req, res) => {
  const token = newReportToken();
  db.run('UPDATE clients SET report_token = ? WHERE id = ?', [token, req.params.id], function (err) {
    if (err) return res.status(500).json({ error: 'Database error' });
    if (this.changes === 0) return res.status(404).json({ error: 'Client not found' });
    logActivity('updated', 'client', req.params.id, 'report link', { action: 'report_token_rotated' }, req.user?.id);
    res.json({ reportToken: token });
  });
});

// Horas trabajadas para integraciones (Service Catalog las muestra en el portal del cliente).
// Solo tareas terminadas con horas, sin insumos. GET /api/integrations/hours?from=YYYY-MM-DD&to=YYYY-MM-DD
app.get('/api/integrations/hours', authenticateTokenOrApiKey, (req, res) => {
  const { from, to } = req.query;
  const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
  if (!isDate(from) || !isDate(to) || from > to) {
    return res.status(400).json({ error: 'from y to son obligatorios (YYYY-MM-DD) y from <= to' });
  }
  if ((new Date(to) - new Date(from)) / 86400000 > 400) {
    return res.status(400).json({ error: 'El rango no puede superar 400 días' });
  }
  db.all(
    `SELECT t.id, t.client_id, t.project_id, p.name AS project_name, t.date, t.hours, t.description,
            t.type, t.completed_at, t.client_excluded_at
       FROM tasks t LEFT JOIN projects p ON p.id = t.project_id
      WHERE t.finished = 1 AND t.hours > 0 AND t.type != 'insumos' AND t.date >= ? AND t.date <= ?
      ORDER BY t.date`,
    [from, to],
    (err, rows) => {
      if (err) return res.status(500).json({ error: 'Database error' });
      res.json({
        from, to,
        tasks: (rows || []).map(t => ({
          id: t.id,
          clientId: t.client_id,
          projectId: t.project_id,
          projectName: t.project_name,
          date: t.date,
          hours: t.hours,
          description: t.description,
          type: t.type,
          completedAt: t.completed_at,
          clientExcluded: Boolean(t.client_excluded_at),
        })),
      });
    }
  );
});

app.get('/api/public/client-report/:slug/:year/:month', (req, res) => {
  const { slug, year, month } = req.params;

  console.log('🌐 Public report request:', { slug, year, month });

  db.get('SELECT * FROM clients WHERE slug = ?', [slug], (err, client) => {
    if (err) {
      console.error('Error fetching client:', err);
      return res.status(500).json({ error: 'Database error' });
    }

    if (!client) {
      console.log('❌ Client not found for slug:', slug);
      return res.status(404).json({ error: 'Client not found' });
    }
    const access = reportAccess(client, req.query.k);
    if (!access) {
      return res.status(403).json({ error: 'Este link ya no es válido. Pedí el link actualizado.' });
    }

    const range = reportRange(year, month);
    if (!range) return res.status(400).json({ error: 'Período inválido' });

    const pf = reportProjectFilter(req.query.p);
    db.all(
      `SELECT * FROM tasks
       WHERE client_id = ?
       AND date >= ?
       AND date <= ?
       AND (finished = 1 OR type = 'insumos')${pf.sql}
       ORDER BY date DESC`,
      [client.id, range.from, range.to, ...pf.params],
      (err, tasks) => {
        if (err) {
          console.error('Error fetching tasks:', err);
          return res.status(500).json({ error: 'Database error' });
        }

        db.all(
          'SELECT * FROM projects WHERE client_id = ?',
          [client.id],
          (err, projects) => {
            if (err) {
              console.error('Error fetching projects:', err);
              return res.status(500).json({ error: 'Database error' });
            }

            db.all(
              'SELECT * FROM client_yearly_rates WHERE client_id = ? ORDER BY year DESC',
              [client.id],
              (err, yearlyRates) => {
                if (err) {
                  console.error('Error fetching yearly rates:', err);
                  return res.status(500).json({ error: 'Database error' });
                }

                console.log('✅ Public report data:', {
                  client: client.name,
                  tasks: tasks.length,
                  projects: projects.length
                });

                const clientData = {
                  id: client.id,
                  name: client.name,
                  slug: client.slug,
                  hourlyRate: client.hourly_rate,
                  contactPerson: client.contact_person,
                  // Con un link viejo (sin token) se puede ver, pero no enviar la selección
                  taskSelectionEnabled: Boolean(client.task_selection_enabled) && access === 'token',
                  yearlyRates: (yearlyRates || []).map(r => ({
                    id: r.id,
                    clientId: r.client_id,
                    year: r.year,
                    hourlyRate: r.hourly_rate
                  }))
                };

                // Map tasks to camelCase so frontend fields work correctly
                const mappedTasks = tasks.map(t => ({
                  id: t.id,
                  clientId: t.client_id,
                  projectId: t.project_id,
                  description: t.description,
                  hours: t.hours,
                  cost: t.cost,
                  date: t.date,
                  type: t.type,
                  status: t.status,
                  priority: t.priority,
                  finished: Boolean(t.finished),
                  notes: t.notes,
                  completedAt: t.completed_at,
                  isRecurring: Boolean(t.is_recurring),
                  vendor: t.vendor,
                  approvedBy: t.approved_by,
                  receiptRef: t.receipt_ref,
                  approvalStatus: t.approval_status || 'pending',
                  createdAt: t.created_at,
                  clientSelected: Boolean(t.client_selected_at),
                  clientExcluded: Boolean(t.client_excluded_at)
                }));

                const mappedProjects = projects.map(p => ({
                  id: p.id,
                  clientId: p.client_id,
                  name: p.name,
                  description: p.description,
                  startDate: p.start_date,
                  status: p.status
                }));

                res.json({
                  client: clientData,
                  tasks: mappedTasks,
                  projects: mappedProjects,
                  month: month === 'all' ? 0 : parseInt(month),
                  year: parseInt(year)
                });
              }
            );
          }
        );
      }
    );
  });
});

// Temporary feature: lets a client mark which tasks on their report they're
// claiming (see task_selection_enabled on the client). Only touches that
// client's own tasks within this exact month/year - can't be used to select
// anything else. 403s unless the toggle is on for this client, so it can't
// be hit even by accident for clients it wasn't turned on for.
app.post('/api/public/client-report/:slug/:year/:month/selections', (req, res) => {
  const { slug, year, month } = req.params;
  const { selectedTaskIds } = req.body;

  if (!Array.isArray(selectedTaskIds)) {
    return res.status(400).json({ error: 'selectedTaskIds must be an array' });
  }

  db.get('SELECT * FROM clients WHERE slug = ?', [slug], (err, client) => {
    if (err) {
      console.error('Error fetching client:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!client) {
      return res.status(404).json({ error: 'Client not found' });
    }
    if (!client.task_selection_enabled) {
      return res.status(403).json({ error: 'Task selection is not enabled for this client' });
    }
    if (!reportTokenMatches(client, req.query.k)) {
      return res.status(403).json({ error: 'Este link no permite enviar la selección. Pedí el link actualizado.' });
    }

    const range = reportRange(year, month);
    if (!range) return res.status(400).json({ error: 'Período inválido' });

    const pf = reportProjectFilter(req.query.p);
    db.all(
      `SELECT id FROM tasks WHERE client_id = ? AND date >= ? AND date <= ? AND (finished = 1 OR type = 'insumos')${pf.sql}`,
      [client.id, range.from, range.to, ...pf.params],
      (rowsErr, rows) => {
        if (rowsErr) {
          console.error('Error fetching tasks for selection:', rowsErr);
          return res.status(500).json({ error: 'Database error' });
        }

        const validIds = rows.map((r) => r.id);
        const selectedSet = new Set(selectedTaskIds.filter((id) => validIds.includes(id)));
        const now = new Date().toISOString();

        const updates = validIds.map((id) => new Promise((resolve, reject) => {
          db.run(
            `UPDATE tasks SET client_selected_at = ?, client_excluded_at = ? WHERE id = ?`,
            [selectedSet.has(id) ? now : null, selectedSet.has(id) ? null : now, id],
            (updateErr) => updateErr ? reject(updateErr) : resolve()
          );
        }));

        Promise.all(updates)
          .then(() => {
            const excludedCount = validIds.length - selectedSet.size;
            logActivity('client task selection', 'client', client.id, client.name, { month, year, projects: pf.params.length ? pf.params : undefined, selectedCount: selectedSet.size, excludedCount, totalCount: validIds.length }, 'system');
            res.json({ success: true, selectedCount: selectedSet.size, excludedCount });
          })
          .catch((updateErr) => {
            console.error('Error saving client task selections:', updateErr);
            res.status(500).json({ error: 'Database error' });
          });
      }
    );
  });
});

// Public Status Page - Get monitor statuses from Uptime Kuma
app.get('/api/public/status/:slug', async (req, res) => {
  const { slug } = req.params;

  console.log('🌐 Public status page request:', { slug });

  try {
    // Check if status page is enabled for this slug
    db.get('SELECT * FROM status_pages WHERE slug = ? AND enabled = 1', [slug], async (err, statusPage) => {
      if (err) {
        console.error('Error fetching status page:', err);
        return res.status(500).json({ error: 'Database error' });
      }

      if (!statusPage) {
        console.log('❌ Status page not found or disabled for slug:', slug);
        return res.status(404).json({ error: 'Status page not found' });
      }

      // Get Uptime Kuma monitors
      const monitors = await uptimeKumaService.getMonitors();

      if (!monitors || monitors.length === 0) {
        return res.json({
          organizationName: statusPage.organization_name,
          description: statusPage.description,
          monitors: [],
          overallStatus: 'operational',
          lastUpdated: new Date().toISOString()
        });
      }

      // Transform monitors for public display
      const publicMonitors = monitors.map(monitor => ({
        id: monitor.id,
        name: monitor.name,
        type: monitor.type,
        url: monitor.url,
        hostname: monitor.hostname,
        status: monitor.active === 1 ? 'up' : 'down',
        uptime: calculateUptime(monitor),
        lastCheck: monitor.lastCheck || new Date().toISOString(),
        responseTime: monitor.ping || null,
        tags: monitor.tags || []
      }));

      // Calculate overall status
      const downMonitors = publicMonitors.filter(m => m.status === 'down').length;
      const overallStatus = downMonitors === 0
        ? 'operational'
        : downMonitors < publicMonitors.length
        ? 'degraded'
        : 'outage';

      res.json({
        organizationName: statusPage.organization_name,
        description: statusPage.description,
        monitors: publicMonitors,
        overallStatus,
        lastUpdated: new Date().toISOString()
      });
    });
  } catch (error) {
    console.error('Error generating status page:', error);
    res.status(500).json({ error: 'Failed to generate status page' });
  }
});

// Helper function to calculate uptime percentage
function calculateUptime(monitor) {
  // Calculate based on 30-day uptime if available
  if (monitor.uptime30) {
    return monitor.uptime30 * 100;
  }
  // Default to 100% if no data or monitor is up
  return monitor.active === 1 ? 99.9 : 95.0;
}

// Status of the last automatic (cron) backup, so the admin panel can show
// whether the daily backup is actually running instead of that only being
// visible in container logs.
app.get('/api/backup/status', authenticateToken, (req, res) => {
  const backupDir = process.env.NODE_ENV === 'production' ? '/app/data/backups' : path.join(__dirname, 'backups');
  const statusPath = path.join(backupDir, 'last-status.json');
  try {
    if (!fs.existsSync(statusPath)) {
      return res.json({ status: null });
    }
    const status = JSON.parse(fs.readFileSync(statusPath, 'utf-8'));
    res.json({ status });
  } catch (err) {
    console.error('Error reading backup status:', err);
    res.status(500).json({ error: 'Failed to read backup status', details: err.message });
  }
});

// Backup - Export all data
app.get('/api/backup', authenticateToken, async (req, res) => {
  console.log('📦 Exporting database backup...');
  try {
    const backup = await buildFullBackup(db, req.user?.username);
    console.log('✅ Backup created:', backup.metadata);
    res.json(backup);
  } catch (err) {
    console.error('Error exporting backup:', err);
    res.status(500).json({ error: 'Failed to export backup', details: err.message });
  }
});

// Restore - Import data
app.post('/api/restore', authenticateToken, async (req, res) => {
  // Support both formats: { data: {...} } and the full backup object
  const data = req.body.data || req.body;

  if (!data || !data.clients || !data.projects || !data.tasks) {
    return res.status(400).json({ error: 'Invalid backup format' });
  }

  console.log('📥 Restoring database from backup...');
  try {
    const restored = await restoreFullBackup(db, data);
    console.log('✅ Database restored successfully:', restored);
    res.json({ success: true, restored });
  } catch (err) {
    console.error('Error restoring backup:', err);
    res.status(500).json({ error: 'Failed to restore backup', details: err.message });
  }
});

// Stats summary (used by sidebar info box)
app.get('/api/stats', authenticateToken, (req, res) => {
  db.all(`
    SELECT
      (SELECT COUNT(*) FROM tasks)            AS tasks,
      (SELECT COUNT(*) FROM clients)          AS clients,
      (SELECT COUNT(*) FROM projects)         AS projects,
      (SELECT COUNT(*) FROM recurring_tasks)  AS recurring
  `, (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    const r = rows[0];
    res.json({
      tasks:     r.tasks,
      clients:   r.clients,
      projects:  r.projects,
      recurring: r.recurring,
      total:     r.tasks + r.clients + r.projects + r.recurring
    });
  });
});

// Health check
app.get('/api/health', (req, res) => {
  // Check database connectivity
  db.get('SELECT COUNT(*) as count FROM clients', (err, result) => {
    if (err) {
      console.error('❌ [Health Check] Database error:', err);
      return res.status(500).json({
        status: 'error',
        timestamp: new Date().toISOString(),
        database: 'disconnected',
        error: err.message
      });
    }

    console.log('✅ [Health Check] Database is healthy, clients count:', result.count);
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      database: 'connected',
      dbPath: dbPath,
      clientCount: result.count
    });
  });
});

// Activity Logs API
app.get('/api/activity-logs', authenticateToken, (req, res) => {
  const limit = parseInt(req.query.limit) || 100;
  const offset = parseInt(req.query.offset) || 0;

  db.all(
    `SELECT * FROM activity_logs ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [limit, offset],
    (err, logs) => {
      if (err) {
        console.error('Error fetching activity logs:', err);
        return res.status(500).json({ error: 'Database error' });
      }

      // Parse JSON details
      const parsedLogs = logs.map(log => ({
        ...log,
        details: log.details ? JSON.parse(log.details) : null
      }));

      res.json(parsedLogs);
    }
  );
});

// Billing reports - a snapshot of which tasks were included in a client PDF
// export, so a whole report (sometimes paid months later, in one lump sum)
// can be marked paid in one action. See the billing_reports table comment.
app.get('/api/billing-reports', authenticateToken, (req, res) => {
  db.all(
    `SELECT br.*, c.name as client_name FROM billing_reports br
     LEFT JOIN clients c ON c.id = br.client_id
     ORDER BY br.generated_at DESC`,
    (err, rows) => {
      if (err) {
        console.error('Error fetching billing reports:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json(rows.map(r => ({ ...r, task_ids: JSON.parse(r.task_ids || '[]') })));
    }
  );
});

// Upsert: re-exporting the same client+period while the existing report for
// it is still unpaid updates that report in place, instead of piling up
// duplicates every time a PDF gets re-generated (e.g. after a correction).
// Once a report is paid, a later export for that same period starts a new
// one - the paid record stays untouched as history.
app.post('/api/billing-reports', authenticateToken, async (req, res) => {
  const { clientId, reportNumber, periodLabel, periodStart, periodEnd, taskIds, totalAmount } = req.body;

  if (!clientId || !periodStart || !periodEnd || !Array.isArray(taskIds)) {
    return res.status(400).json({ error: 'clientId, periodStart, periodEnd and taskIds are required' });
  }

  try {
    const existing = await dbAllAsync(
      `SELECT id FROM billing_reports WHERE client_id = ? AND period_start = ? AND period_end = ? AND paid = 0`,
      [clientId, periodStart, periodEnd]
    );

    if (existing.length > 0) {
      const id = existing[0].id;
      await dbRunAsync(
        `UPDATE billing_reports SET report_number = ?, period_label = ?, task_ids = ?, total_amount = ?, generated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [reportNumber || null, periodLabel || null, JSON.stringify(taskIds), totalAmount || 0, id]
      );
      return res.json({ success: true, id, updated: true });
    }

    const id = crypto.randomUUID();
    await dbRunAsync(
      `INSERT INTO billing_reports (id, client_id, report_number, period_label, period_start, period_end, task_ids, total_amount)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, clientId, reportNumber || null, periodLabel || null, periodStart, periodEnd, JSON.stringify(taskIds), totalAmount || 0]
    );
    res.json({ success: true, id, updated: false });
  } catch (err) {
    console.error('Error saving billing report:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Marking paid cascades to every task in the snapshot (billed+paid, only
// filling in timestamps that aren't already set); un-marking only reverts
// paid, since "billed" (it was invoiced) shouldn't un-happen.
app.put('/api/billing-reports/:id', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const { paid } = req.body;

  try {
    const reports = await dbAllAsync('SELECT * FROM billing_reports WHERE id = ?', [id]);
    if (reports.length === 0) {
      return res.status(404).json({ error: 'Billing report not found' });
    }
    const report = reports[0];
    const taskIds = JSON.parse(report.task_ids || '[]');

    await dbRunAsync(
      `UPDATE billing_reports SET paid = ?, paid_at = ? WHERE id = ?`,
      [paid ? 1 : 0, paid ? new Date().toISOString() : null, id]
    );

    if (taskIds.length > 0) {
      const placeholders = taskIds.map(() => '?').join(',');
      if (paid) {
        await dbRunAsync(
          `UPDATE tasks SET billed = 1, billedAt = COALESCE(billedAt, CURRENT_TIMESTAMP), paid = 1, paidAt = CURRENT_TIMESTAMP WHERE id IN (${placeholders})`,
          taskIds
        );
      } else {
        await dbRunAsync(
          `UPDATE tasks SET paid = 0, paidAt = NULL WHERE id IN (${placeholders})`,
          taskIds
        );
      }
    }

    res.json({ success: true });
  } catch (err) {
    console.error('Error updating billing report:', err);
    res.status(500).json({ error: 'Database error' });
  }
});

// Uptime Kuma Integration
const uptimeKumaService = new UptimeKumaService(db);

// Uptime Kuma API endpoints
app.get('/api/uptime-kuma/config', authenticateToken, async (req, res) => {
  try {
    const config = await uptimeKumaService.loadConfig();
    // Don't send password to frontend
    const { password, ...safeConfig } = config;
    res.json(safeConfig);
  } catch (error) {
    console.error('Error loading Uptime Kuma config:', error);
    res.status(500).json({ error: 'Failed to load configuration' });
  }
});

app.post('/api/uptime-kuma/config', authenticateToken, async (req, res) => {
  try {
    const config = req.body;
    await uptimeKumaService.saveConfig(config);

    // Reconnect if configuration changed
    await uptimeKumaService.reconnect();

    res.json({ success: true });
  } catch (error) {
    console.error('Error saving Uptime Kuma config:', error);
    res.status(500).json({ error: 'Failed to save configuration' });
  }
});

app.get('/api/uptime-kuma/status', authenticateToken, (req, res) => {
  const status = uptimeKumaService.getStatus();
  res.json(status);
});

app.post('/api/uptime-kuma/connect', authenticateToken, async (req, res) => {
  try {
    await uptimeKumaService.connect();
    res.json({ success: true });
  } catch (error) {
    console.error('Error connecting to Uptime Kuma:', error);
    res.status(500).json({ error: 'Failed to connect' });
  }
});

app.post('/api/uptime-kuma/disconnect', authenticateToken, (req, res) => {
  uptimeKumaService.disconnect();
  res.json({ success: true });
});

// Inbound webhook - lets Uptime Kuma report a monitor status change over
// plain HTTP and have it create/close an incident task here, without
// needing a live socket.io connection to this server (useful when Kuma
// can't reach this server directly, or as a second path alongside the
// live connection). Payload shape matches Uptime Kuma's built-in
// "Webhook" notification provider exactly: { heartbeat, monitor, msg }.
//
// Uptime Kuma has no built-in request signing, so this is authenticated
// with a shared secret instead: set UPTIME_KUMA_WEBHOOK_SECRET here, and
// in the monitor's Webhook notification, add an "Additional Headers"
// entry of {"Authorization": "Bearer <the same secret>"}.
app.post('/api/webhooks/uptime-kuma', async (req, res) => {
  const secret = process.env.UPTIME_KUMA_WEBHOOK_SECRET;
  if (!secret) {
    console.error('❌ [Uptime Kuma Webhook] UPTIME_KUMA_WEBHOOK_SECRET is not set - rejecting');
    return res.status(503).json({ error: 'Webhook not configured' });
  }
  const providedToken = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '');
  if (providedToken !== secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { heartbeat, monitor } = req.body || {};
  if (!heartbeat || !monitor) {
    return res.status(400).json({ error: 'Missing heartbeat or monitor in payload' });
  }

  // `important` is Uptime Kuma's own marker for "this heartbeat is a status
  // change", not just a routine check-in - acknowledge but skip anything
  // else so Kuma doesn't treat it as a failed delivery and retry.
  if (!heartbeat.important) {
    return res.json({ success: true, skipped: 'not a status change' });
  }

  try {
    const config = await uptimeKumaService.loadConfig();
    const isDown = heartbeat.status === 0;
    const isUp = heartbeat.status === 1;

    let type = null;
    if (isDown && config.createTasksOnDown) {
      if (config.minDowntimeSeconds > 0 && (heartbeat.duration || 0) < config.minDowntimeSeconds) {
        return res.json({ success: true, skipped: 'below minimum downtime' });
      }
      type = 'down';
    } else if (isUp && config.createTasksOnUp) {
      type = 'recovery';
    }

    if (!type) {
      return res.json({ success: true, skipped: 'no task configured for this status' });
    }

    // Prefer a per-monitor mapping (Monitor Integration settings); fall
    // back to the single global auto-assign client/project.
    db.get('SELECT client_id, project_id FROM monitor_mappings WHERE monitor_id = ?', [monitor.id], async (err, mapping) => {
      if (err) {
        console.error('❌ [Uptime Kuma Webhook] Error looking up monitor mapping:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      try {
        const taskId = await uptimeKumaService.createIncidentTask(
          monitor, heartbeat, type,
          mapping?.client_id, mapping?.project_id
        );
        res.json({ success: true, taskId });
      } catch (createErr) {
        console.error('❌ [Uptime Kuma Webhook] Error creating incident task:', createErr);
        res.status(500).json({ error: 'Failed to create incident task' });
      }
    });
  } catch (error) {
    console.error('❌ [Uptime Kuma Webhook] Error processing webhook:', error);
    res.status(500).json({ error: 'Internal error' });
  }
});

// Status Page Management
app.get('/api/status-pages', authenticateToken, (req, res) => {
  db.all('SELECT * FROM status_pages ORDER BY created_at DESC', (err, pages) => {
    if (err) {
      console.error('Error fetching status pages:', err);
      return res.status(500).json({ error: 'Failed to fetch status pages' });
    }
    res.json(pages);
  });
});

app.post('/api/status-pages', authenticateToken, (req, res) => {
  const { slug, organizationName, description, enabled } = req.body;
  const id = `status-${Date.now()}`;

  db.run(
    `INSERT INTO status_pages (id, slug, organization_name, description, enabled)
     VALUES (?, ?, ?, ?, ?)`,
    [id, slug, organizationName, description, enabled ? 1 : 0],
    function(err) {
      if (err) {
        console.error('Error creating status page:', err);

        // Check for unique constraint violation
        if (err.code === 'SQLITE_CONSTRAINT' && err.message.includes('UNIQUE')) {
          return res.status(400).json({ error: 'A status page with this slug already exists' });
        }

        return res.status(500).json({ error: 'Failed to create status page' });
      }

      db.get('SELECT * FROM status_pages WHERE id = ?', [id], (err, page) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to fetch created page' });
        }
        res.json(page);
      });
    }
  );
});

app.put('/api/status-pages/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { slug, organizationName, description, enabled } = req.body;

  db.run(
    `UPDATE status_pages
     SET slug = ?, organization_name = ?, description = ?, enabled = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [slug, organizationName, description, enabled ? 1 : 0, id],
    function(err) {
      if (err) {
        console.error('Error updating status page:', err);
        return res.status(500).json({ error: 'Failed to update status page' });
      }

      db.get('SELECT * FROM status_pages WHERE id = ?', [id], (err, page) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to fetch updated page' });
        }
        res.json(page);
      });
    }
  );
});

app.delete('/api/status-pages/:id', authenticateToken, (req, res) => {
  const { id } = req.params;

  db.run('DELETE FROM status_pages WHERE id = ?', [id], function(err) {
    if (err) {
      console.error('Error deleting status page:', err);
      return res.status(500).json({ error: 'Failed to delete status page' });
    }
    res.json({ success: true });
  });
});

// Monitor Mappings
app.get('/api/monitor-mappings', authenticateToken, (req, res) => {
  db.all('SELECT * FROM monitor_mappings', (err, mappings) => {
    if (err) {
      console.error('Error fetching monitor mappings:', err);
      return res.status(500).json({ error: 'Failed to fetch monitor mappings' });
    }
    res.json(mappings);
  });
});

app.post('/api/monitor-mappings', authenticateToken, (req, res) => {
  const mappings = req.body;

  if (!Array.isArray(mappings)) {
    return res.status(400).json({ error: 'Expected an array of mappings' });
  }

  // Delete all existing mappings and insert new ones
  db.run('DELETE FROM monitor_mappings', (err) => {
    if (err) {
      console.error('Error deleting old mappings:', err);
      return res.status(500).json({ error: 'Failed to clear old mappings' });
    }

    // Insert new mappings
    const stmt = db.prepare(
      `INSERT INTO monitor_mappings (monitor_id, client_id, project_id)
       VALUES (?, ?, ?)`
    );

    let errorOccurred = false;

    mappings.forEach((mapping) => {
      stmt.run(
        mapping.monitor_id,
        mapping.client_id || null,
        mapping.project_id || null,
        (err) => {
          if (err && !errorOccurred) {
            errorOccurred = true;
            console.error('Error inserting mapping:', err);
          }
        }
      );
    });

    stmt.finalize((err) => {
      if (err || errorOccurred) {
        console.error('Error finalizing mappings:', err);
        return res.status(500).json({ error: 'Failed to save mappings' });
      }

      // Return all mappings
      db.all('SELECT * FROM monitor_mappings', (err, allMappings) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to fetch saved mappings' });
        }
        res.json(allMappings);
      });
    });
  });
});

// Company Settings API
app.get('/api/company-settings', authenticateToken, (req, res) => {
  db.get('SELECT * FROM company_settings WHERE id = 1', (err, settings) => {
    if (err) {
      console.error('Error fetching company settings:', err);
      return res.status(500).json({ error: 'Database error' });
    }

    if (!settings) {
      return res.json({
        company_name: 'TaskTracker Pro',
        logo_url: null,
        address: null,
        phone: null,
        email: null,
        website: null,
        tax_id: null,
        pdf_footer_message: 'Thank you for your business!'
      });
    }

    res.json(settings);
  });
});

// The company logo is often an external URL (the Cenas brand asset host,
// or a client's own site). A plain <img> loads that fine cross-origin,
// but embedding it in a PDF requires fetch()-ing the actual bytes, which
// the browser blocks unless the remote host opts in with CORS headers -
// most static asset hosts don't. Proxying it through our own origin
// sidesteps that. Restricted to a fixed host allowlist since this is an
// unauthenticated route (SSRF: don't let it fetch arbitrary URLs).
const LOGO_PROXY_ALLOWED_HOSTS = ['landing.cenas.uy'];
const DEFAULT_LOGO_URL = 'https://landing.cenas.uy/assets/brand/logo-badge-light.png';

app.get('/api/logo-proxy', (req, res) => {
  db.get('SELECT logo_url FROM company_settings WHERE id = 1', async (err, settings) => {
    if (err) {
      console.error('Error fetching company settings for logo proxy:', err);
      return res.status(500).end();
    }

    const logoUrl = settings?.logo_url || DEFAULT_LOGO_URL;
    if (!logoUrl || logoUrl.startsWith('data:')) {
      // Nothing to proxy - the caller already has the bytes inline.
      return res.status(204).end();
    }

    let parsed;
    try {
      parsed = new URL(logoUrl);
    } catch {
      return res.status(400).end();
    }
    if (parsed.protocol !== 'https:' || !LOGO_PROXY_ALLOWED_HOSTS.includes(parsed.hostname)) {
      return res.status(400).end();
    }

    try {
      const upstream = await fetch(parsed.toString(), { signal: AbortSignal.timeout(8000) });
      if (!upstream.ok) return res.status(502).end();

      const contentType = upstream.headers.get('content-type') || '';
      if (!contentType.startsWith('image/')) return res.status(502).end();

      const buffer = Buffer.from(await upstream.arrayBuffer());
      if (buffer.length > 5 * 1024 * 1024) return res.status(502).end();

      res.set('Content-Type', contentType);
      res.set('Cache-Control', 'public, max-age=3600');
      res.send(buffer);
    } catch (fetchErr) {
      console.error('Logo proxy fetch failed:', fetchErr);
      res.status(502).end();
    }
  });
});

app.get('/api/public/company-settings', (req, res) => {
  db.get('SELECT * FROM company_settings WHERE id = 1', (err, settings) => {
    if (err) {
      console.error('Error fetching company settings:', err);
      return res.status(500).json({ error: 'Database error' });
    }

    if (!settings) {
      return res.json({
        company_name: 'TaskTracker Pro',
        logo_url: null,
        address: null,
        phone: null,
        email: null,
        website: null,
        tax_id: null,
        pdf_footer_message: 'Thank you for your business!'
      });
    }

    res.json(settings);
  });
});

app.post('/api/company-settings', authenticateToken, (req, res) => {
  const { company_name, logo_url, address, phone, email, website, tax_id, pdf_footer_message } = req.body;

  db.run(
    `INSERT INTO company_settings (id, company_name, logo_url, address, phone, email, website, tax_id, pdf_footer_message)
     VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       company_name = excluded.company_name,
       logo_url = excluded.logo_url,
       address = excluded.address,
       phone = excluded.phone,
       email = excluded.email,
       website = excluded.website,
       tax_id = excluded.tax_id,
       pdf_footer_message = excluded.pdf_footer_message,
       updated_at = CURRENT_TIMESTAMP`,
    [company_name, logo_url, address, phone, email, website, tax_id, pdf_footer_message],
    function(err) {
      if (err) {
        console.error('Error saving company settings:', err);
        return res.status(500).json({ error: 'Failed to save settings' });
      }

      db.get('SELECT * FROM company_settings WHERE id = 1', (err, settings) => {
        if (err) {
          return res.status(500).json({ error: 'Failed to fetch updated settings' });
        }
        res.json(settings);
      });
    }
  );
});

// Quotes API
app.get('/api/quotes', authenticateToken, (req, res) => {
  db.all(
    `SELECT q.*, c.name as client_name
     FROM quotes q
     LEFT JOIN clients c ON q.client_id = c.id
     ORDER BY q.date DESC`,
    (err, quotes) => {
      if (err) {
        console.error('Error fetching quotes:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json(quotes);
    }
  );
});

app.get('/api/quotes/:id', authenticateToken, (req, res) => {
  const { id } = req.params;

  db.get(
    `SELECT q.*, c.name as client_name
     FROM quotes q
     LEFT JOIN clients c ON q.client_id = c.id
     WHERE q.id = ?`,
    [id],
    (err, quote) => {
      if (err) {
        console.error('Error fetching quote:', err);
        return res.status(500).json({ error: 'Database error' });
      }

      if (!quote) {
        return res.status(404).json({ error: 'Quote not found' });
      }

      db.all(
        'SELECT * FROM quote_items WHERE quote_id = ? ORDER BY sort_order',
        [id],
        (err, items) => {
          if (err) {
            console.error('Error fetching quote items:', err);
            return res.status(500).json({ error: 'Database error' });
          }

          // Map database fields to frontend expectations
          const lineItems = items.map(item => ({
            id: item.id,
            description: item.description,
            quantity: item.quantity,
            unit_price: item.unit_price,
            total: item.amount // Map 'amount' to 'total'
          }));

          res.json({ ...quote, line_items: lineItems });
        }
      );
    }
  );
});

app.post('/api/quotes', authenticateToken, (req, res) => {
  const { client_id, title, date, expiry_date, notes, terms, tax_rate, items, quote_type } = req.body;
  const id = `quote-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  const quoteNumber = `QT-${Date.now().toString().slice(-6)}`;

  let subtotal = 0;
  items.forEach((item) => {
    subtotal += item.quantity * item.unit_price;
  });

  const taxAmount = subtotal * (tax_rate / 100);
  const total = subtotal + taxAmount;

  db.run(
    `INSERT INTO quotes
     (id, quote_number, client_id, title, date, expiry_date, notes, terms,
      subtotal, tax_rate, tax_amount, total, status, quote_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?)`,
    [id, quoteNumber, client_id, title, date, expiry_date, notes, terms,
     subtotal, tax_rate, taxAmount, total, quote_type || 'standard'],
    function(err) {
      if (err) {
        console.error('Error creating quote:', err);
        return res.status(500).json({ error: 'Failed to create quote' });
      }

      const stmt = db.prepare(
        `INSERT INTO quote_items (id, quote_id, description, quantity, unit_price, amount, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );

      items.forEach((item, index) => {
        const itemId = `item-${Date.now()}-${index}`;
        const amount = item.quantity * item.unit_price;
        stmt.run(itemId, id, item.description, item.quantity, item.unit_price, amount, index);
      });

      stmt.finalize((err) => {
        if (err) {
          console.error('Error adding quote items:', err);
          return res.status(500).json({ error: 'Failed to add items' });
        }

        res.json({ id, quote_number: quoteNumber });
      });
    }
  );
});

app.put('/api/quotes/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { client_id, title, date, expiry_date, notes, terms, tax_rate, items, status, quote_type } = req.body;

  let subtotal = 0;
  items.forEach((item) => {
    subtotal += item.quantity * item.unit_price;
  });

  const taxAmount = subtotal * (tax_rate / 100);
  const total = subtotal + taxAmount;

  db.run(
    `UPDATE quotes SET
       client_id = ?, title = ?, date = ?, expiry_date = ?, notes = ?, terms = ?,
       subtotal = ?, tax_rate = ?, tax_amount = ?, total = ?, status = ?, quote_type = ?,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [client_id, title, date, expiry_date, notes, terms,
     subtotal, tax_rate, taxAmount, total, status, quote_type || 'standard', id],
    function(err) {
      if (err) {
        console.error('Error updating quote:', err);
        return res.status(500).json({ error: 'Failed to update quote' });
      }

      db.run('DELETE FROM quote_items WHERE quote_id = ?', [id], (err) => {
        if (err) {
          console.error('Error deleting old items:', err);
          return res.status(500).json({ error: 'Failed to update items' });
        }

        const stmt = db.prepare(
          `INSERT INTO quote_items (id, quote_id, description, quantity, unit_price, amount, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        );

        items.forEach((item, index) => {
          const itemId = item.id || `item-${Date.now()}-${index}`;
          const amount = item.quantity * item.unit_price;
          stmt.run(itemId, id, item.description, item.quantity, item.unit_price, amount, index);
        });

        stmt.finalize((err) => {
          if (err) {
            console.error('Error updating quote items:', err);
            return res.status(500).json({ error: 'Failed to update items' });
          }

          res.json({ success: true });
        });
      });
    }
  );
});

app.delete('/api/quotes/:id', authenticateToken, (req, res) => {
  const { id } = req.params;

  db.run('DELETE FROM quotes WHERE id = ?', [id], function(err) {
    if (err) {
      console.error('Error deleting quote:', err);
      return res.status(500).json({ error: 'Failed to delete quote' });
    }

    res.json({ success: true });
  });
});

// Monitor Feeds
app.get('/api/monitor-feeds', authenticateToken, (req, res) => {
  db.all('SELECT * FROM monitor_feeds ORDER BY created_at DESC', (err, rows) => {
    if (err) {
      console.error('Error fetching monitor feeds:', err);
      return res.status(500).json({ error: 'Failed to fetch monitor feeds' });
    }
    res.json(rows.map(row => ({
      id: row.id,
      name: row.name,
      url: row.url,
      clientId: row.client_id,
      projectId: row.project_id,
      enabled: row.enabled === 1,
      lastChecked: row.last_checked,
      createdAt: row.created_at
    })));
  });
});

app.post('/api/monitor-feeds', authenticateToken, (req, res) => {
  const { name, url, clientId, projectId, enabled } = req.body;
  const id = `feed-${Date.now()}`;
  const createdAt = new Date().toISOString();

  db.run(
    `INSERT INTO monitor_feeds (id, name, url, client_id, project_id, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, name, url, clientId || null, projectId || null, enabled ? 1 : 0, createdAt],
    function(err) {
      if (err) {
        console.error('Error creating monitor feed:', err);
        return res.status(500).json({ error: 'Failed to create monitor feed' });
      }
      res.json({ id, name, url, clientId, projectId, enabled, createdAt });
    }
  );
});

app.put('/api/monitor-feeds/:id', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { name, url, clientId, projectId, enabled } = req.body;

  db.run(
    `UPDATE monitor_feeds
     SET name = ?, url = ?, client_id = ?, project_id = ?, enabled = ?
     WHERE id = ?`,
    [name, url, clientId || null, projectId || null, enabled ? 1 : 0, id],
    function(err) {
      if (err) {
        console.error('Error updating monitor feed:', err);
        return res.status(500).json({ error: 'Failed to update monitor feed' });
      }
      res.json({ success: true });
    }
  );
});

app.delete('/api/monitor-feeds/:id', authenticateToken, (req, res) => {
  const { id } = req.params;

  db.run('DELETE FROM monitor_feeds WHERE id = ?', [id], function(err) {
    if (err) {
      console.error('Error deleting monitor feed:', err);
      return res.status(500).json({ error: 'Failed to delete monitor feed' });
    }
    res.json({ success: true });
  });
});

// Proxy endpoint to bypass CORS for external monitor feeds
app.get('/api/monitor-proxy', authenticateToken, async (req, res) => {
  const { url } = req.query;

  if (!url) {
    return res.status(400).json({ error: 'URL parameter is required' });
  }

  try {
    const response = await fetch(url);

    if (!response.ok) {
      return res.status(response.status).json({
        error: `Failed to fetch from ${url}: ${response.statusText}`
      });
    }

    const data = await response.json();
    res.json(data);
  } catch (error) {
    console.error('Monitor proxy error:', error);
    res.status(500).json({
      error: 'Failed to fetch monitor data',
      details: error.message
    });
  }
});

// ============================================================
// Onboarding / Offboarding requests (Altas y Bajas de Personal)
// ============================================================

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[char]));

const normalizeExtraServices = (extraServices) => {
  if (Array.isArray(extraServices)) {
    return extraServices.map((s) => String(s).trim()).filter(Boolean);
  }
  if (typeof extraServices === 'string') {
    return extraServices.split(/\r?\n|,/).map((s) => s.trim()).filter(Boolean);
  }
  return [];
};

const normalizeEmailList = (emails) => {
  const list = Array.isArray(emails)
    ? emails
    : (typeof emails === 'string' ? emails.split(/\r?\n|,/) : []);
  return list.map((e) => String(e).trim()).filter((e) => e.includes('@'));
};

const parseJsonArray = (value) => {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const publicAppUrl = (process.env.PUBLIC_APP_URL || 'https://clientes.cenas-support.com').replace(/\/$/, '');
const onboardingFormUrl = `${publicAppUrl}/onboarding`;
const logoUrl = `${publicAppUrl}/logo%20-%20Copy.png`;

// Brand Dark accent bar up top + logo underneath - keeps the header on-brand
// without requiring a light/reversed logo variant for a dark background.
const emailHeader = () => `
  <div style="height: 6px; background-color: #0B192C; border-radius: 3px; margin-bottom: 24px;"></div>
  <div style="text-align: center; margin-bottom: 24px;">
    <img src="${logoUrl}" alt="TaskTracker Pro" style="height: 40px; width: auto;" />
  </div>
`;

const emailFooter = () => `
  <div style="margin-top: 32px; padding-top: 16px; border-top: 1px solid #e5e7eb;">
    <p style="color: #6b7280; font-size: 12px; margin: 0 0 6px;">
      ¿Necesitás gestionar otra alta o baja? Podés hacerlo acá:
      <a href="${onboardingFormUrl}" style="color: #06B6D4;">${onboardingFormUrl}</a>
    </p>
    <p style="color: #6b7280; font-size: 12px; margin: 0;">Correo generado por TaskTracker Pro, by Cenas Support.</p>
  </div>
`;

// alta -> onboarding@<domain>, baja -> offboarding@<domain>, domain taken from RESEND_FROM_EMAIL
const getFromAddressForType = (type) => {
  const configured = process.env.RESEND_FROM_EMAIL || 'onboarding@tasktracker.pro';
  const atIndex = configured.indexOf('@');
  const domain = atIndex !== -1 ? configured.slice(atIndex + 1) : 'tasktracker.pro';
  return `${type === 'baja' ? 'offboarding' : 'onboarding'}@${domain}`;
};

const adminNotificationEmail = process.env.ADMIN_NOTIFICATION_EMAIL || null;

// Where replies to any outgoing email (onboarding, offboarding, task close
// summaries, stale-request reminders) should land - independent of the bcc
// address above, since that's often a shared inbox rather than a person.
const emailReplyTo = process.env.EMAIL_REPLY_TO || 'mathias@cenas.uy';

// Public: acknowledge that a request was received, before it's processed
const sendOnboardingReceivedEmail = async (request) => {
  if (!resend) return;

  const typeLabel = request.type === 'alta' ? 'Alta' : 'Baja';
  const html = `
    <div style="font-family: Arial, Helvetica, sans-serif; max-width: 560px; margin: 0 auto; color: #1f2937;">
      ${emailHeader()}
      <h2 style="color: #0B192C;">Recibimos tu solicitud</h2>
      <p>Hola,</p>
      <p>Confirmamos que recibimos tu solicitud de <strong>${escapeHtml(typeLabel.toLowerCase())}</strong> de
        <strong>${escapeHtml(request.employeeName)}</strong>. Va a ser procesada a la brevedad y te vamos a
        avisar por este mismo medio apenas quede finalizada.</p>
      ${emailFooter()}
    </div>
  `;

  const fromAddress = getFromAddressForType(request.type);
  console.log(`📧 [Onboarding] Sending "received" acknowledgment to ${request.managerEmail}${adminNotificationEmail ? ` (bcc: ${adminNotificationEmail})` : ''}...`);

  try {
    const { data, error } = await resend.emails.send({
      from: fromAddress,
      to: request.managerEmail,
      ...(adminNotificationEmail ? { bcc: adminNotificationEmail } : {}),
      reply_to: emailReplyTo,
      subject: `Recibimos tu solicitud de ${typeLabel.toLowerCase()} de ${request.employeeName}`,
      html
    });

    if (error) {
      console.error('❌ [Onboarding] Resend rejected the acknowledgment email:', error);
      return;
    }

    console.log(`✅ [Onboarding] Acknowledgment email sent to ${request.managerEmail} (id: ${data?.id})`);
  } catch (error) {
    console.error('❌ [Onboarding] Error sending acknowledgment email:', error);
  }
};

const sendOnboardingConfirmationEmail = async (request, extraServices, ccEmails = []) => {
  if (!resend) return { success: false, error: 'Resend is not configured' };

  const typeLabel = request.type === 'alta' ? 'Alta' : 'Baja';
  const originalDetailsRows = [
    ['Puesto', request.role],
    ['Fecha de efectividad', request.effective_date],
  ].filter(([, value]) => value);

  const html = `
    <div style="font-family: Arial, Helvetica, sans-serif; max-width: 560px; margin: 0 auto; color: #1f2937;">
      ${emailHeader()}
      <h2 style="color: #0B192C;">Proceso de ${escapeHtml(typeLabel)} finalizado</h2>
      <p>Hola,</p>
      <p>Te confirmamos que el proceso de <strong>${escapeHtml(typeLabel.toLowerCase())}</strong> de
        <strong>${escapeHtml(request.employee_name)}</strong> ha finalizado correctamente.</p>

      ${originalDetailsRows.length > 0 ? `
        <h3 style="color: #0B192C; margin-top: 24px;">Detalles de la solicitud</h3>
        <table style="width: 100%; border-collapse: collapse;">
          ${originalDetailsRows.map(([label, value]) => `
            <tr>
              <td style="padding: 4px 8px; color: #6b7280; font-size: 13px;">${escapeHtml(label)}</td>
              <td style="padding: 4px 8px; font-size: 13px;">${escapeHtml(value)}</td>
            </tr>
          `).join('')}
        </table>
      ` : ''}

      ${request.details ? `
        <h3 style="color: #0B192C; margin-top: 24px;">Notas originales</h3>
        <p style="background: #f9fafb; border-radius: 8px; padding: 12px; font-size: 13px; white-space: pre-wrap;">${escapeHtml(request.details)}</p>
      ` : ''}

      <h3 style="color: #0B192C; margin-top: 24px;">Accesos y servicios configurados</h3>
      ${extraServices.length > 0 ? `
        <ul style="padding-left: 20px;">
          ${extraServices.map((service) => `<li style="margin-bottom: 4px;">${escapeHtml(service)}</li>`).join('')}
        </ul>
      ` : '<p style="color: #6b7280; font-size: 13px;">No se configuraron accesos o servicios adicionales.</p>'}

      ${emailFooter()}
    </div>
  `;

  const fromAddress = getFromAddressForType(request.type);
  console.log(`📧 [Onboarding] Sending confirmation email to ${request.manager_email}${ccEmails.length ? ` (cc: ${ccEmails.join(', ')})` : ''} (from ${fromAddress})...`);

  try {
    const { data, error } = await resend.emails.send({
      from: fromAddress,
      to: request.manager_email,
      ...(ccEmails.length > 0 ? { cc: ccEmails } : {}),
      ...(adminNotificationEmail ? { bcc: adminNotificationEmail } : {}),
      reply_to: emailReplyTo,
      subject: `${typeLabel} de ${request.employee_name} - Proceso finalizado`,
      html
    });

    if (error) {
      console.error('❌ [Onboarding] Resend rejected the email:', error);
      return { success: false, error };
    }

    console.log(`✅ [Onboarding] Confirmation email sent to ${request.manager_email} (id: ${data?.id})`);
    return { success: true, id: data?.id };
  } catch (error) {
    console.error('❌ [Onboarding] Error sending confirmation email:', error);
    return { success: false, error };
  }
};

// Public: managers submit an onboarding/offboarding request - no auth required.
// Rate limited per IP since this endpoint is unauthenticated and each
// submission sends real emails (to the manager, cc'd/bcc'd to the team).
const onboardingRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Demasiadas solicitudes desde esta conexión. Por favor intentá nuevamente en unos minutos.' }
});

const ONBOARDING_MIN_SUBMIT_MS = 2000;

app.post('/api/public/onboarding', onboardingRateLimiter, (req, res) => {
  const { managerEmail, type, employeeName, role, effectiveDate, details, accessTypes, website, formLoadedAt } = req.body;

  // Honeypot + time-trap: bots either fill the hidden "website" field or submit
  // faster than a human could fill the form. Pretend success without persisting
  // anything, so scripted spam doesn't learn to adapt.
  const elapsedMs = Date.now() - Number(formLoadedAt);
  if (website || !Number.isFinite(elapsedMs) || elapsedMs < ONBOARDING_MIN_SUBMIT_MS) {
    console.warn('⚠️  Blocked likely spam onboarding submission', { ip: req.ip, honeypot: Boolean(website), elapsedMs });
    return res.json({ success: true, id: 0 });
  }

  if (!managerEmail || !type || !employeeName) {
    return res.status(400).json({ error: 'managerEmail, type and employeeName are required' });
  }
  if (!['alta', 'baja'].includes(type)) {
    return res.status(400).json({ error: "type must be 'alta' or 'baja'" });
  }

  const accessTypesList = normalizeExtraServices(accessTypes);

  db.run(
    `INSERT INTO onboarding_requests (manager_email, type, employee_name, role, effective_date, details, access_types)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [managerEmail, type, employeeName, role || null, effectiveDate || null, details || null,
     accessTypesList.length > 0 ? JSON.stringify(accessTypesList) : null],
    function (err) {
      if (err) {
        console.error('❌ Error creating onboarding request:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      sendOnboardingReceivedEmail({ managerEmail, type, employeeName });
      res.json({ success: true, id: this.lastID });
    }
  );
});

// Admin: list all onboarding/offboarding requests (pending and completed), newest first
app.get('/api/admin/onboarding', authenticateToken, (req, res) => {
  db.all(
    `SELECT * FROM onboarding_requests ORDER BY created_at DESC`,
    (err, rows) => {
      if (err) {
        console.error('❌ Error fetching onboarding requests:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json(rows);
    }
  );
});

// Admin: discard a request without processing it (e.g. spam, duplicate, mistaken submission)
app.delete('/api/admin/onboarding/:id', authenticateToken, (req, res) => {
  const { id } = req.params;

  db.get('SELECT id FROM onboarding_requests WHERE id = ?', [id], (err, request) => {
    if (err) {
      console.error('❌ Error fetching onboarding request:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!request) {
      return res.status(404).json({ error: 'Onboarding request not found' });
    }

    db.run('DELETE FROM onboarding_updates WHERE onboarding_request_id = ?', [id], (updatesErr) => {
      if (updatesErr) {
        console.error('❌ Error deleting onboarding updates:', updatesErr);
        return res.status(500).json({ error: 'Database error' });
      }
      db.run('DELETE FROM onboarding_requests WHERE id = ?', [id], (deleteErr) => {
        if (deleteErr) {
          console.error('❌ Error deleting onboarding request:', deleteErr);
          return res.status(500).json({ error: 'Database error' });
        }
        res.json({ success: true });
      });
    });
  });
});

// Admin: confirm a request - creates the billable task and emails the manager
app.post('/api/admin/onboarding/:id/confirm', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { client_id, project_id, extra_services, cc } = req.body;

  if (!client_id || !project_id) {
    return res.status(400).json({ error: 'client_id and project_id are required' });
  }

  const extraServices = normalizeExtraServices(extra_services);
  const ccEmails = normalizeEmailList(cc);

  db.get('SELECT * FROM onboarding_requests WHERE id = ?', [id], (err, request) => {
    if (err) {
      console.error('❌ Error fetching onboarding request:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!request) {
      return res.status(404).json({ error: 'Onboarding request not found' });
    }
    if (request.status === 'completed') {
      return res.status(400).json({ error: 'This request was already completed' });
    }

    const typeLabel = request.type === 'alta' ? 'Alta' : 'Baja';
    const title = `[${typeLabel}] - ${request.employee_name}`;
    const description = [
      title,
      `Solicitado por: ${request.manager_email}`,
      `Puesto: ${request.role || '-'}`,
      `Fecha de efectividad: ${request.effective_date || '-'}`,
      `Detalles originales: ${request.details || '-'}`,
      extraServices.length > 0
        ? `Servicios extra configurados:\n${extraServices.map((s) => `- ${s}`).join('\n')}`
        : 'Servicios extra configurados: ninguno'
    ].join('\n');

    const taskId = crypto.randomUUID();
    const today = new Date().toISOString().split('T')[0];

    db.run(
      `INSERT INTO tasks (id, client_id, project_id, description, date, type, status, priority)
       VALUES (?, ?, ?, ?, ?, 'request', 'in_progress', 'medium')`,
      [taskId, client_id, project_id, description, today],
      function (taskErr) {
        if (taskErr) {
          console.error('❌ Error creating onboarding task:', taskErr);
          return res.status(500).json({ error: 'Database error creating task' });
        }

        db.run(
          `UPDATE onboarding_requests
           SET status = 'completed', client_id = ?, project_id = ?, task_id = ?, extra_services = ?, cc_emails = ?
           WHERE id = ?`,
          [client_id, project_id, taskId, JSON.stringify(extraServices), JSON.stringify(ccEmails), id],
          (updateErr) => {
            if (updateErr) {
              console.error('❌ Error updating onboarding request:', updateErr);
              return res.status(500).json({ error: 'Database error updating request' });
            }

            logActivity('created', 'task', taskId, title, {
              source: 'onboarding',
              onboardingRequestId: id,
              extraServices
            }, req.user?.id);

            sendOnboardingConfirmationEmail(request, extraServices, ccEmails);

            res.json({ success: true, taskId });
          }
        );
      }
    );
  });
});

// Admin: resend the confirmation email for an already-completed request
app.post('/api/admin/onboarding/:id/resend', authenticateToken, async (req, res) => {
  const { id } = req.params;

  db.get('SELECT * FROM onboarding_requests WHERE id = ?', [id], async (err, request) => {
    if (err) {
      console.error('❌ Error fetching onboarding request:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!request) {
      return res.status(404).json({ error: 'Onboarding request not found' });
    }
    if (request.status !== 'completed') {
      return res.status(400).json({ error: 'This request has not been processed yet' });
    }
    if (!resend) {
      return res.status(400).json({ error: 'RESEND_API_KEY is not configured on the server' });
    }

    const extraServices = parseJsonArray(request.extra_services);
    const ccEmails = parseJsonArray(request.cc_emails);

    const result = await sendOnboardingConfirmationEmail(request, extraServices, ccEmails);
    if (!result?.success) {
      return res.status(502).json({ error: 'Resend rejected the email', details: result?.error });
    }

    res.json({ success: true });
  });
});

// Send a progress-update email to the requester while a request is still
// being worked on (some offboardings happen in stages - revoke mail today,
// VPN tomorrow, etc.) and log it so there's a record of what was sent when.
const sendOnboardingUpdateEmail = async (request, headline, bodyHtml, extraCc = []) => {
  if (!resend) return { success: false, error: 'Resend is not configured' };

  const typeLabel = request.type === 'alta' ? 'Alta' : 'Baja';
  const ccEmails = Array.from(new Set(normalizeEmailList([...parseJsonArray(request.cc_emails), ...extraCc])));

  const html = `
    <div style="font-family: Arial, Helvetica, sans-serif; max-width: 560px; margin: 0 auto; color: #1f2937;">
      ${emailHeader()}
      <h2 style="color: #0B192C;">Actualización de tu ${escapeHtml(typeLabel.toLowerCase())}</h2>
      <p>Hola,</p>
      <p>Te compartimos una actualización sobre el proceso de <strong>${escapeHtml(typeLabel.toLowerCase())}</strong> de
        <strong>${escapeHtml(request.employee_name)}</strong>:</p>
      <p style="background: #f9fafb; border-radius: 8px; padding: 12px; font-size: 13px;">${bodyHtml}</p>
      ${emailFooter()}
    </div>
  `;

  const fromAddress = getFromAddressForType(request.type);

  try {
    const { data, error } = await resend.emails.send({
      from: fromAddress,
      to: request.manager_email,
      ...(ccEmails.length > 0 ? { cc: ccEmails } : {}),
      ...(adminNotificationEmail ? { bcc: adminNotificationEmail } : {}),
      reply_to: emailReplyTo,
      subject: `${headline} - ${request.employee_name}`,
      html
    });

    if (error) {
      console.error('❌ [Onboarding] Resend rejected the update email:', error);
      return { success: false, error };
    }

    console.log(`✅ [Onboarding] Update email sent to ${request.manager_email} (id: ${data?.id})`);
    return { success: true, id: data?.id };
  } catch (error) {
    console.error('❌ [Onboarding] Error sending update email:', error);
    return { success: false, error };
  }
};

// Admin: mark a single access-type checklist item as done/not done. Marking
// one done fires an auto-email to the requester and logs it; un-marking
// (fixing a mistaken click) is silent - no email, no log entry.
app.put('/api/admin/onboarding/:id/access-types', authenticateToken, (req, res) => {
  const { id } = req.params;
  const { accessType, done } = req.body;

  if (!accessType) {
    return res.status(400).json({ error: 'accessType is required' });
  }

  db.get('SELECT * FROM onboarding_requests WHERE id = ?', [id], async (err, request) => {
    if (err) {
      console.error('❌ Error fetching onboarding request:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!request) {
      return res.status(404).json({ error: 'Onboarding request not found' });
    }

    const accessTypesDone = { ...(JSON.parse(request.access_types_done || '{}')) };
    const alreadyDone = Boolean(accessTypesDone[accessType]);

    if (done) {
      accessTypesDone[accessType] = new Date().toISOString();
    } else {
      delete accessTypesDone[accessType];
    }

    db.run(
      'UPDATE onboarding_requests SET access_types_done = ? WHERE id = ?',
      [JSON.stringify(accessTypesDone), id],
      async (updateErr) => {
        if (updateErr) {
          console.error('❌ Error updating access-types checklist:', updateErr);
          return res.status(500).json({ error: 'Database error' });
        }

        if (done && !alreadyDone) {
          const typeLabel = request.type === 'alta' ? 'alta' : 'baja';
          const emailResult = await sendOnboardingUpdateEmail(
            request,
            `Completado: ${accessType}`,
            `Ya completamos <strong>${escapeHtml(accessType)}</strong> como parte del proceso de ${escapeHtml(typeLabel)} de ${escapeHtml(request.employee_name)}.`
          );

          // Only log it as an "update sent" if the email actually went out -
          // otherwise the history would claim the client was notified when
          // they weren't. The checkbox state itself is saved either way.
          if (emailResult?.success) {
            db.run(
              `INSERT INTO onboarding_updates (id, onboarding_request_id, kind, message) VALUES (?, ?, 'checklist', ?)`,
              [crypto.randomUUID(), id, `Completado: ${accessType}`],
              (noteErr) => {
                if (noteErr) console.error('❌ Error logging checklist update:', noteErr);
              }
            );
          }

          return res.json({ success: true, accessTypesDone, emailSent: Boolean(emailResult?.success) });
        }

        res.json({ success: true, accessTypesDone, emailSent: false });
      }
    );
  });
});

// Admin: send a free-text progress update email for anything outside the checklist
app.post('/api/admin/onboarding/:id/update', authenticateToken, async (req, res) => {
  const { id } = req.params;
  const { message, cc } = req.body;

  if (!message || !message.trim()) {
    return res.status(400).json({ error: 'message is required' });
  }

  const extraCc = normalizeEmailList(cc);

  db.get('SELECT * FROM onboarding_requests WHERE id = ?', [id], async (err, request) => {
    if (err) {
      console.error('❌ Error fetching onboarding request:', err);
      return res.status(500).json({ error: 'Database error' });
    }
    if (!request) {
      return res.status(404).json({ error: 'Onboarding request not found' });
    }
    if (!resend) {
      return res.status(400).json({ error: 'RESEND_API_KEY is not configured on the server' });
    }

    const trimmedMessage = message.trim();
    const result = await sendOnboardingUpdateEmail(
      request,
      'Actualización',
      escapeHtml(trimmedMessage).replace(/\n/g, '<br/>'),
      extraCc
    );

    if (!result?.success) {
      return res.status(502).json({ error: 'Resend rejected the email', details: result?.error });
    }

    // Any new CC addresses stick to the request, so later updates (including
    // the automatic checklist emails) keep including them without having to
    // retype them every time.
    if (extraCc.length > 0) {
      const mergedCc = Array.from(new Set([...parseJsonArray(request.cc_emails), ...extraCc]));
      db.run(
        'UPDATE onboarding_requests SET cc_emails = ? WHERE id = ?',
        [JSON.stringify(mergedCc), id],
        (ccErr) => {
          if (ccErr) console.error('❌ Error persisting cc_emails:', ccErr);
        }
      );
    }

    db.run(
      `INSERT INTO onboarding_updates (id, onboarding_request_id, kind, message) VALUES (?, ?, 'note', ?)`,
      [crypto.randomUUID(), id, trimmedMessage],
      (noteErr) => {
        if (noteErr) console.error('❌ Error logging update note:', noteErr);
      }
    );

    res.json({ success: true });
  });
});

// Admin: history of update emails sent for a request (checklist + free-text)
app.get('/api/admin/onboarding/:id/updates', authenticateToken, (req, res) => {
  db.all(
    'SELECT * FROM onboarding_updates WHERE onboarding_request_id = ? ORDER BY created_at ASC',
    [req.params.id],
    (err, rows) => {
      if (err) {
        console.error('❌ Error fetching onboarding updates:', err);
        return res.status(500).json({ error: 'Database error' });
      }
      res.json(rows.map((r) => ({
        id: r.id,
        onboardingRequestId: r.onboarding_request_id,
        kind: r.kind,
        message: r.message,
        createdAt: r.created_at
      })));
    }
  );
});

// Periodically remind the team about onboarding/offboarding requests that
// have been pending for too long. One reminder per request (tracked via
// reminder_sent_at) so an unprocessed request doesn't spam the team on
// every check. No-op if Resend or ADMIN_NOTIFICATION_EMAIL isn't configured.
const ONBOARDING_STALE_DAYS = parseInt(process.env.ONBOARDING_STALE_DAYS || '2', 10);
const ONBOARDING_STALE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000; // every 6 hours

const checkStaleOnboardingRequests = () => {
  if (!resend || !adminNotificationEmail) return;

  db.all(
    `SELECT * FROM onboarding_requests
     WHERE status = 'pending' AND reminder_sent_at IS NULL
     AND datetime(created_at) <= datetime('now', ?)`,
    [`-${ONBOARDING_STALE_DAYS} days`],
    async (err, rows) => {
      if (err) {
        console.error('❌ [Onboarding] Error checking stale requests:', err);
        return;
      }
      if (!rows || rows.length === 0) return;

      const html = `
        <div style="font-family: Arial, Helvetica, sans-serif; max-width: 560px; margin: 0 auto; color: #1f2937;">
          ${emailHeader()}
          <h2 style="color: #0B192C;">Solicitudes pendientes hace más de ${ONBOARDING_STALE_DAYS} día(s)</h2>
          <p>Estas solicitudes de alta/baja todavía no fueron procesadas en el panel:</p>
          <ul style="padding-left: 20px;">
            ${rows.map((r) => `
              <li style="margin-bottom: 8px;">
                <strong>${escapeHtml(r.type === 'alta' ? 'Alta' : 'Baja')}</strong> - ${escapeHtml(r.employee_name)}
                <br /><span style="color: #6b7280; font-size: 13px;">
                  Solicitado por ${escapeHtml(r.manager_email)} el ${escapeHtml(r.created_at)}
                </span>
              </li>
            `).join('')}
          </ul>
          ${emailFooter()}
        </div>
      `;

      try {
        const { data, error } = await resend.emails.send({
          from: getFromAddressForType('alta'),
          to: adminNotificationEmail,
          reply_to: emailReplyTo,
          subject: `${rows.length} solicitud(es) de alta/baja pendiente(s) hace más de ${ONBOARDING_STALE_DAYS} día(s)`,
          html
        });

        if (error) {
          console.error('❌ [Onboarding] Resend rejected the stale-request reminder:', error);
          return;
        }

        console.log(`✅ [Onboarding] Stale-request reminder sent for ${rows.length} request(s) (id: ${data?.id})`);

        const ids = rows.map((r) => r.id);
        db.run(
          `UPDATE onboarding_requests SET reminder_sent_at = CURRENT_TIMESTAMP WHERE id IN (${ids.map(() => '?').join(',')})`,
          ids,
          (updateErr) => {
            if (updateErr) console.error('❌ [Onboarding] Error marking reminders as sent:', updateErr);
          }
        );
      } catch (error) {
        console.error('❌ [Onboarding] Error sending stale-request reminder:', error);
      }
    }
  );
};

setTimeout(() => {
  checkStaleOnboardingRequests();
  setInterval(checkStaleOnboardingRequests, ONBOARDING_STALE_CHECK_INTERVAL_MS);
}, 60 * 1000);

// Generate real `tasks` rows from `recurring_tasks` definitions once they're
// due. This is the ONLY place that does this generation - it runs server-side
// on a timer, independent of any page being open, and is idempotent: each
// generated task is linked back to its recurring definition via
// recurring_task_id, so a task is never generated twice for the same
// definition + due date even if this check overlaps a previous run.
const RECURRING_TASK_CHECK_INTERVAL_MS = 60 * 60 * 1000; // every hour

const getNextWeekendDate = (weekendType, weekendDay, baseDate) => {
  const year = baseDate.getFullYear();
  const month = baseDate.getMonth();
  const lastDay = new Date(year, month + 1, 0);
  const targetDay = weekendDay === 'saturday' ? 6 : 0;
  const weekends = [];
  for (let date = 1; date <= lastDay.getDate(); date++) {
    if (new Date(year, month, date).getDay() === targetDay) weekends.push(date);
  }
  if (weekends.length === 0) return null;
  let targetDate;
  switch (weekendType) {
    case 'first': targetDate = weekends[0]; break;
    case 'second': targetDate = weekends[1]; break;
    case 'third': targetDate = weekends[2]; break;
    case 'fourth': targetDate = weekends[3]; break;
    case 'last': targetDate = weekends[weekends.length - 1]; break;
    default: targetDate = weekends[0];
  }
  return targetDate ? new Date(year, month, targetDate) : null;
};

const formatDateOnly = (d) => d.toISOString().split('T')[0];

const computeNextDue = (recurringTask, fromDateStr) => {
  const currentDate = new Date(fromDateStr);

  if (recurringTask.frequency === 'yearly') {
    const nextYear = currentDate.getFullYear() + 1;
    const targetMonth = (recurringTask.month_of_year || 1) - 1; // 0-indexed
    const daysInTargetMonth = new Date(nextYear, targetMonth + 1, 0).getDate();
    const targetDay = Math.min(recurringTask.day_of_month || 1, daysInTargetMonth);
    return formatDateOnly(new Date(nextYear, targetMonth, targetDay));
  }

  const nextMonth = new Date(currentDate.getFullYear(), currentDate.getMonth() + 1, 1);

  if (recurringTask.recurring_weekend) {
    const weekendType = recurringTask.recurring_weekend_type || 'first';
    const weekendDay = recurringTask.recurring_weekend_day || 'saturday';
    let nextWeekendDate = getNextWeekendDate(weekendType, weekendDay, nextMonth);
    if (!nextWeekendDate) {
      const nextNextMonth = new Date(nextMonth.getFullYear(), nextMonth.getMonth() + 1, 1);
      nextWeekendDate = getNextWeekendDate(weekendType, weekendDay, nextNextMonth) || nextNextMonth;
    }
    return formatDateOnly(nextWeekendDate);
  }

  const daysInNextMonth = new Date(nextMonth.getFullYear(), nextMonth.getMonth() + 1, 0).getDate();
  const targetDay = Math.min(recurringTask.day_of_month || 1, daysInNextMonth);
  return formatDateOnly(new Date(nextMonth.getFullYear(), nextMonth.getMonth(), targetDay));
};

const generateDueRecurringTasks = () => {
  const today = formatDateOnly(new Date());

  // A recurring_tasks row with no id (blank/NULL - seen once from old,
  // pre-migration data) is unrecoverable here: every idempotency/advance
  // check below is keyed on id, and `WHERE recurring_task_id = NULL` never
  // matches in SQL, so a corrupted row would silently regenerate a
  // duplicate task every single run forever instead of just once. Exclude
  // it up front and log loudly so it gets fixed by hand instead of quietly
  // flooding the tasks table.
  db.all(`SELECT name FROM recurring_tasks WHERE id IS NULL OR TRIM(id) = ''`, [], (idErr, brokenRows) => {
    if (!idErr && brokenRows && brokenRows.length > 0) {
      console.error(`⚠️ [Recurring] ${brokenRows.length} recurring_tasks row(s) have no id and will be skipped (never generate) until fixed by hand: ${brokenRows.map((r) => r.name).join(', ')}`);
    }
  });

  db.all(
    `SELECT * FROM recurring_tasks
     WHERE is_active = 1
       AND id IS NOT NULL AND TRIM(id) != ''
       AND next_due <= ?
       AND (recurring_start_date IS NULL OR recurring_start_date <= ?)
       AND (recurring_end_date IS NULL OR recurring_end_date >= ?)`,
    [today, today, today],
    (err, dueTasks) => {
      if (err) {
        console.error('❌ [Recurring] Error fetching due recurring tasks:', err);
        return;
      }
      if (!dueTasks || dueTasks.length === 0) return;

      dueTasks.forEach((recurringTask) => {
        const dueDate = recurringTask.next_due;

        // Idempotency guard: a task for this recurring definition + due date
        // may already exist (e.g. a previous run generated it but the
        // next_due advance below didn't get to run yet). Never insert twice.
        db.get(
          `SELECT id FROM tasks WHERE recurring_task_id = ? AND date = ?`,
          [recurringTask.id, dueDate],
          (checkErr, existing) => {
            if (checkErr) {
              console.error('❌ [Recurring] Error checking for existing generated task:', checkErr);
              return;
            }

            const nextDue = computeNextDue(recurringTask, dueDate);

            if (existing) {
              db.run(
                `UPDATE recurring_tasks SET last_generated = ?, next_due = ? WHERE id = ? AND next_due = ?`,
                [dueDate, nextDue, recurringTask.id, dueDate],
                (advanceErr) => {
                  if (advanceErr) console.error('❌ [Recurring] Error advancing next_due:', advanceErr);
                }
              );
              return;
            }

            const taskId = crypto.randomUUID();

            db.run(
              `INSERT INTO tasks (
                id, client_id, project_id, description, hours, cost, date, type,
                status, priority, finished, notes, is_recurring, recurring_weekend,
                recurring_weekend_type, recurring_weekend_day, recurring_task_id
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                taskId, recurringTask.client_id, recurringTask.project_id,
                `[Recurring] ${recurringTask.description}`,
                recurringTask.estimated_hours, recurringTask.estimated_cost, dueDate,
                recurringTask.type, 'in_progress', recurringTask.priority, 0,
                `Auto-generated from recurring task: ${recurringTask.name}`,
                1, recurringTask.recurring_weekend ? 1 : 0,
                recurringTask.recurring_weekend_type, recurringTask.recurring_weekend_day,
                recurringTask.id
              ],
              (insertErr) => {
                if (insertErr) {
                  console.error('❌ [Recurring] Error generating task from recurring definition:', insertErr);
                  return;
                }

                console.log(`✅ [Recurring] Generated task ${taskId} from recurring task ${recurringTask.id} for ${dueDate}`);
                logActivity('created', 'task', taskId, `[Recurring] ${recurringTask.description}`, {
                  source: 'recurring',
                  recurringTaskId: recurringTask.id
                }, 'system');

                // Only advance if next_due hasn't moved since we read it, so
                // a concurrent run can't double-advance or clobber progress.
                db.run(
                  `UPDATE recurring_tasks SET last_generated = ?, next_due = ? WHERE id = ? AND next_due = ?`,
                  [dueDate, nextDue, recurringTask.id, dueDate],
                  (advanceErr) => {
                    if (advanceErr) console.error('❌ [Recurring] Error advancing next_due:', advanceErr);
                  }
                );
              }
            );
          }
        );
      });
    }
  );
};

setTimeout(() => {
  generateDueRecurringTasks();
  setInterval(generateDueRecurringTasks, RECURRING_TASK_CHECK_INTERVAL_MS);
}, 45 * 1000);

// ============================================================
// Inbound onboarding/offboarding report import (file-drop)
// ============================================================
// Some external systems (access audits, NAS reports, etc.) can name pending
// user actions but have no notion of our clients/projects and no human
// "manager" submitting a request through the public form. Rather than
// exposing a network endpoint, they drop timestamped JSON files into a
// folder bind-mounted into both containers (ONBOARDING_IMPORT_DIR). Expected
// shape:
//   {
//     "service": "NAS Sistemaris",
//     "client": "Sistemaris SRL",          // matched by name against our clients table
//     "generated_at": "2026-08-05T14:00:00Z",
//     "reviewed_at": "2026-08-05T13:45:00Z",
//     "pending_actions": [
//       { "user": "jperez", "action": "eliminar", "note": "Ya no trabaja en la empresa" }
//     ]
//   }
// Each pending_action becomes its own onboarding_requests row (type 'alta'),
// using the matched client's stored email as the requester so it flows
// through the normal admin panel / checklist / update-email machinery. No
// "received" acknowledgment email is sent for these - there's no person who
// submitted a request to acknowledge.
const onboardingImportDir = process.env.ONBOARDING_IMPORT_DIR || null;
// Runs once a day at this local hour (24h, see TZ env var - defaults to
// America/Montevideo) rather than on a fixed interval, since these reports
// land once a day and there's no reason to poll more often than that.
const ONBOARDING_IMPORT_HOUR = parseInt(process.env.ONBOARDING_IMPORT_HOUR || '12', 10);

const dbRunAsync = (sql, params = []) => new Promise((resolve, reject) => {
  db.run(sql, params, function (err) {
    if (err) reject(err); else resolve(this);
  });
});

const dbAllAsync = (sql, params = []) => new Promise((resolve, reject) => {
  db.all(sql, params, (err, rows) => {
    if (err) reject(err); else resolve(rows);
  });
});

// Returns true if the file was successfully processed (safe to move to
// processed/), false if it should be moved to failed/ for manual review.
const processOnboardingImportFile = async (fileName, payload) => {
  const { service, client, pending_actions: pendingActions } = payload;

  if (!service || !client || !Array.isArray(pendingActions) || pendingActions.length === 0) {
    console.error(`❌ [Onboarding Import] ${fileName}: missing service, client, or pending_actions`);
    return false;
  }

  const matches = await dbAllAsync('SELECT * FROM clients WHERE LOWER(TRIM(name)) = LOWER(TRIM(?))', [client]);
  const matchedClient = matches[0];
  if (!matchedClient) {
    console.error(`❌ [Onboarding Import] ${fileName}: no client matches "${client}"`);
    return false;
  }
  if (!matchedClient.email) {
    console.error(`❌ [Onboarding Import] ${fileName}: client "${client}" has no email on file`);
    return false;
  }

  const source = `import:${service}`;
  let inserted = 0;

  for (const action of pendingActions) {
    if (!action?.user || !action?.action) continue;

    const details = [
      `Servicio: ${service}`,
      `Acción solicitada: ${action.action}`,
      action.note ? `Nota: ${action.note}` : null,
      payload.generated_at ? `Reporte generado: ${payload.generated_at}` : null,
      payload.reviewed_at ? `Revisado: ${payload.reviewed_at}` : null
    ].filter(Boolean).join('\n');

    await dbRunAsync(
      `INSERT INTO onboarding_requests (manager_email, type, employee_name, details, source)
       VALUES (?, 'alta', ?, ?, ?)`,
      [matchedClient.email, action.user, details, source]
    );
    inserted++;
  }

  if (inserted === 0) {
    console.error(`❌ [Onboarding Import] ${fileName}: no valid pending_actions (each needs user + action)`);
    return false;
  }

  console.log(`✅ [Onboarding Import] ${fileName}: created ${inserted} request(s) for ${client}`);
  return true;
};

let onboardingImportInProgress = false;

const processOnboardingImports = async () => {
  if (!onboardingImportDir || onboardingImportInProgress) return;
  if (!fs.existsSync(onboardingImportDir)) return;

  onboardingImportInProgress = true;
  try {
    const files = fs.readdirSync(onboardingImportDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
      .map((entry) => entry.name)
      .sort();

    for (const fileName of files) {
      const filePath = path.join(onboardingImportDir, fileName);
      let succeeded = false;

      try {
        const payload = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        succeeded = await processOnboardingImportFile(fileName, payload);
      } catch (err) {
        console.error(`❌ [Onboarding Import] Error processing ${fileName}:`, err.message);
      }

      const destDir = path.join(onboardingImportDir, succeeded ? 'processed' : 'failed');
      try {
        fs.mkdirSync(destDir, { recursive: true });
        fs.renameSync(filePath, path.join(destDir, fileName));
      } catch (moveErr) {
        console.error(`❌ [Onboarding Import] Error moving ${fileName} to ${destDir}:`, moveErr);
      }
    }
  } catch (err) {
    console.error('❌ [Onboarding Import] Error scanning import directory:', err);
  } finally {
    onboardingImportInProgress = false;
  }
};

const msUntilNextOnboardingImportRun = () => {
  const now = new Date();
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), ONBOARDING_IMPORT_HOUR, 0, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next.getTime() - now.getTime();
};

const scheduleOnboardingImport = () => {
  setTimeout(() => {
    processOnboardingImports();
    scheduleOnboardingImport();
  }, msUntilNextOnboardingImportRun());
};

scheduleOnboardingImport();

// ============================================================
// Client sync export (for the separate "servicios cliente" system -
// another container on the same host)
// ============================================================
// Writes a JSON snapshot of active (non-archived) clients to a folder
// bind-mounted into both containers, so that other system can read it
// without needing network access into this one. One-way: this app only
// ever writes the file, never reads anything back from that folder.
// Prep step - the other side may not be wired up to read this yet.
const clientExportDir = process.env.CLIENT_EXPORT_DIR || null;
const CLIENT_EXPORT_INTERVAL_MS = 60 * 60 * 1000; // every hour

const exportClientsForSync = async () => {
  if (!clientExportDir) return;
  if (!fs.existsSync(clientExportDir)) return;

  try {
    const clients = await dbAllAsync(
      `SELECT id, name, slug, email, phone, contact_person FROM clients WHERE archived = 0 OR archived IS NULL ORDER BY name`
    );

    const payload = {
      generated_at: new Date().toISOString(),
      clients: clients.map((c) => ({
        id: c.id,
        name: c.name,
        slug: c.slug,
        email: c.email,
        phone: c.phone,
        contactPerson: c.contact_person
      }))
    };

    // Write to a temp file then rename, so the other container never reads
    // a half-written file mid-write.
    const finalPath = path.join(clientExportDir, 'clients.json');
    const tmpPath = `${finalPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2));
    fs.renameSync(tmpPath, finalPath);

    console.log(`✅ [Client Export] Wrote ${payload.clients.length} client(s) to ${finalPath}`);
  } catch (err) {
    console.error('❌ [Client Export] Error writing client export file:', err);
  }
};

// Manual trigger for testing, while the other side is still being built
app.post('/api/admin/client-export/run', authenticateToken, async (req, res) => {
  if (!clientExportDir) {
    return res.status(400).json({ error: 'CLIENT_EXPORT_DIR is not configured on the server' });
  }
  await exportClientsForSync();
  res.json({ success: true });
});

setTimeout(() => {
  exportClientsForSync();
  setInterval(exportClientsForSync, CLIENT_EXPORT_INTERVAL_MS);
}, 30 * 1000);

// Serve static files in production - MUST BE AFTER all API routes
if (process.env.NODE_ENV === 'production') {
  app.use(express.static('/app/dist'));

  app.get('*', (req, res) => {
    res.sendFile('/app/dist/index.html');
  });
}

// Start server - MUST BE AFTER all routes
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);

  // Auto-connect to Uptime Kuma on startup
  setTimeout(() => {
    uptimeKumaService.connect().catch(err => {
      console.error('Failed to auto-connect to Uptime Kuma:', err);
    });
  }, 3000);
});

// Graceful shutdown
process.on('SIGINT', () => {
  console.log('Shutting down server...');
  uptimeKumaService.disconnect();
  db.close((err) => {
    if (err) {
      console.error('Error closing database:', err);
    } else {
      console.log('Database connection closed.');
    }
    process.exit(0);
  });
});