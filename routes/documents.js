import crypto from 'node:crypto';
import express from 'express';
import db, { defaultSheetData, parseDocument } from '../db.js';
import { requireAuth } from '../authMiddleware.js';

const router = express.Router();

function normalizeTitle(value) {
  if (typeof value !== 'string') return 'Untitled';
  const title = value.trim();
  return title.length > 0 ? title.slice(0, 120) : 'Untitled';
}

function normalizeSheetData(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return defaultSheetData();
  }

  if (Array.isArray(value.sheets)) {
    const sheets = value.sheets.map((sheet) => normalizeSheetData(sheet));
    const activeSheet = Number.isInteger(value.activeSheet) && value.activeSheet >= 0 && value.activeSheet < sheets.length
      ? value.activeSheet
      : 0;
    const names = Array.isArray(value.names)
      ? value.names.map((name) => String(name || '')).filter((name) => name.length > 0)
      : [];

    return {
      sheets,
      activeSheet,
      names: names.length === sheets.length
        ? names
        : sheets.map((_, index) => `Sheet${index + 1}`),
    };
  }

  const rows = Number.isInteger(value.rows) && value.rows > 0 ? value.rows : 100;
  const cols = Number.isInteger(value.cols) && value.cols > 0 ? value.cols : 26;
  const cells = value.cells && typeof value.cells === 'object' && !Array.isArray(value.cells)
    ? Object.fromEntries(
        Object.entries(value.cells).map(([key, cellValue]) => [String(key), String(cellValue ?? '')]),
      )
    : {};

  return { rows, cols, cells };
}

function safeFileName(title, extension) {
  const base = normalizeTitle(title)
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'spreadsheet';
  return `${base}.${extension}`;
}

function getExportSheetData(sheetData) {
  let current = sheetData || {};
  if (Array.isArray(current?.sheets) && current.sheets.length > 0) {
    const activeSheet = Number.isInteger(current.activeSheet) && current.activeSheet >= 0 && current.activeSheet < current.sheets.length
      ? current.activeSheet
      : 0;
    current = current.sheets[activeSheet] || {};
  }
  return current;
}

function cellRows(sheetData) {
  const current = getExportSheetData(sheetData);
  const cells = current?.cells && typeof current.cells === 'object' ? current.cells : {};
  let maxRow = 0;
  let maxCol = 0;

  for (const key of Object.keys(cells)) {
    const [rowPart, colPart] = key.split(':');
    const row = Number.parseInt(rowPart, 10);
    const col = Number.parseInt(colPart, 10);
    if (Number.isInteger(row) && row >= 0) maxRow = Math.max(maxRow, row);
    if (Number.isInteger(col) && col >= 0) maxCol = Math.max(maxCol, col);
  }

  return Array.from({ length: maxRow + 1 }, (_, row) =>
    Array.from({ length: maxCol + 1 }, (_, col) => String(cells[`${row}:${col}`] ?? '')),
  );
}

function escapeHtml(value) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function findOwnedDocument(id, userId) {
  return db
    .prepare('SELECT * FROM documents WHERE id = ? AND user_id = ?')
    .get(id, userId);
}

router.get('/public/:token', (req, res) => {
  const doc = db
    .prepare('SELECT id, title, starred, sheet_data, share_token, created_at, updated_at FROM documents WHERE share_token = ?')
    .get(req.params.token);

  if (!doc) return res.status(404).json({ error: 'Document not found' });
  res.json(parseDocument(doc));
});

router.get('/public/:token/download/excel', (req, res) => {
  const doc = db
    .prepare('SELECT title, sheet_data FROM documents WHERE share_token = ?')
    .get(req.params.token);

  if (!doc) return res.status(404).json({ error: 'Document not found' });

  const rows = cellRows(normalizeSheetData(JSON.parse(doc.sheet_data)));
  const tableRows = rows
    .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`)
    .join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"></head><body><table>${tableRows}</table></body></html>`;

  res
    .set({
      'Content-Type': 'application/vnd.ms-excel; charset=utf-8',
      'Content-Disposition': `attachment; filename="${safeFileName(doc.title, 'xls')}"`,
    })
    .send(html);
});

router.use(requireAuth);

router.get('/', (req, res) => {
  const rows = db
    .prepare(`
      SELECT id, title, starred, sheet_data, share_token, created_at, updated_at
      FROM documents
      WHERE user_id = ?
      ORDER BY datetime(updated_at) DESC
    `)
    .all(req.user.id);

  res.json(rows.map(parseDocument));
});

router.get('/:id', (req, res) => {
  const doc = findOwnedDocument(req.params.id, req.user.id);
  if (!doc) return res.status(404).json({ error: 'Document not found' });
  res.json(parseDocument(doc));
});

router.post('/', (req, res) => {
  const title = normalizeTitle(req.body.title);
  const sheetData = normalizeSheetData(req.body.sheet_data);
  const starred = req.body.starred === true ? 1 : 0;
  const shareToken = crypto.randomBytes(18).toString('base64url');

  const result = db
    .prepare(`
      INSERT INTO documents (user_id, title, starred, sheet_data, share_token)
      VALUES (?, ?, ?, ?, ?)
    `)
    .run(req.user.id, title, starred, JSON.stringify(sheetData), shareToken);

  const doc = findOwnedDocument(result.lastInsertRowid, req.user.id);
  res.status(201).json(parseDocument(doc));
});

router.patch('/:id', (req, res) => {
  const doc = findOwnedDocument(req.params.id, req.user.id);
  if (!doc) return res.status(404).json({ error: 'Document not found' });

  const nextTitle = Object.prototype.hasOwnProperty.call(req.body, 'title')
    ? normalizeTitle(req.body.title)
    : doc.title;
  const nextStarred = Object.prototype.hasOwnProperty.call(req.body, 'starred')
    ? (req.body.starred === true ? 1 : 0)
    : doc.starred;
  const nextSheetData = Object.prototype.hasOwnProperty.call(req.body, 'sheet_data')
    ? normalizeSheetData(req.body.sheet_data)
    : JSON.parse(doc.sheet_data);

  db
    .prepare(`
      UPDATE documents
      SET title = ?, starred = ?, sheet_data = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND user_id = ?
    `)
    .run(nextTitle, nextStarred, JSON.stringify(nextSheetData), req.params.id, req.user.id);

  res.json(parseDocument(findOwnedDocument(req.params.id, req.user.id)));
});

router.delete('/:id', (req, res) => {
  const result = db
    .prepare('DELETE FROM documents WHERE id = ? AND user_id = ?')
    .run(req.params.id, req.user.id);

  if (result.changes === 0) return res.status(404).json({ error: 'Document not found' });
  res.json({ success: true });
});

export default router;
