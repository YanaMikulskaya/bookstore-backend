const { initDatabase, run, query } = require('./database');

async function addCoverColumn() {
  console.log('🔄 Инициализация базы данных...');
  await initDatabase();

  try {
    console.log('🔄 Добавляем поле cover_url...');
    run('ALTER TABLE books ADD COLUMN cover_url TEXT');
    console.log('✅ Поле cover_url успешно добавлено!');
  } catch (error) {
    console.log('ℹ️ Поле cover_url, возможно, уже существует:', error.message);
  }

  // Проверяем структуру таблицы
  const columns = query('PRAGMA table_info(books)');
  console.log('\n📋 Текущие поля в таблице books:');
  columns.forEach((col) => {
    console.log(`   - ${col.name} (${col.type})`);
  });

  process.exit();
}

addCoverColumn();
