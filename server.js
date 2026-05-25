const dotenv = require('dotenv');
dotenv.config();

console.log('🔍 Загрузка .env:', process.env.EMAIL_HOST ? 'успешно' : 'ошибка');
console.log('📧 EMAIL_HOST:', process.env.EMAIL_HOST);
console.log('📧 EMAIL_PORT:', process.env.EMAIL_PORT);

const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const initSqlJs = require('sql.js');

const app = express();
const JWT_SECRET = process.env.JWT_SECRET || 'my_secret_key';
const REFRESH_SECRET = process.env.REFRESH_SECRET || 'my_refresh_secret_key';
const ACCESS_TOKEN_EXPIRY = '15m';
const REFRESH_TOKEN_EXPIRY = '40m';
const ADMIN_SECRET = '2521920';

// ========== ФУНКЦИИ ДЛЯ ТРАНСФОРМАЦИИ В CAMELCASE ==========
// 🔄 Преобразует snake_case в camelCase
function toCamelCase(str) {
  return str.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
}

// 🔄 Рекурсивно преобразует все ключи объекта из snake_case в camelCase
function convertToCamelCase(obj) {
  if (obj === null || typeof obj !== 'object') return obj;

  if (Array.isArray(obj)) {
    return obj.map((item) => convertToCamelCase(item));
  }

  const result = {};
  for (const [key, value] of Object.entries(obj)) {
    const camelKey = toCamelCase(key);
    result[camelKey] = convertToCamelCase(value);
  }
  return result;
}

// ========== MIDDLEWARE ДЛЯ ТРАНСФОРМАЦИИ В CAMELCASE ==========
// 🔄 Этот middleware автоматически конвертирует все ответы сервера из snake_case в camelCase
app.use((req, res, next) => {
  const originalJson = res.json;
  res.json = function (data) {
    // Не трансформируем ошибки (у них есть поле error)
    if (data && data.error) {
      return originalJson.call(this, data);
    }
    // Не трансформируем null или undefined
    if (data === null || data === undefined) {
      return originalJson.call(this, data);
    }
    // Трансформируем snake_case → camelCase
    const camelCaseData = convertToCamelCase(data);
    originalJson.call(this, camelCaseData);
  };
  next();
});

// ========== БАЗА ДАННЫХ ==========
const DB_PATH = path.join(__dirname, 'database.sqlite');
let db = null;

