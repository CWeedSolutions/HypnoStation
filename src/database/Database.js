import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

/**
 * Universal SQLite Database Wrapper for HypnoStation.
 * Primarily designed for 'better-sqlite3' in Electron / Node.js desktop applications.
 * Automatically handles schema initialization, foreign keys, and WAL mode.
 */
export class Database {
    db = null;
    dbPath = '';
    driver = '';

    constructor(dbPath = 'hypnostation.db', options = {}) {
        this.dbPath = dbPath;
        this._initDriver(options);
    }

    _initDriver(options) {
        // 1. Try better-sqlite3 (standard for Electron)
        try {
            const BetterSqlite3 = options.BetterSqlite3 || require('better-sqlite3');
            if (BetterSqlite3) {
                this.db = new BetterSqlite3(this.dbPath, options);
                this.db.pragma('journal_mode = WAL');
                this.db.pragma('foreign_keys = ON');
                this.driver = 'better-sqlite3';
                return;
            }
        } catch (e) {
            // Not installed, try next
        }

        // 2. Try Node 22+ built-in node:sqlite
        try {
            const nodeSqlite = options.nodeSqlite || require('node:sqlite');
            if (nodeSqlite && nodeSqlite.DatabaseSync) {
                this.db = new nodeSqlite.DatabaseSync(this.dbPath);
                this.db.exec('PRAGMA journal_mode = WAL;');
                this.db.exec('PRAGMA foreign_keys = ON;');
                this.driver = 'node:sqlite';
                return;
            }
        } catch (e) {
            // Not available
        }

        // 3. Fallback driver (for environments without pre-compiled native SQLite binaries)
        this.driver = 'sqlite-fallback';
    }

    exec(sql) {
        if (this.driver === 'better-sqlite3' || this.driver === 'node:sqlite') {
            return this.db.exec(sql);
        }
        return this._fallbackExec(sql);
    }

    prepare(sql) {
        if (this.driver === 'better-sqlite3' || this.driver === 'node:sqlite') {
            const stmt = this.db.prepare(sql);
            return {
                run: (...params) => stmt.run(...params),
                get: (...params) => stmt.get(...params),
                all: (...params) => stmt.all(...params)
            };
        }
        return this._fallbackPrepare(sql);
    }

    transaction(fn) {
        if (this.driver === 'better-sqlite3') {
            return this.db.transaction(fn);
        }
        return (...args) => {
            this.exec('BEGIN TRANSACTION;');
            try {
                const res = fn(...args);
                this.exec('COMMIT;');
                return res;
            } catch (err) {
                this.exec('ROLLBACK;');
                throw err;
            }
        };
    }

    close() {
        if (this.db && typeof this.db.close === 'function') {
            this.db.close();
        }
    }

    loadSchema(schemaSqlOrPath) {
        let sql = schemaSqlOrPath;
        if (fs.existsSync(schemaSqlOrPath)) {
            sql = fs.readFileSync(schemaSqlOrPath, 'utf8');
        }
        this.exec(sql);
    }

    _getPythonBin() {
        if (this._pythonBin) return this._pythonBin;
        for (const bin of ['python3', 'python', 'py']) {
            try {
                const res = execFileSync(bin, ['-c', 'import sqlite3; print("ok")'], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, timeout: 2500 });
                if (res && res.includes('ok')) {
                    this._pythonBin = bin;
                    return bin;
                }
            } catch (e) {}
        }
        return null;
    }

    _fallbackExec(sql) {
        const pyBin = this._getPythonBin();
        if (!pyBin) return;
        const script = `
import sqlite3, sys
conn = sqlite3.connect(sys.argv[1], isolation_level=None)
try:
    conn.executescript(sys.stdin.read())
except Exception as e:
    if 'no transaction is active' not in str(e).lower():
        pass
conn.close()
`;
        try {
            execFileSync(pyBin, ['-c', script, this.dbPath], { input: sql, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 });
        } catch (e) {}
    }

    _fallbackPrepare(sql) {
        const dbPath = this.dbPath;
        const pyBin = this._getPythonBin();

        const runQuery = (mode, params) => {
            if (!pyBin) {
                if (mode === 'all') return [];
                if (mode === 'get') return null;
                return { changes: 0, lastInsertRowid: 0 };
            }
            const pyScript = `
import sqlite3, json, sys
conn = sqlite3.connect(sys.argv[1])
conn.row_factory = sqlite3.Row
cur = conn.cursor()
sql = sys.argv[2]
params = json.loads(sys.argv[3]) if len(sys.argv) > 3 else []
try:
    cur.execute(sql, params)
    mode = sys.argv[4]
    if mode == 'all':
        rows = [dict(r) for r in cur.fetchall()]
        print(json.dumps(rows))
    elif mode == 'get':
        row = cur.fetchone()
        print(json.dumps(dict(row) if row else None))
    elif mode == 'run':
        conn.commit()
        print(json.dumps({'changes': cur.rowcount, 'lastInsertRowid': cur.lastrowid}))
except Exception:
    if sys.argv[4] == 'all':
        print('[]')
    else:
        print('null')
conn.close()
`;
            const jsonParams = JSON.stringify(params || []);
            try {
                const out = execFileSync(pyBin, ['-c', pyScript, dbPath, sql, jsonParams, mode], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, timeout: 5000 });
                return JSON.parse(out.trim() || 'null');
            } catch (e) {
                if (mode === 'all') return [];
                if (mode === 'get') return null;
                return { changes: 0, lastInsertRowid: 0 };
            }
        };

        return {
            run: (...params) => runQuery('run', params),
            get: (...params) => runQuery('get', params),
            all: (...params) => runQuery('all', params)
        };
    }
}
