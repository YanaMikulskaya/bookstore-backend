const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { initDatabase, query, get, run } = require('./database');

const app = express();
const JWT_SECRET = process.env.JWT_SECRET || 'my_secret_key';
const ADMIN_SECRET = '2521920';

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

// Раздача статических файлов (чтобы картинки были доступны)
app.use('/uploads', express.static('uploads'));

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
    req.userId = decoded.userId;
    next();
  } catch (error) {
    res.status(401).json({ error: 'Неверный или просроченный токен.' });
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
    const totalUsers = get('SELECT COUNT(*) as count FROM users');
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

// Регистрация
app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, email, password, adminSecret } = req.body;

    // Проверяем, не существует ли пользователь
    const existing = get('SELECT id FROM users WHERE email = ?', [email]);
    if (existing) {
      return res
        .status(400)
        .json({ error: 'Пользователь с таким email уже существует.' });
    }

    // Хешируем пароль
    const hashedPassword = await bcrypt.hash(password, 10);

    // Проверяем, хочет ли пользователь стать админом
    let role = 'user';
    if (adminSecret && adminSecret === ADMIN_SECRET) {
      role = 'admin';
      console.log(`🔐 Пользователь ${email} стал АДМИНИСТРАТОРОМ!`);
    }

    // Создаём пользователя
    const result = run(
      'INSERT INTO users (name, email, password, role) VALUES (?, ?, ?, ?)',
      [name, email, hashedPassword, role],
    );

    // Создаём токен
    const token = jwt.sign({ userId: result.lastInsertRowid }, JWT_SECRET, {
      expiresIn: '7d',
    });

    res.json({
      token,
      user: { id: result.lastInsertRowid, name, email, role },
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

// Вход
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body;

    // Ищем пользователя
    const user = get('SELECT * FROM users WHERE email = ?', [email]);
    if (!user) {
      return res.status(400).json({ error: 'Неверный email или пароль.' });
    }

    // Проверяем пароль
    const isValid = await bcrypt.compare(password, user.password);
    if (!isValid) {
      return res.status(400).json({ error: 'Неверный email или пароль.' });
    }

    // Создаём токен
    const token = jwt.sign({ userId: user.id }, JWT_SECRET, {
      expiresIn: '7d',
    });

    res.json({
      token,
      user: { id: user.id, name: user.name, email: user.email },
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ========== КНИГИ ==========

// Получить все книги (с фильтрацией, сортировкой и ПАГИНАЦИЕЙ)
app.get('/api/books', (req, res) => {
  try {
    const { sort, genre, limit, offset } = req.query;

    let sql = 'SELECT * FROM books';
    const params = [];

    // Фильтр по жанру
    if (genre) {
      sql += ' WHERE genre = ?';
      params.push(genre);
    }

    // Сортировка
    if (sort === 'year') sql += ' ORDER BY year ASC';
    else if (sort === '-year') sql += ' ORDER BY year DESC';
    else if (sort === 'price') sql += ' ORDER BY price ASC';
    else if (sort === '-price') sql += ' ORDER BY price DESC';
    else if (sort === 'title') sql += ' ORDER BY title ASC';
    else sql += ' ORDER BY id ASC';

    // Пагинация (если переданы limit и offset)
    if (limit !== undefined && offset !== undefined) {
      sql += ' LIMIT ? OFFSET ?';
      params.push(parseInt(limit), parseInt(offset));
    }

    const books = query(sql, params);

    // Получаем общее количество (нужно для расчёта страниц на фронте)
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

// Поиск книг по названию или автору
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

// Получить книгу по ID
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

// Добавить книгу (требует авторизацию)
app.post('/api/books', auth, isAdmin, (req, res) => {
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

// Добавить книгу с обложкой (один запрос)
app.post(
  '/api/books-with-cover',
  auth,
  isAdmin,
  upload.single('cover'),
  async (req, res) => {
    try {
      const {
        title,
        author,
        year,
        genre,
        price,
        short_description,
        long_description,
      } = req.body;

      if (!title || !author || !year) {
        return res
          .status(400)
          .json({ error: 'Название, автор и год обязательны.' });
      }

      let coverUrl = null;
      if (req.file) {
        coverUrl = `/uploads/${req.file.filename}`;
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
          coverUrl,
          short_description || null,
          long_description || null,
        ],
      );

      const newBook = get('SELECT * FROM books WHERE id = ?', [
        result.lastInsertRowid,
      ]);
      res.status(201).json(newBook);
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
  },
);

// Обновить книгу (требует авторизацию)
app.put('/api/books/:id', auth, isAdmin, (req, res) => {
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

// Удалить книгу (требует авторизацию)
app.delete('/api/books/:id', auth, isAdmin, (req, res) => {
  try {
    const existing = get('SELECT cover_url FROM books WHERE id = ?', [
      req.params.id,
    ]);
    if (!existing) {
      return res.status(404).json({ error: 'Книга не найдена.' });
    }

    // Удаляем файл обложки, если он есть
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

// ========== ЗАГРУЗКА ОБЛОЖЕК ==========

// Загрузить только обложку (без создания книги)
app.post('/api/upload-cover', auth, upload.single('cover'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Файл не загружен' });
    }

    const coverUrl = `/uploads/${req.file.filename}`;
    res.json({ coverUrl, filename: req.file.filename });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Обновить обложку у существующей книги
app.put('/api/books/:id/cover', auth, async (req, res) => {
  try {
    const { coverUrl } = req.body;

    const book = get('SELECT cover_url FROM books WHERE id = ?', [
      req.params.id,
    ]);
    if (!book) {
      return res.status(404).json({ error: 'Книга не найдена.' });
    }

    // Удаляем старую обложку, если она была
    if (book.cover_url) {
      const oldFilePath = path.join(__dirname, book.cover_url);
      if (fs.existsSync(oldFilePath)) {
        fs.unlinkSync(oldFilePath);
      }
    }

    run('UPDATE books SET cover_url = ? WHERE id = ?', [
      coverUrl,
      req.params.id,
    ]);
    res.json({ message: 'Обложка обновлена', coverUrl });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ========== ИЗБРАННОЕ ==========

// Получить избранное пользователя
app.get('/api/favorites', auth, (req, res) => {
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
app.post('/api/favorites/:bookId', auth, (req, res) => {
  try {
    const bookId = req.params.bookId;

    // Проверяем, существует ли книга
    const book = get('SELECT id FROM books WHERE id = ?', [bookId]);
    if (!book) {
      return res.status(404).json({ error: 'Книга не найдена.' });
    }

    // Добавляем в избранное (если уже есть — игнорируем)
    try {
      run('INSERT INTO favorites (user_id, book_id) VALUES (?, ?)', [
        req.userId,
        bookId,
      ]);
    } catch (e) {
      // Уже в избранном — просто игнорируем
    }

    res.json({ message: 'Книга добавлена в избранное.' });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Удалить из избранного
app.delete('/api/favorites/:bookId', auth, (req, res) => {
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

// ========== ЖАНРЫ (список всех жанров) ==========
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
║  Адрес: http://localhost:${PORT}                            ║
║  База данных: SQLite (database.sqlite)                   ║
╠══════════════════════════════════════════════════════════╣
║  Основные эндпоинты:                                     ║
║  GET    /api/books           - все книги                 ║
║  GET    /api/books/:id       - книга по ID               ║
║  GET    /api/books/search?q= - поиск                     ║
║  POST   /api/auth/register   - регистрация               ║
║  POST   /api/auth/login      - вход                      ║
║  GET    /api/favorites       - избранное                 ║
║  POST   /api/upload-cover    - загрузить обложку         ║
║  POST   /api/books-with-cover- создать книгу с обложкой  ║
╚══════════════════════════════════════════════════════════╝
  `);
});
