const { initDatabase, query } = require('./database');

async function viewDB() {
  await initDatabase();

  console.log('\n📚 ВСЕ КНИГИ:\n');
  const books = query(
    'SELECT id, title, author, year, genre, price, cover_url FROM books',
  );

  books.forEach((book) => {
    console.log(`ID: ${book.id}`);
    console.log(`   Название: ${book.title}`);
    console.log(`   Автор: ${book.author}`);
    console.log(`   Год: ${book.year}`);
    console.log(`   Жанр: ${book.genre}`);
    console.log(`   Цена: ${book.price} ₽`);
    console.log(`   Обложка: ${book.cover_url || '❌ нет'}`);
    console.log('---');
  });

  console.log(`\n📊 Всего книг: ${books.length}`);

  const withCovers = books.filter((b) => b.cover_url).length;
  console.log(`📸 С обложками: ${withCovers}`);
  console.log(`📄 Без обложек: ${books.length - withCovers}`);

  process.exit();
}

viewDB();
