const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
require('dotenv').config();
const nodemailer = require('nodemailer');
const { initDatabase, query, get, run } = require('./database');

const app = express();
const JWT_SECRET = process.env.JWT_SECRET || 'my_secret_key';
const REFRESH_SECRET = process.env.REFRESH_SECRET || 'my_refresh_secret_key';
const ACCESS_TOKEN_EXPIRY = '15m';
const REFRESH_TOKEN_EXPIRY = '40m';
const ADMIN_SECRET = '2521920';

// Настройка email transporter
const emailTransporter = nodemailer.createTransport({
  host: process.env.EMAIL_HOST,
  port: process.env.EMAIL_PORT,
  secure: false,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS,
  },
});

app.use(cors());
app.use(express.json());

// ========== НАСТРОЙКА MULTER (ЗАГРУЗКА ФАЙЛОВ) ==========
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir);
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, 'uploads/');
  },
  filename: (req, file, cb) => {
    const uniqueName = Date.now() + '-' + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname);
    cb(null, uniqueName + ext);
  },
});

const fileFilter = (req, file, cb) => {
  const allowedTypes = [
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/gif',
    'image/webp',
  ];
  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Только изображения (jpeg, jpg, png, gif, webp)'), false);
  }
};

const upload = multer({
  storage: storage,
  fileFilter: fileFilter,
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Раздача статических файлов
app.use('/uploads', express.static('uploads'));

// ========== ФУНКЦИЯ ОТПРАВКИ ПИСЬМА ==========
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
        .header { background-color: #4CAF50; color: white; padding: 20px; text-align: center; }
        .content { padding: 20px; background-color: #f9f9f9; }
        .button { 
          display: inline-block; 
          padding: 12px 24px; 
          background-color: #4CAF50; 
          color: white; 
          text-decoration: none; 
          border-radius: 4px;
          margin: 20px 0;
        }
        .footer { text-align: center; padding: 20px; font-size: 12px; color: #666; }
      </style>
    </head>
    <body>
      <div class="container">
        <div class="header">
          <h1>Подтверждение регистрации</h1>
        </div>
        <div class="content">
          <p>Здравствуйте!</p>
          <p>Спасибо за регистрацию в нашем книжном магазине!</p>
          <p>Для завершения регистрации и получения доступа к аккаунту, пожалуйста, подтвердите ваш email адрес:</p>
          <div style="text-align: center;">
            <a href="${verificationUrl}" class="button">Подтвердить email</a>
          </div>
          <p>Или скопируйте эту ссылку в браузер:</p>
          <p style="word-break: break-all;">${verificationUrl}</p>
          <p>Ссылка действительна в течение 24 часов.</p>
          <p>Если вы не регистрировались на нашем сайте, просто проигнорируйте это письмо.</p>
        </div>
        <div class="footer">
          <p>© ${new Date().getFullYear()} Книжный магазин. Все права защищены.</p>
        </div>
      </div>
    </body>
    </html>
  `;

  await emailTransporter.sendMail({
    from: `"Книжный магазин" <${process.env.EMAIL_USER}>`,
    to: email,
    subject: 'Подтверждение регистрации в книжном магазине',
    html,
  });
}

// ========== MIDDLEWARE ДЛЯ ПРОВЕРКИ ТОКЕНА ==========
const auth = (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');

  if (!token) {
    return res
      .status(401)
      .json({ error: 'Нет доступа. Требуется авторизация.' });
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (decoded.type !== 'access') {
      return res.status(401).json({ error: 'Неверный тип токена' });
    }
    req.userId = decoded.userId;
    next();
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      return res
        .status(401)
        .json({ error: 'Токен истёк', code: 'TOKEN_EXPIRED' });
    }
    res.status(401).json({ error: 'Неверный токен.' });
  }
};

// ========== MIDDLEWARE ДЛЯ ПРОВЕРКИ ПОДТВЕРЖДЕНИЯ EMAIL ==========
const isEmailVerified = async (req, res, next) => {
  try {
    const user = get('SELECT email_verified FROM users WHERE id = ?', [
      req.userId,
    ]);
    if (!user || !user.email_verified) {
      return res.status(403).json({
        error:
          'Email не подтверждён. Пожалуйста, подтвердите email для доступа к этой функции.',
      });
    }
    next();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
};

// ========== ТЕСТОВЫЙ МАРШРУТ ==========
app.get('/', (req, res) => {
  res.json({ message: 'Bookstore API работает!' });
});

// ========== СТАТИСТИКА ==========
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

// ========== АУТЕНТИФИКАЦИЯ ==========

app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, email, password, adminSecret } = req.body;

    // Валидация
    if (!name || !email || !password) {
      return res
        .status(400)
        .json({ error: 'Все поля обязательны для заполнения' });
    }

    const existing = get('SELECT id FROM users WHERE email = ?', [email]);
    if (existing) {
      return res
        .status(400)
        .json({ error: 'Пользователь с таким email уже существует.' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    let role = 'user';
    if (adminSecret && adminSecret === ADMIN_SECRET) {
      role = 'admin';
      console.log(`🔐 Пользователь ${email} стал АДМИНИСТРАТОРОМ!`);
    }

    // Генерируем токен для подтверждения email
    const verificationToken = crypto.randomBytes(32).toString('hex');
    const verificationExpires = new Date();
    verificationExpires.setHours(verificationExpires.getHours() + 24); // Токен действителен 24 часа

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

    const userId = result.lastInsertRowid;

    // Отправляем письмо с подтверждением
    try {
      await sendVerificationEmail(email, verificationToken);
      console.log(`✉️ Письмо с подтверждением отправлено на ${email}`);
    } catch (emailError) {
      console.error('Ошибка отправки письма:', emailError);
      // Удаляем пользователя, если письмо не отправилось
      run('DELETE FROM users WHERE id = ?', [userId]);
      return res
        .status(500)
        .json({ error: 'Не удалось отправить письмо с подтверждением' });
    }

    // Возвращаем данные пользователя (без токенов!)
    res.status(201).json({
      success: true,
      message: 'Письмо с подтверждением отправлено на ваш email',
      user: {
        id: userId,
        name: name,
        email: email,
        role: role,
      },
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ПОДТВЕРЖДЕНИЕ EMAIL
app.post('/api/auth/verify-email', async (req, res) => {
  try {
    const { token } = req.body;

    if (!token) {
      return res
        .status(400)
        .json({ error: 'Токен подтверждения не предоставлен' });
    }

    // Ищем пользователя с таким токеном
    const user = get(
      `SELECT id, name, email, role, verification_expires 
       FROM users 
       WHERE verification_token = ? AND email_verified = 0`,
      [token],
    );

    if (!user) {
      return res
        .status(400)
        .json({ error: 'Неверный или уже использованный токен подтверждения' });
    }

    // Проверяем, не истёк ли токен
    if (new Date(user.verification_expires) < new Date()) {
      return res
        .status(400)
        .json({ error: 'Срок действия токена истёк. Запросите новое письмо.' });
    }

    // Подтверждаем email
    run(
      `UPDATE users 
       SET email_verified = 1, verification_token = NULL, verification_expires = NULL 
       WHERE id = ?`,
      [user.id],
    );

    // Создаём токены после подтверждения email
    const accessToken = jwt.sign(
      { userId: user.id, type: 'access' },
      JWT_SECRET,
      {
        expiresIn: ACCESS_TOKEN_EXPIRY,
      },
    );
    const refreshToken = jwt.sign(
      { userId: user.id, type: 'refresh' },
      REFRESH_SECRET,
      {
        expiresIn: REFRESH_TOKEN_EXPIRY,
      },
    );

    // Сохраняем refresh токен в БД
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
      message: 'Email успешно подтверждён! Выполнен автоматический вход.',
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ПОВТОРНАЯ ОТПРАВКА ПИСЬМА С ПОДТВЕРЖДЕНИЕМ
app.post('/api/auth/resend-verification', async (req, res) => {
  try {
    const { email } = req.body;

    const user = get(
      'SELECT id, email_verified, name FROM users WHERE email = ?',
      [email],
    );

    if (!user) {
      return res.status(404).json({ error: 'Пользователь не найден' });
    }

    if (user.email_verified) {
      return res.status(400).json({ error: 'Email уже подтверждён' });
    }

    // Генерируем новый токен
    const newVerificationToken = crypto.randomBytes(32).toString('hex');
    const newExpires = new Date();
    newExpires.setHours(newExpires.getHours() + 24);

    run(
      'UPDATE users SET verification_token = ?, verification_expires = ? WHERE id = ?',
      [newVerificationToken, newExpires.toISOString(), user.id],
    );

    // Отправляем новое письмо
    await sendVerificationEmail(email, newVerificationToken);
    console.log(`✉️ Повторное письмо с подтверждением отправлено на ${email}`);

    res.json({ message: 'Новое письмо с подтверждением отправлено' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ВХОД (только для подтверждённых пользователей)
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    const user = get('SELECT * FROM users WHERE email = ?', [email]);
    if (!user) {
      return res.status(400).json({ error: 'Неверный email или пароль.' });
    }

    // Проверяем, подтверждён ли email
    if (!user.email_verified) {
      return res.status(403).json({
        error:
          'Email не подтверждён. Пожалуйста, проверьте почту и подтвердите регистрацию.',
        needsVerification: true,
      });
    }

    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) {
      return res.status(400).json({ error: 'Неверный email или пароль.' });
    }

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

    // Удаляем старые refresh токены пользователя
    run('DELETE FROM refresh_tokens WHERE user_id = ?', [user.id]);

    // Сохраняем новый refresh токен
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

// Middleware для проверки прав администратора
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

// Обновление токена
app.post('/api/auth/refresh', (req, res) => {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken) {
      return res.status(401).json({ error: 'Refresh токен не предоставлен' });
    }

    let decoded;
    try {
      decoded = jwt.verify(refreshToken, REFRESH_SECRET);
    } catch {
      return res
        .status(401)
        .json({ error: 'Неверный или просроченный refresh токен' });
    }

    const storedToken = get(
      'SELECT * FROM refresh_tokens WHERE token = ? AND user_id = ?',
      [refreshToken, decoded.userId],
    );

    if (!storedToken) {
      return res.status(401).json({ error: 'Refresh токен не найден' });
    }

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

// ========== КНИГИ (все маршруты с проверкой подтверждения email) ==========

// Получить все книги (публичный)
app.get('/api/books', (req, res) => {
  try {
    const { sort, genre, limit, offset } = req.query;

    let sql = 'SELECT * FROM books';
    const params = [];

    if (genre) {
      sql += ' WHERE genre = ?';
      params.push(genre);
    }

    if (sort === 'year') sql += ' ORDER BY year ASC';
    else if (sort === '-year') sql += ' ORDER BY year DESC';
    else if (sort === 'price') sql += ' ORDER BY price ASC';
    else if (sort === '-price') sql += ' ORDER BY price DESC';
    else if (sort === 'title') sql += ' ORDER BY title ASC';
    else sql += ' ORDER BY id ASC';

    if (limit !== undefined && offset !== undefined) {
      sql += ' LIMIT ? OFFSET ?';
      params.push(parseInt(limit), parseInt(offset));
    }

    const books = query(sql, params);

    let countSql = 'SELECT COUNT(*) as total FROM books';
    const countParams = [];
    if (genre) {
      countSql += ' WHERE genre = ?';
      countParams.push(genre);
    }
    const totalResult = query(countSql, countParams);
    const total = totalResult[0].total;

    res.json({
      data: books,
      total,
      limit: limit ? parseInt(limit) : null,
      offset: offset ? parseInt(offset) : null,
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Поиск книг (публичный)
app.get('/api/books/search', (req, res) => {
  try {
    const { q } = req.query;
    if (!q) {
      return res.status(400).json({ error: 'Введите поисковый запрос' });
    }

    const books = query(
      `SELECT * FROM books 
       WHERE title LIKE ? OR author LIKE ?
       ORDER BY title ASC
       LIMIT 50`,
      [`%${q}%`, `%${q}%`],
    );

    res.json(books);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Получить книгу по ID (публичный)
app.get('/api/books/:id', (req, res) => {
  try {
    const book = get('SELECT * FROM books WHERE id = ?', [req.params.id]);
    if (!book) {
      return res.status(404).json({ error: 'Книга не найдена.' });
    }
    res.json(book);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Добавить книгу (требует авторизацию и подтверждённый email)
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
        .json({ error: 'Название, автор и год обязательны.' });
    }

    const result = run(
      `INSERT INTO books (title, author, year, genre, price, cover_url, short_description, long_description)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
    if (!existing) {
      return res.status(404).json({ error: 'Книга не найдена.' });
    }

    run(
      `UPDATE books SET 
      title = ?, author = ?, year = ?, genre = ?, 
      price = ?, cover_url = ?, short_description = ?, long_description = ?
      WHERE id = ?`,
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

app.delete('/api/books/:id', auth, isEmailVerified, isAdmin, (req, res) => {
  try {
    const existing = get('SELECT cover_url FROM books WHERE id = ?', [
      req.params.id,
    ]);
    if (!existing) {
      return res.status(404).json({ error: 'Книга не найдена.' });
    }

    if (existing.cover_url) {
      const filePath = path.join(__dirname, existing.cover_url);
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }

    run('DELETE FROM books WHERE id = ?', [req.params.id]);
    res.json({ message: 'Книга успешно удалена.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
app.get('/api/favorites', auth, isEmailVerified, (req, res) => {
  try {
    const favorites = query(
      `SELECT b.* FROM books b
       JOIN favorites f ON f.book_id = b.id
       WHERE f.user_id = ?
       ORDER BY f.created_at DESC`,
      [req.userId],
    );
    res.json(favorites);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Добавить в избранное
app.post('/api/favorites/:bookId', auth, isEmailVerified, (req, res) => {
  try {
    const bookId = req.params.bookId;
    const book = get('SELECT id FROM books WHERE id = ?', [bookId]);
    if (!book) {
      return res.status(404).json({ error: 'Книга не найдена.' });
    }

    try {
      run('INSERT INTO favorites (user_id, book_id) VALUES (?, ?)', [
        req.userId,
        bookId,
      ]);
    } catch (e) {}

    res.json({ message: 'Книга добавлена в избранное.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Удалить из избранного
app.delete('/api/favorites/:bookId', auth, isEmailVerified, (req, res) => {
  try {
    const result = run(
      'DELETE FROM favorites WHERE user_id = ? AND book_id = ?',
      [req.userId, req.params.bookId],
    );

    if (result.changes === 0) {
      return res.status(404).json({ error: 'Книга не найдена в избранном.' });
    }

    res.json({ message: 'Книга удалена из избранного.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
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
// ========== ЗАПУСК СЕРВЕРА ==========
const PORT = process.env.PORT || 3001;
app.listen(PORT, async () => {
  await initDatabase();
  console.log(`
╔══════════════════════════════════════════════════════════╗
║      КНИЖНЫЙ МАГАЗИН - API СЕРВЕР ЗАПУЩЕН                ║
╠══════════════════════════════════════════════════════════╣
║  Адрес: http://localhost:${PORT}                         ║
║  База данных: SQLite (database.sqlite)                   ║
╠══════════════════════════════════════════════════════════╣
║  GET    /api/books           - все книги                 ║
║  POST   /api/auth/register   - регистрация               ║
║  POST   /api/auth/verify-email - подтверждение email     ║
║  POST   /api/auth/resend-verification - повторная отправка║
║  POST   /api/auth/login      - вход                      ║
╚══════════════════════════════════════════════════════════╝
  `);
});
