import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import authRoutes from './routes/auth.js';
import documentsRoutes from './routes/documents.js';
import db, { parseDocument } from './db.js';

dotenv.config({ quiet: true });

const app = express();
const port = Number(process.env.PORT || 3000);
const allowedOrigin = process.env.CORS_ORIGIN || '*';

app.use(cors({ origin: allowedOrigin }));
app.use(express.json({ limit: '2mb' }));

app.use('/api/auth', authRoutes);
app.use('/api/documents', documentsRoutes);

app.get('/', (req, res) => {
  res.json({ message: 'Backend server is running' });
});

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function escapeXml(value) {
  return escapeHtml(value);
}

function safeFileName(title, extension) {
  const base = String(title || 'spreadsheet')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 80) || 'spreadsheet';
  return `${base}.${extension}`;
}

function colorToHex(value, fallback) {
  if (!Number.isInteger(value)) return fallback;
  return value.toString(16).padStart(8, '0').slice(2).toUpperCase();
}

function cssColor(value, fallback) {
  return `#${colorToHex(value, fallback)}`;
}

function getSharedDocument(token) {
  const row = db
    .prepare('SELECT id, title, starred, sheet_data, share_token, created_at, updated_at FROM documents WHERE share_token = ?')
    .get(token);

  return row ? parseDocument(row) : null;
}

function sheetMatrix(doc) {
  const sheetData = getSheetData(doc);
  const cells = sheetData.cells || {};
  const formats = sheetData.formats || {};
  const rows = Math.min(Number(sheetData.rows) || 100, 200);
  const cols = Math.min(Number(sheetData.cols) || 26, 26);
  let maxRow = 20;
  let maxCol = 8;

  for (const key of Object.keys(cells)) {
    const [rawRow, rawCol] = key.split(':');
    const rowIndex = Number(rawRow);
    const colIndex = Number(rawCol);
    if (Number.isInteger(rowIndex)) maxRow = Math.max(maxRow, rowIndex);
    if (Number.isInteger(colIndex)) maxCol = Math.max(maxCol, colIndex);
  }

  maxRow = Math.min(maxRow, rows - 1);
  maxCol = Math.min(maxCol, cols - 1);

  return Array.from({ length: maxRow + 1 }, (_, rowIndex) =>
    Array.from({ length: maxCol + 1 }, (_, colIndex) => {
      const key = `${rowIndex}:${colIndex}`;
      return {
        value: String(cells[key] || ''),
        format: formats[key] && typeof formats[key] === 'object' ? formats[key] : {},
      };
    }),
  );
}

function getSheetData(doc) {
  let sheetData = doc.sheet_data || {};
  if (Array.isArray(sheetData?.sheets) && sheetData.sheets.length > 0) {
    const active = Number.isInteger(sheetData.activeSheet)
      ? sheetData.activeSheet
      : 0;
    sheetData = sheetData.sheets[Math.min(active, sheetData.sheets.length - 1)] || {};
  }
  return sheetData;
}

function sheetRows(doc) {
  return sheetMatrix(doc).map((row) => row.map((cell) => cell.value));
}

function columnName(index) {
  let name = '';
  let cursor = index;
  do {
    name = String.fromCharCode(65 + (cursor % 26)) + name;
    cursor = Math.floor(cursor / 26) - 1;
  } while (cursor >= 0);
  return name;
}

function escapePdfText(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('(', '\\(').replaceAll(')', '\\)');
}

function htmlCellStyle(format = {}) {
  const styles = [];
  if (format.bold === true) styles.push('font-weight:700');
  if (format.italic === true) styles.push('font-style:italic');
  if (format.underline === true) styles.push('text-decoration:underline');
  if (Number.isInteger(format.fontSize)) styles.push(`font-size:${Math.max(8, Math.min(format.fontSize, 30))}px`);
  if (format.alignment === 'center' || format.alignment === 'right') styles.push(`text-align:${format.alignment}`);
  if (Number.isInteger(format.textColor)) styles.push(`color:${cssColor(format.textColor, '202124')}`);
  if (Number.isInteger(format.fillColor)) styles.push(`background:${cssColor(format.fillColor, 'FFFFFF')}`);
  if (format.border === true) styles.push('border:2px solid #202124');
  return styles.length ? ` style="${styles.join(';')}"` : '';
}