async function initDatabase() {
  const SQL = await initSqlJs();
  let dbBuffer = null;
  if (fs.existsSync(DB_PATH)) {
    dbBuffer = fs.readFileSync(DB_PATH);
  }
  db = new SQL.Database(dbBuffer);

  // Таблица users - хранит информацию о пользователях
  db.run(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      role TEXT DEFAULT 'user',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      verification_token TEXT,
      verification_expires DATETIME,
      email_verified BOOLEAN DEFAULT 0
    )
  `);

  // Таблица refresh_tokens - хранит refresh токены
  db.run(`
    CREATE TABLE IF NOT EXISTS refresh_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT UNIQUE NOT NULL,
      user_id INTEGER NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    )
  `);

  // Таблица books - хранит информацию о книгах
  db.run(`
    CREATE TABLE IF NOT EXISTS books (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      year INTEGER NOT NULL,
      genre TEXT,
      price REAL DEFAULT 0,
      cover_url TEXT,
      short_description TEXT,
      long_description TEXT
    )
  `);

  // Таблица favorites - избранные книги пользователей
  db.run(`
    CREATE TABLE IF NOT EXISTS favorites (
      user_id INTEGER NOT NULL,
      book_id INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, book_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    )
  `);

  // Таблица cart - корзина пользователей
  db.run(`
    CREATE TABLE IF NOT EXISTS cart (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      book_id INTEGER NOT NULL,
      quantity INTEGER DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (book_id) REFERENCES books(id),
      UNIQUE(user_id, book_id)
    )
  `);

  saveDatabase();
  console.log('✅ База данных готова');
  return db;
}

function saveDatabase() {
  if (db) {
    const data = db.export();
    fs.writeFileSync(DB_PATH, Buffer.from(data));
  }
}

// Выполнение SELECT запросов - возвращает массив объектов
function query(sql, params = []) {
  if (!db) throw new Error('База данных не инициализирована');
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const result = [];
  while (stmt.step()) {
    result.push(stmt.getAsObject());
  }
  stmt.free();
  return result;
}

// Выполнение INSERT, UPDATE, DELETE запросов
function run(sql, params = []) {
  if (!db) throw new Error('База данных не инициализирована');
  db.run(sql, params);
  saveDatabase();
  let lastInsertRowid = null;
  try {
    const stmt = db.prepare('SELECT last_insert_rowid() as id');
    if (stmt.step()) {
      lastInsertRowid = stmt.getAsObject().id;
    }
    stmt.free();
  } catch (e) {}
  return { changes: 1, lastInsertRowid };
}

// Выполнение SELECT запроса - возвращает одну строку
function get(sql, params = []) {
  if (!db) throw new Error('База данных не инициализирована');
  const stmt = db.prepare(sql);
  stmt.bind(params);
  if (stmt.step()) {
    const row = stmt.getAsObject();
    stmt.free();
    return row;
  }
  stmt.free();
  return null;
}

// ========== НАСТРОЙКА EMAIL ==========
const emailTransporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST,
  port: parseInt(process.env.EMAIL_PORT) || 25,
  secure: false,
});

// Отправка письма для подтверждения email
async function sendVerificationEmail(email, verificationToken) {
  const verificationUrl = `${process.env.FRONTEND_URL || 'http://localhost:3000'}/verify-email?token=${verificationToken}`;
  const html = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="UTF-8">
      <style>
        body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
        .container { max-width: 600px; margin: 0 auto; padding: 20px; }
        .header { background-color: #e6509b; color: white; padding: 20px; text-align: center; }
        .content { padding: 20px; background-color: #f9f9f9; }
        .button { display: inline-block; padding: 12px 24px; background-color: #e6509b; color: white; text-decoration: none; border-radius: 4px; margin: 20px 0; }
        .footer { text-align: center; padding: 20px; font-size: 12px; color: #666; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header"><h1>Подтверждение регистрации</h1></div>
        <div class="content">
          <p>Здравствуйте!</p>
          <p>Спасибо за регистрацию в нашем книжном магазине!</p>
          <p>Для завершения регистрации, пожалуйста, подтвердите ваш email:</p>
          <div style="text-align: center;">
            <a href="${verificationUrl}" class="button">Подтвердить email</a>
          </div>
          <p>Или скопируйте ссылку: ${verificationUrl}</p>
          <p>Ссылка действительна в течение 24 часов.</p>
        </div>
        <div class="footer"><p>© ${new Date().getFullYear()} Книжный магазин</p></div>
      </div>
    </body>
    </html>
  `;
  await emailTransporter.sendMail({
    from: `"Книжный магазин" <${process.env.EMAIL_USER || 'noreply@bookstore.local'}>`,
    to: email,
    subject: 'Подтверждение регистрации',
    html,
  });
}

// ========== MIDDLEWARE ==========
app.use(cors());
app.use(express.json());
app.use('/uploads', express.static('uploads'));

// Настройка загрузки файлов
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, 'uploads/'),
  filename: (req, file, cb) => {
    const uniqueName = Date.now() + '-' + Math.round(Math.random() * 1e9);
    cb(null, uniqueName + path.extname(file.originalname));
  },
});

const upload = multer({
  storage,
  fileFilter: (req, file, cb) => {
    const allowed = [
      'image/jpeg',
      'image/jpg',
      'image/png',
      'image/gif',
      'image/webp',
    ];
    allowed.includes(file.mimetype)
      ? cb(null, true)
      : cb(new Error('Только изображения'));
  },
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Middleware аутентификации
const auth = (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token) return res.status(401).json({ error: 'Нет доступа' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type !== 'access')
      return res.status(401).json({ error: 'Неверный тип токена' });
    req.userId = decoded.userId;
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res
        .status(401)
        .json({ error: 'Токен истёк', code: 'TOKEN_EXPIRED' });
    }
    res.status(401).json({ error: 'Неверный токен' });
  }
};

