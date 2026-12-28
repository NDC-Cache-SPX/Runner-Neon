// Terapkan db/schema.sql ke database Neon.
// Pakai: DATABASE_URL=... npm run db:schema
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');

if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL belum diatur. Jalankan dengan DATABASE_URL=postgresql://... npm run db:schema');
  process.exit(1);
}

const schemaPath = path.join(root, 'db', 'schema.sql');
const sql = await fs.readFile(schemaPath, 'utf8');
const useSsl = !/[?&]sslmode=disable\b/.test(process.env.DATABASE_URL);
const client = new pg.Client({
  connectionString: process.env.DATABASE_URL,
  ssl: useSsl ? { rejectUnauthorized: false } : false
});

try {
  await client.connect();
  await client.query(sql);
  console.log('Skema berhasil diterapkan ke database.');
} finally {
  await client.end();
}