function crc32(buffer) {
  let crc = -1;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ -1) >>> 0;
}

function zipDateTime(date = new Date()) {
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

function zipStore(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const { time, day } = zipDateTime();

  for (const file of files) {
    const name = Buffer.from(file.name);
    const data = Buffer.from(file.content);
    const crc = crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    name.copy(local, 30);
    locals.push(local, data);

    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    name.copy(central, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }

  const centralSize = centrals.reduce((total, part) => total + part.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

function xlsxCellRef(row, col) {
  return `${columnName(col)}${row + 1}`;
}

function styleKey(format = {}) {
  return JSON.stringify({
    bold: format.bold === true,
    italic: format.italic === true,
    underline: format.underline === true,
    fontSize: Number.isInteger(format.fontSize) ? format.fontSize : 11,
    textColor: colorToHex(format.textColor, '202124'),
    fillColor: Number.isInteger(format.fillColor) ? colorToHex(format.fillColor, 'FFFFFF') : null,
    alignment: format.alignment || 'left',
    border: format.border === true,
  });
}

function buildStyles(styleFormats) {
  const fonts = ['<font><sz val="11"/><color rgb="FF202124"/><name val="Arial"/></font>'];
  const fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
  const borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
  const xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
  const styleIds = new Map([['default', 0]]);

  for (const [key, format] of styleFormats.entries()) {
    const fontId = fonts.length;
    fonts.push(
      `<font><sz val="${Number.isInteger(format.fontSize) ? format.fontSize : 11}"/>${format.bold === true ? '<b/>' : ''}${format.italic === true ? '<i/>' : ''}${format.underline === true ? '<u/>' : ''}<color rgb="FF${colorToHex(format.textColor, '202124')}"/><name val="Arial"/></font>`,
    );

    let fillId = 0;
    if (Number.isInteger(format.fillColor)) {
      fillId = fills.length;
      const fill = colorToHex(format.fillColor, 'FFFFFF');
      fills.push(`<fill><patternFill patternType="solid"><fgColor rgb="FF${fill}"/><bgColor indexed="64"/></patternFill></fill>`);
    }

    let borderId = 0;
    if (format.border === true) {
      borderId = borders.length;
      borders.push('<border><left style="thin"><color rgb="FF202124"/></left><right style="thin"><color rgb="FF202124"/></right><top style="thin"><color rgb="FF202124"/></top><bottom style="thin"><color rgb="FF202124"/></bottom><diagonal/></border>');
    }

    const alignment = format.alignment === 'center' || format.alignment === 'right' ? format.alignment : 'left';
    styleIds.set(key, xfs.length);
    xfs.push(`<xf numFmtId="0" fontId="${fontId}" fillId="${fillId}" borderId="${borderId}" xfId="0" applyFont="1" applyFill="${fillId ? 1 : 0}" applyBorder="${borderId ? 1 : 0}" applyAlignment="1"><alignment horizontal="${alignment}" vertical="center"/></xf>`);
  }

  return {
    styleIds,
    xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><fonts count="${fonts.length}">${fonts.join('')}</fonts><fills count="${fills.length}">${fills.join('')}</fills><borders count="${borders.length}">${borders.join('')}</borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${xfs.length}">${xfs.join('')}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
  };
}

function buildXlsx(doc) {
  const matrix = sheetMatrix(doc);
  const styleFormats = new Map();
  for (const row of matrix) {
    for (const cell of row) {
      const key = styleKey(cell.format);
      if (key !== styleKey({})) styleFormats.set(key, cell.format);
    }
  }
  const { styleIds, xml: stylesXml } = buildStyles(styleFormats);
  const sheetData = matrix
    .map((row, rowIndex) => {
      const cells = row
        .map((cell, colIndex) => {
          const styleId = styleIds.get(styleKey(cell.format)) || 0;
          return `<c r="${xlsxCellRef(rowIndex, colIndex)}"${styleId ? ` s="${styleId}"` : ''} t="inlineStr"><is><t>${escapeXml(cell.value)}</t></is></c>`;
        })
        .join('');
      return `<row r="${rowIndex + 1}">${cells}</row>`;
    })
    .join('');

  return zipStore([
    { name: '[Content_Types].xml', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>' },
    { name: '_rels/.rels', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
    { name: 'xl/workbook.xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${escapeXml(doc.title).slice(0, 31) || 'Sheet1'}" sheetId="1" r:id="rId1"/></sheets></workbook>` },
    { name: 'xl/_rels/workbook.xml.rels', content: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' },
    { name: 'xl/worksheets/sheet1.xml', content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetData}</sheetData></worksheet>` },
    { name: 'xl/styles.xml', content: stylesXml },
  ]);
}

function buildPdf(title, rows) {
  const lines = [title, '', ...rows.map((row) => row.join('    '))].slice(0, 42);
  const text = lines
    .map((line, index) => `BT /F1 9 Tf 36 ${550 - index * 13} Td (${escapePdfText(line).slice(0, 150)}) Tj ET`)
    .join('\n');
  const objects = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj',
    '4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj',
    `5 0 obj << /Length ${Buffer.byteLength(text)} >> stream\n${text}\nendstream endobj`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const object of objects) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${object}\n`;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return Buffer.from(pdf);
}

app.get('/view/:token/download/xls', (req, res) => {
  const doc = getSharedDocument(req.params.token);
  if (!doc) return res.status(404).send('Spreadsheet not found');

  const tableRows = sheetRows(doc)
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

app.get('/view/:token/download/pdf', (req, res) => {
  const doc = getSharedDocument(req.params.token);
  if (!doc) return res.status(404).send('Spreadsheet not found');

  res
    .set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${safeFileName(doc.title, 'pdf')}"`,
    })
    .send(buildPdf(doc.title, sheetRows(doc)));
});

app.get('/view/:token/download/xlsx', (req, res) => {
  const doc = getSharedDocument(req.params.token);
  if (!doc) return res.status(404).send('Spreadsheet not found');

  res
    .set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${safeFileName(doc.title, 'xlsx')}"`,
    })
    .send(buildXlsx(doc));
});

app.get('/view/:token', (req, res) => {
  const doc = getSharedDocument(req.params.token);

  if (!doc) {
    return res.status(404).send('<h1>Spreadsheet not found</h1>');
  }

  const matrix = sheetMatrix(doc);
  const headerCells = Array.from({ length: matrix[0]?.length || 1 }, (_, col) => `<th>${columnName(col)}</th>`).join('');
  const bodyRows = matrix.map((row, rowIndex) => {
    const dataCells = row.map((cell) => `<td${htmlCellStyle(cell.format)}>${escapeHtml(cell.value)}</td>`).join('');
    return `<tr><th>${rowIndex + 1}</th>${dataCells}</tr>`;
  }).join('');
  const pdfUrl = `/view/${encodeURIComponent(req.params.token)}/download/pdf`;
  const xlsUrl = `/view/${encodeURIComponent(req.params.token)}/download/xls`;
  const xlsxUrl = `/view/${encodeURIComponent(req.params.token)}/download/xlsx`;

  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(doc.title)} - View Only</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, system-ui, sans-serif; background: #eff0ff; color: #202124; }
    .top { position: sticky; top: 0; z-index: 5; background: transparent; }
    header { display: flex; align-items: center; gap: 14px; padding: 14px 16px 8px; }
    h1 { flex: 1; min-width: 0; margin: 0; font-size: 20px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .badge { padding: 6px 10px; border-radius: 999px; background: #e8f0fe; color: #1a73e8; font-size: 12px; font-weight: 700; letter-spacing: 0.02em; }
    .logo { width: 34px; height: 34px; border-radius: 12px; display: grid; place-items: center; color: #fff; background: #6c63ff; font-weight: 700; font-size: 14px; }
    .menu { display: flex; flex-wrap: wrap; gap: 8px; padding: 0 16px 10px; }
    .menu button, .menu a { border: 1px solid transparent; border-radius: 12px; background: #fff; color: #202124; padding: 8px 12px; font-size: 13px; text-decoration: none; white-space: nowrap; cursor: pointer; transition: background 0.2s ease, border-color 0.2s ease; }
    .menu button:hover, .menu a:hover { background: #eef2ff; border-color: #d7dbff; }
    .menu button[disabled], .menu a[disabled] { opacity: 0.5; cursor: not-allowed; }
    .dropdown { position: relative; }
    .dropdown-content { display: none; position: absolute; top: 38px; left: 0; min-width: 220px; background: #fff; border: 1px solid #dadce0; border-radius: 12px; box-shadow: 0 16px 32px rgba(60, 64, 67, 0.16); padding: 8px 0; z-index: 10; }
    .dropdown:hover .dropdown-content { display: grid; }
    .dropdown-content a, .dropdown-content button { text-align: left; width: 100%; border: 0; background: transparent; color: #202124; padding: 10px 14px; font-size: 13px; cursor: pointer; }
    .dropdown-content a:hover, .dropdown-content button:hover { background: #f1f3f4; }
    .toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 12px 16px; background: #fff; border-top: 1px solid #e3e7f0; border-bottom: 1px solid #e3e7f0; }
    .tool { border: 1px solid #d7dbff; border-radius: 12px; background: #fff; color: #202124; min-width: 44px; min-height: 38px; padding: 0 12px; font-size: 13px; cursor: pointer; transition: background 0.2s ease, border-color 0.2s ease; }
    .tool:hover { background: #eef2ff; border-color: #cfd7ff; }
    .toolbar .status { margin-left: auto; color: #5f6368; font-size: 12px; white-space: nowrap; }
    .content { max-width: 1280px; margin: 0 auto; padding: 0 0 20px; }
    main { overflow: auto; padding: 0 16px 24px; }
    table { width: 100%; border-collapse: collapse; background: #fff; border-radius: 18px; overflow: hidden; box-shadow: 0 8px 24px rgba(108, 99, 255, 0.08); }
    thead th, tbody td { min-width: 100px; border: 1px solid #dde1eb; padding: 10px 12px; text-align: left; vertical-align: middle; white-space: pre-wrap; word-break: break-word; }
    thead th { position: sticky; top: 0; background: #f6f7ff; color: #202124; font-weight: 700; font-size: 13px; z-index: 3; }
    tbody td { background: #fff; color: #202124; }
    tbody tr:hover td { background: #f5f6ff; }
    tr th:first-child, td:first-child { position: sticky; left: 0; z-index: 2; background: #f4f5ff; min-width: 48px; text-align: center; }
    tr th:first-child { z-index: 4; }
    @media print { .top, .toolbar, .menu { display: none; } main { height: auto; padding: 0; } table { margin: 0; } }
  </style>
</head>
<body>
  <div class="top">
    <header>
      <div class="logo">S</div>
      <h1>${escapeHtml(doc.title)}</h1>
      <span class="badge">View only</span>
    </header>
    <nav class="menu">
      <div class="dropdown">
        <button>File</button>
        <div class="dropdown-content">
          <a href="${pdfUrl}">Download PDF</a>
          <a href="${xlsxUrl}">Download .xlsx</a>
          <a href="${xlsUrl}">Download .xls</a>
          <button onclick="window.print()">Print / Save as PDF</button>
        </div>
      </div>
      <button onclick="navigator.clipboard && navigator.clipboard.writeText(location.href)">Share link</button>
      <button disabled>Edit</button>
      <button disabled>View</button>
      <button disabled>Insert</button>
      <button disabled>Format</button>
      <button disabled>Data</button>
      <button disabled>Tools</button>
      <button disabled>Help</button>
    </nav>
    <div class="toolbar">
      <a class="tool" href="${pdfUrl}" title="Download PDF">PDF</a>
      <a class="tool" href="${xlsxUrl}" title="Download .xlsx">XLSX</a>
      <a class="tool" href="${xlsUrl}" title="Download .xls">XLS</a>
      <button class="tool" onclick="window.print()" title="Print">Print</button>
      <span class="status">Shared spreadsheet - view only</span>
    </div>
  </div>
  <main>
    <table>
      <thead><tr><th></th>${headerCells}</tr></thead>
      <tbody>${bodyRows}</tbody>
    </table>
  </main>
</body>
</html>`);
});

export default app;

const currentFile = fileURLToPath(import.meta.url);
const launchedFile = process.argv[1] ? path.resolve(process.argv[1]) : '';

if (currentFile === launchedFile) {
  app.listen(port, () => {
    console.log(`Server running on port ${port}`);
  });
}
