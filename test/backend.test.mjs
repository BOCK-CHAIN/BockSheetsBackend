import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sheets-backend-'));
process.env.SQLITE_PATH = path.join(tempDir, 'test.sqlite');
process.env.PORT = '0';

const { default: app } = await import('../server.js');

function request(baseUrl, pathName, { token, method = 'GET', body } = {}) {
  return fetch(`${baseUrl}${pathName}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

const server = http.createServer(app);

try {
  await new Promise((resolve) => server.listen(0, resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/api`;

  const unauthenticated = await request(baseUrl, '/documents');
  assert.equal(unauthenticated.status, 401);

  const register = await request(baseUrl, '/auth/register', {
    method: 'POST',
    body: { email: 'owner@example.com', password: 'password123' },
  });
  assert.equal(register.status, 201);
  const owner = await register.json();
  assert.ok(owner.access_token);

  const create = await request(baseUrl, '/documents', {
    token: owner.access_token,
    method: 'POST',
    body: {
      title: 'Budget',
      starred: true,
      sheet_data: { rows: 2, cols: 2, cells: { '0:0': '42' } },
    },
  });
  assert.equal(create.status, 201);
  const created = await create.json();
  assert.equal(created.title, 'Budget');
  assert.equal(created.starred, true);
  assert.equal(created.sheet_data.cells['0:0'], '42');
  assert.ok(created.share_token);

  const publicDoc = await request(baseUrl, `/documents/public/${created.share_token}`);
  assert.equal(publicDoc.status, 200);
  assert.equal((await publicDoc.json()).id, created.id);

  const viewOnlyPage = await fetch(`http://127.0.0.1:${port}/view/${created.share_token}`);
  assert.equal(viewOnlyPage.status, 200);
  const viewHtml = await viewOnlyPage.text();
  assert.match(viewHtml, /View only/);
  assert.match(viewHtml, /Budget/);

  const secondUser = await request(baseUrl, '/auth/register', {
    method: 'POST',
    body: { email: 'other@example.com', password: 'password123' },
  });
  const other = await secondUser.json();

  const forbiddenDoc = await request(baseUrl, `/documents/${created.id}`, {
    token: other.access_token,
  });
  assert.equal(forbiddenDoc.status, 404);

  console.log('Backend SQLite smoke test passed');
} finally {
  await new Promise((resolve) => server.close(resolve));
}