// Middleware проверки подтверждения email
const isEmailVerified = async (req, res, next) => {
  try {
    const user = get('SELECT email_verified FROM users WHERE id = ?', [
      req.userId,
    ]);
    if (!user || !user.email_verified) {
      return res.status(403).json({ error: 'Email не подтверждён' });
    }
    next();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// Middleware проверки прав администратора
const isAdmin = async (req, res, next) => {
  try {
    const user = get('SELECT role FROM users WHERE id = ?', [req.userId]);
    if (!user || user.role !== 'admin') {
      return res
        .status(403)
        .json({ error: 'Доступ запрещён. Требуются права администратора.' });
    }
    next();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// ========== МАРШРУТЫ ==========

// 🏠 Главная - проверка работы API
app.get('/', (req, res) => {
  res.json({ message: 'Bookstore API работает!' });
});

// 📊 Статистика
app.get('/api/stats', async (req, res) => {
  try {
    const totalBooks = get('SELECT COUNT(*) as count FROM books');
    const totalUsers = get(
      'SELECT COUNT(*) as count FROM users WHERE email_verified = 1',
    );
    const priceStats = get(
      'SELECT AVG(price) as avg, MIN(price) as min, MAX(price) as max FROM books',
    );
    res.json({
      books: totalBooks.count,
      users: totalUsers.count,
      avgPrice: Math.round(priceStats.avg || 0),
      minPrice: priceStats.min || 0,
      maxPrice: priceStats.max || 0,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 📝 Регистрация
app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, email, password, adminSecret } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Все поля обязательны' });
    }
    const existing = get('SELECT id FROM users WHERE email = ?', [email]);
    if (existing) {
      return res.status(400).json({ error: 'Пользователь уже существует' });
    }
    const hashedPassword = await bcrypt.hash(password, 10);
    let role = 'user';
    if (adminSecret && adminSecret === ADMIN_SECRET) {
      role = 'admin';
      console.log(`🔐 Пользователь ${email} стал АДМИНИСТРАТОРОМ!`);
    }
    const verificationToken = crypto.randomBytes(32).toString('hex');
    const verificationExpires = new Date();
    verificationExpires.setHours(verificationExpires.getHours() + 24);
    const result = run(
      `INSERT INTO users (name, email, password, role, verification_token, verification_expires, email_verified) 
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
      [
        name,
        email,
        hashedPassword,
        role,
        verificationToken,
        verificationExpires.toISOString(),
      ],
    );
    try {
      await sendVerificationEmail(email, verificationToken);
      console.log(`✉️ Письмо отправлено на ${email}`);
    } catch (emailError) {
      run('DELETE FROM users WHERE id = ?', [result.lastInsertRowid]);
      return res.status(500).json({ error: 'Не удалось отправить письмо' });
    }
    res.status(201).json({
      success: true,
      message: 'Письмо с подтверждением отправлено',
      user: { id: result.lastInsertRowid, name, email, role },
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ✅ Подтверждение email
app.post('/api/auth/verify-email', async (req, res) => {
  try {
    const { token } = req.body;
    if (!token) return res.status(400).json({ error: 'Токен не предоставлен' });
    const user = get(
      `SELECT id, name, email, role, verification_expires FROM users WHERE verification_token = ? AND email_verified = 0`,
      [token],
    );
    if (!user) return res.status(400).json({ error: 'Неверный токен' });
    if (new Date(user.verification_expires) < new Date()) {
      return res.status(400).json({ error: 'Токен истёк' });
    }
    run(
      `UPDATE users SET email_verified = 1, verification_token = NULL, verification_expires = NULL WHERE id = ?`,
      [user.id],
    );
    const accessToken = jwt.sign(
      { userId: user.id, type: 'access' },
      JWT_SECRET,
      { expiresIn: ACCESS_TOKEN_EXPIRY },
    );
    const refreshToken = jwt.sign(
      { userId: user.id, type: 'refresh' },
      REFRESH_SECRET,
      { expiresIn: REFRESH_TOKEN_EXPIRY },
    );
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 40);
    run(
      'INSERT INTO refresh_tokens (token, user_id, expires_at) VALUES (?, ?, ?)',
      [refreshToken, user.id, expiresAt.toISOString()],
    );
    res.json({
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
      message: 'Email подтверждён',
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 📧 Повторная отправка письма
app.post('/api/auth/resend-verification', async (req, res) => {
  try {
    const { email } = req.body;
    const user = get('SELECT id, email_verified FROM users WHERE email = ?', [
      email,
    ]);
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
    if (user.email_verified)
      return res.status(400).json({ error: 'Email уже подтверждён' });
    const newToken = crypto.randomBytes(32).toString('hex');
    const newExpires = new Date();
    newExpires.setHours(newExpires.getHours() + 24);
    run(
      'UPDATE users SET verification_token = ?, verification_expires = ? WHERE id = ?',
      [newToken, newExpires.toISOString(), user.id],
    );
    await sendVerificationEmail(email, newToken);
    res.json({ message: 'Письмо отправлено' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🔑 Вход в систему
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    const user = get('SELECT * FROM users WHERE email = ?', [email]);
    if (!user)
      return res.status(400).json({ error: 'Неверный email или пароль' });
    if (!user.email_verified) {
      return res
        .status(403)
        .json({ error: 'Email не подтверждён', needsVerification: true });
    }
    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid)
      return res.status(400).json({ error: 'Неверный email или пароль' });
    const accessToken = jwt.sign(
      { userId: user.id, type: 'access' },
      JWT_SECRET,
      { expiresIn: ACCESS_TOKEN_EXPIRY },
    );
    const refreshToken = jwt.sign(
      { userId: user.id, type: 'refresh' },
      REFRESH_SECRET,
      { expiresIn: REFRESH_TOKEN_EXPIRY },
    );
    run('DELETE FROM refresh_tokens WHERE user_id = ?', [user.id]);
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + 40);
    run(
      'INSERT INTO refresh_tokens (token, user_id, expires_at) VALUES (?, ?, ?)',
      [refreshToken, user.id, expiresAt.toISOString()],
    );
    res.json({
      accessToken,
      refreshToken,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
      },
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 👤 Получить текущего пользователя
app.get('/api/auth/me', auth, (req, res) => {
  try {
    const user = get(
      'SELECT id, name, email, role, email_verified as isActivated FROM users WHERE id = ?',
      [req.userId],
    );
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
    res.json(user);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🔄 Обновление токена
app.post('/api/auth/refresh', (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken)
      return res.status(401).json({ error: 'Refresh токен не предоставлен' });
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, REFRESH_SECRET);
    } catch {
      return res.status(401).json({ error: 'Неверный refresh токен' });
    }
    const storedToken = get(
      'SELECT * FROM refresh_tokens WHERE token = ? AND user_id = ?',
      [refreshToken, decoded.userId],
    );
    if (!storedToken)
      return res.status(401).json({ error: 'Refresh токен не найден' });
    if (new Date(storedToken.expires_at) < new Date()) {
      run('DELETE FROM refresh_tokens WHERE token = ?', [refreshToken]);
      return res.status(401).json({ error: 'Refresh токен истёк' });
    }
    const newAccessToken = jwt.sign(
      { userId: decoded.userId, type: 'access' },
      JWT_SECRET,
      { expiresIn: ACCESS_TOKEN_EXPIRY },
    );
    res.json({ accessToken: newAccessToken });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ========== КНИГИ ==========

// 📚 Получить список книг
app.get('/api/books', (req, res) => {
  try {
    const { sort, genre, limit, offset } = req.query;

    const sortMapping = {
      year: 'year ASC',
      '-year': 'year DESC',
      price: 'price ASC',
      '-price': 'price DESC',
      title: 'title ASC',
    };

    const sortClause = sortMapping[sort] || 'id ASC';

    let sql = 'SELECT * FROM books';
    const params = [];

    if (genre) {
      sql += ' WHERE genre = ?';
      params.push(genre);
    }

    sql += ` ORDER BY ${sortClause}`;

    const validLimit = limit ? Math.max(1, parseInt(limit)) : null;
    const validOffset = offset ? Math.max(0, parseInt(offset)) : null;

    if (validLimit && validOffset !== null) {
      sql += ' LIMIT ? OFFSET ?';
      params.push(validLimit, validOffset);
    }

    const books = query(sql, params);

    let countSql = 'SELECT COUNT(*) as total FROM books';
    const countParams = [];
    if (genre) {
      countSql += ' WHERE genre = ?';
      countParams.push(genre);
    }

    const totalResult = query(countSql, countParams);

    res.json({
      data: books,
      total: totalResult[0].total,
      limit: validLimit,
      offset: validOffset,
      sort: sort || 'id',
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🔍 Поиск книг
app.get('/api/books/search', (req, res) => {
  try {
    const { q } = req.query;

    if (!q) {
      return res.status(400).json({
        error: 'Введите поисковый запрос',
      });
    }

    const search = `%${q.toLowerCase()}%`;

    const books = query(
      `SELECT *
       FROM books
       WHERE LOWER(title) LIKE ?
          OR LOWER(author) LIKE ?
       ORDER BY title ASC
       LIMIT 50`,
      [search, search],
    );

    res.json(books);
  } catch (error) {
    res.status(500).json({
      error: error.message,
    });
  }
});

// 📖 Получить одну книгу
app.get('/api/books/:id', (req, res) => {
  try {
    const book = get('SELECT * FROM books WHERE id = ?', [req.params.id]);
    if (!book) return res.status(404).json({ error: 'Книга не найдена' });
    res.json(book);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ➕ Создать книгу (админ)
app.post('/api/books', auth, isEmailVerified, isAdmin, (req, res) => {
  try {
    const {
      title,
      author,
      year,
      genre,
      price,
      cover_url,
      short_description,
      long_description,
    } = req.body;
    if (!title || !author || !year) {
      return res
        .status(400)
        .json({ error: 'Название, автор и год обязательны' });
    }
    const result = run(
      `INSERT INTO books (title, author, year, genre, price, cover_url, short_description, long_description) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        title,
        author,
        year,
        genre || null,
        price || 0,
        cover_url || null,
        short_description || null,
        long_description || null,
      ],
    );
    const newBook = get('SELECT * FROM books WHERE id = ?', [
      result.lastInsertRowid,
    ]);
    res.status(201).json(newBook);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ✏️ Обновить книгу (админ)
app.put('/api/books/:id', auth, isEmailVerified, isAdmin, (req, res) => {
  try {
    const {
      title,
      author,
      year,
      genre,
      price,
      cover_url,
      short_description,
      long_description,
    } = req.body;
    const existing = get('SELECT id FROM books WHERE id = ?', [req.params.id]);
    if (!existing) return res.status(404).json({ error: 'Книга не найдена' });
    run(
      `UPDATE books SET title = ?, author = ?, year = ?, genre = ?, price = ?, cover_url = ?, short_description = ?, long_description = ? WHERE id = ?`,
      [
        title,
        author,
        year,
        genre || null,
        price || 0,
        cover_url || null,
        short_description || null,
        long_description || null,
        req.params.id,
      ],
    );
    const updatedBook = get('SELECT * FROM books WHERE id = ?', [
      req.params.id,
    ]);
    res.json(updatedBook);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 🗑️ Удалить книгу (админ)
app.delete('/api/books/:id', auth, isEmailVerified, isAdmin, (req, res) => {
  try {
    const existing = get('SELECT cover_url FROM books WHERE id = ?', [
      req.params.id,
    ]);
    if (!existing) return res.status(404).json({ error: 'Книга не найдена' });
    if (existing.cover_url) {
      const filePath = path.join(__dirname, existing.cover_url);
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    run('DELETE FROM books WHERE id = ?', [req.params.id]);
    res.json({ message: 'Книга удалена' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ========== ИЗБРАННОЕ ==========

function getFavoritesWithPagination(userId, offset = 0, limit = 10) {
  offset = Math.max(0, parseInt(offset) || 0);
  limit = Math.min(100, Math.max(1, parseInt(limit) || 10));

  const favorites = query(
    `SELECT b.id, b.title, b.author, b.year, b.genre, b.price, b.cover_url, b.short_description, b.long_description, f.created_at as favorited_at 
     FROM favorites f 
     JOIN books b ON b.id = f.book_id 
     WHERE f.user_id = ? 
     ORDER BY f.created_at DESC 
     LIMIT ? OFFSET ?`,
    [userId, limit, offset],
  );

  const total = get(
    `SELECT COUNT(*) as total FROM favorites WHERE user_id = ?`,
    [userId],
  );

  return {
    data: favorites,
    pagination: {
      offset: offset,
      limit: limit,
      total: total.total,
      hasMore: offset + favorites.length < total.total,
    },
  };
}

// ⭐ Получить избранное
app.get('/api/favorites', auth, isEmailVerified, (req, res) => {
  try {
    const offset = req.query.offset || 0;
    const limit = req.query.limit || 10;
    const result = getFavoritesWithPagination(req.userId, offset, limit);
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ⭐ Получить ID избранных книг
app.get('/api/favorites/ids', auth, isEmailVerified, (req, res) => {
  try {
    const favorites = query(`SELECT book_id FROM favorites WHERE user_id = ?`, [
      req.userId,
    ]);
    const ids = favorites.map((f) => f.book_id);
    res.json({ ids });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ⭐ Добавить в избранное
app.post('/api/favorites/:bookId', auth, isEmailVerified, (req, res) => {
  try {
    const bookId = req.params.bookId;
    const hasPagination =
      req.query.limit !== undefined && req.query.offset !== undefined;
    const offset = parseInt(req.query.offset) || 0;
    const limit = parseInt(req.query.limit) || 0;

    const book = get('SELECT id, title FROM books WHERE id = ?', [bookId]);
    if (!book) {
      return res.status(404).json({ error: 'Книга не найдена.' });
    }

    const existing = get(
      'SELECT user_id FROM favorites WHERE user_id = ? AND book_id = ?',
      [req.userId, bookId],
    );

    let isNew = false;
    if (!existing) {
      run('INSERT INTO favorites (user_id, book_id) VALUES (?, ?)', [
        req.userId,
        bookId,
      ]);
      isNew = true;
    }

    const response = {
      success: true,
      message: isNew
        ? 'Книга добавлена в избранное.'
        : 'Книга уже была в избранном.',
      action: 'add',
      bookId: parseInt(bookId),
      bookTitle: book.title,
    };

    if (hasPagination && limit > 0) {
      const updatedFavorites = getFavoritesWithPagination(
        req.userId,
        offset,
        limit,
      );
      response.data = updatedFavorites.data;
      response.pagination = updatedFavorites.pagination;
    }

    res.json(response);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ⭐ Удалить из избранного
app.delete('/api/favorites/:bookId', auth, isEmailVerified, (req, res) => {
  try {
    const bookId = req.params.bookId;
    const hasPagination =
      req.query.limit !== undefined && req.query.offset !== undefined;
    const offset = parseInt(req.query.offset) || 0;
    const limit = parseInt(req.query.limit) || 0;

    const book = get('SELECT id, title FROM books WHERE id = ?', [bookId]);

    const result = run(
      'DELETE FROM favorites WHERE user_id = ? AND book_id = ?',
      [req.userId, bookId],
    );

    if (result.changes === 0) {
      return res.status(404).json({
        error: 'Книга не найдена в избранном.',
      });
    }

    const response = {
      success: true,
      message: 'Книга удалена из избранного.',
      action: 'remove',
      bookId: parseInt(bookId),
      bookTitle: book?.title || 'Неизвестная книга',
    };

    if (hasPagination && limit > 0) {
      const updatedFavorites = getFavoritesWithPagination(
        req.userId,
        offset,
        limit,
      );
      response.data = updatedFavorites.data;
      response.pagination = updatedFavorites.pagination;
    }

    res.json(response);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ========== КОРЗИНА ==========

// 🛒 Получить корзину
app.get('/api/cart', auth, isEmailVerified, (req, res) => {
  try {
    const cart = query(
      `SELECT b.id, b.title, b.author, b.year, b.genre, b.price, b.cover_url, b.short_description, c.quantity FROM cart c JOIN books b ON b.id = c.book_id WHERE c.user_id = ? ORDER BY c.created_at DESC`,
      [req.userId],
    );
    const totalQuantity = cart.reduce((sum, item) => sum + item.quantity, 0);
    res.json({ data: cart, totalQuantity });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🛒 Получить ID книг в корзине
app.get('/api/cart/items', auth, isEmailVerified, (req, res) => {
  try {
    const cart = query(
      `SELECT book_id, quantity FROM cart WHERE user_id = ? ORDER BY created_at DESC`,
      [req.userId],
    );
    res.json({ items: cart });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🛒 Добавить в корзину
app.post('/api/cart/:bookId', auth, isEmailVerified, (req, res) => {
  try {
    const bookId = req.params.bookId;
    const quantity = parseInt(req.body.quantity) || 1;
    const book = get('SELECT id FROM books WHERE id = ?', [bookId]);
    if (!book) return res.status(404).json({ error: 'Книга не найдена' });
    const existing = get(
      'SELECT id, quantity FROM cart WHERE user_id = ? AND book_id = ?',
      [req.userId, bookId],
    );
    if (existing) {
      run(
        'UPDATE cart SET quantity = quantity + ? WHERE user_id = ? AND book_id = ?',
        [quantity, req.userId, bookId],
      );
    } else {
      run('INSERT INTO cart (user_id, book_id, quantity) VALUES (?, ?, ?)', [
        req.userId,
        bookId,
        quantity,
      ]);
    }
    const cart = query(
      `SELECT b.id, b.title, b.author, b.year, b.genre, b.price, b.cover_url, b.short_description, c.quantity FROM cart c JOIN books b ON b.id = c.book_id WHERE c.user_id = ? ORDER BY c.created_at DESC`,
      [req.userId],
    );
    const totalQuantity = cart.reduce((sum, item) => sum + item.quantity, 0);
    res.json({
      message: `Книга ${bookId} добавлена в корзину`,
      data: cart,
      totalQuantity,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🛒 Обновить количество
app.put('/api/cart/:bookId', auth, isEmailVerified, (req, res) => {
  try {
    const bookId = req.params.bookId;
    const { quantity } = req.body;
    if (!quantity || quantity < 1) {
      return res.status(400).json({ error: 'Количество должно быть больше 0' });
    }
    const result = run(
      'UPDATE cart SET quantity = ? WHERE user_id = ? AND book_id = ?',
      [quantity, req.userId, bookId],
    );
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Книга не найдена в корзине' });
    }
    const cart = query(
      `SELECT b.id, b.title, b.author, b.year, b.genre, b.price, b.cover_url, b.short_description, c.quantity FROM cart c JOIN books b ON b.id = c.book_id WHERE c.user_id = ? ORDER BY c.created_at DESC`,
      [req.userId],
    );
    const totalQuantity = cart.reduce((sum, item) => sum + item.quantity, 0);
    res.json({
      message: `Количество книги ${bookId} обновлено`,
      data: cart,
      totalQuantity,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🛒 Удалить из корзины
app.delete('/api/cart/:bookId', auth, isEmailVerified, (req, res) => {
  try {
    const bookId = req.params.bookId;
    const result = run('DELETE FROM cart WHERE user_id = ? AND book_id = ?', [
      req.userId,
      bookId,
    ]);
    if (result.changes === 0) {
      return res.status(404).json({ error: 'Книга не найдена в корзине' });
    }
    const cart = query(
      `SELECT b.id, b.title, b.author, b.year, b.genre, b.price, b.cover_url, b.short_description, c.quantity FROM cart c JOIN books b ON b.id = c.book_id WHERE c.user_id = ? ORDER BY c.created_at DESC`,
      [req.userId],
    );
    const totalQuantity = cart.reduce((sum, item) => sum + item.quantity, 0);
    res.json({
      message: `Книга ${bookId} удалена из корзины`,
      data: cart,
      totalQuantity,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🛒 Очистить корзину
app.delete('/api/cart', auth, isEmailVerified, (req, res) => {
  try {
    run('DELETE FROM cart WHERE user_id = ?', [req.userId]);
    res.json({ message: 'Корзина очищена', data: [], totalQuantity: 0 });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 🏷️ Получить жанры
app.get('/api/genres', (req, res) => {
  try {
    const genres = query(
      'SELECT DISTINCT genre FROM books WHERE genre IS NOT NULL ORDER BY genre',
    );
    res.json(genres.map((g) => g.genre));
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ========== ЗАПУСК ==========
const PORT = process.env.PORT || 3001;
app.listen(PORT, async () => {
  await initDatabase();
  db.create_function('LOWER', (s) =>
    s == null ? null : String(s).toLowerCase(),
  );
  console.log(`
╔══════════════════════════════════════════════════════════╗
║      КНИЖНЫЙ МАГАЗИН - API СЕРВЕР ЗАПУЩЕН                ║
╠══════════════════════════════════════════════════════════╣
║  Адрес: http://localhost:${PORT}                         ║
║  База данных: SQLite (database.sqlite)                   ║
║  Трансформация ответов: snake_case → camelCase           ║
╚══════════════════════════════════════════════════════════╝
  `);
});
