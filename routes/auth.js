import express from 'express';
import db, { createToken, hashPassword, verifyPassword } from '../db.js';
import { requireAuth } from '../authMiddleware.js';

const router = express.Router();

function publicUser(user) {
  return {
    id: String(user.id),
    email: user.email,
    name: user.name,
    age: user.age,
    dob: user.dob,
    gender: user.gender,
  };
}

function validateCredentials(email, password) {
  if (typeof email !== 'string' || !email.includes('@')) {
    return 'A valid email is required';
  }
  if (typeof password !== 'string' || password.length < 6 || password.length > 72) {
    return 'Password must be between 6 and 72 characters';
  }
  return null;
}

router.post('/register', (req, res) => {
  const email = req.body.email?.trim().toLowerCase();
  const { password, name, age, dob, gender } = req.body;
  const validationError = validateCredentials(email, password);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }

  const existingUser = db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (existingUser) {
    return res.status(409).json({ error: 'User already exists' });
  }

  const { salt, hash } = hashPassword(password);
  const result = db
    .prepare(`
      INSERT INTO users (email, password_hash, password_salt, name, age, dob, gender)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    .run(email, hash, salt, name || null, Number.isInteger(age) ? age : null, dob || null, gender || null);

  const token = createToken();
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, result.lastInsertRowid);

  res.status(201).json({
    access_token: token,
    user: publicUser(db.prepare('SELECT * FROM users WHERE id = ?').get(result.lastInsertRowid)),
  });
});

router.post('/login', (req, res) => {
  const email = req.body.email?.trim().toLowerCase();
  const { password } = req.body;
  const validationError = validateCredentials(email, password);
  if (validationError) {
    return res.status(400).json({ error: validationError });
  }

  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  if (!user || !verifyPassword(password, user.password_salt, user.password_hash)) {
    return res.status(401).json({ error: 'Invalid credentials' });
  }

  const token = createToken();
  db.prepare('INSERT INTO sessions (token, user_id) VALUES (?, ?)').run(token, user.id);

  res.json({
    access_token: token,
    user: publicUser(user),
  });
});

router.post('/logout', requireAuth, (req, res) => {
  const token = req.get('Authorization').split(' ')[1];
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token);
  res.json({ success: true });
});

router.get('/me', requireAuth, (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user) });
});

router.patch('/me', requireAuth, (req, res) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 120) : null;
  const age = Number.isInteger(req.body.age) ? req.body.age : null;
  const dob = typeof req.body.dob === 'string' ? req.body.dob.trim().slice(0, 30) : null;
  const gender = typeof req.body.gender === 'string' ? req.body.gender.trim().slice(0, 30) : null;

  db.prepare(`
    UPDATE users
    SET name = ?, age = ?, dob = ?, gender = ?
    WHERE id = ?
  `).run(name || null, age, dob || null, gender || null, req.user.id);

  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
  res.json({ user: publicUser(user) });
});

export default router;
