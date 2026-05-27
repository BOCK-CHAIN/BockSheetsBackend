# Bock Sheets Backend

This folder contains the Node.js/Express backend for the Bock Sheets app.

## Setup

1. Open a terminal in `backend`
2. Install dependencies:

```powershell
npm install
```

3. Create a `.env` file by copying the sample:

```powershell
copy .env.example .env
```

4. Start the backend server:

```powershell
npm start
```

## Default configuration

The backend uses a local SQLite database by default. If `SQLITE_PATH` is not set, the database file is created in `backend/data/sheets.sqlite`.

### Environment variables

```env
PORT=3000
SQLITE_PATH=./data/sheets.sqlite
```

## API base URL

When running locally, use:

```text
http://127.0.0.1:3000/api
```

## Notes

- Do not commit `.env`
- `node_modules/` is ignored by `.gitignore`
- Use `npm test` to run backend smoke tests
