'use strict';

const net = require('net');

const SSL_REQUEST_CODE = 80877103;
const GSSENC_REQUEST_CODE = 80877104;
const CANCEL_REQUEST_CODE = 80877102;

/**
 * Minimal PostgreSQL wire-protocol server (protocol v3) for the local Aurora
 * simulator. Supports SSLRequest/GSSENCRequest negotiation (always "no"),
 * StartupMessage, AuthenticationOk, ParameterStatus, BackendKeyData,
 * ReadyForQuery, Simple Query, and the extended protocol (Parse/Bind/Describe/
 * Execute/Close) subset used by JDBC drivers (pgjdbc) and psql.
 *
 * Uses "trust" authentication semantics locally (the Aurora cluster manager
 * validates credentials at the Data API/Management API layer).
 */
class PgServer {
  constructor({ port = 5432, host = '127.0.0.1', dbEngine = null, clusterManager = null, logger = console } = {}) {
    this.port = port;
    this.host = host;
    this.dbEngine = dbEngine;
    this.clusterManager = clusterManager;
    this.logger = logger;
    this.server = null;
    this.sockets = new Set();
  }

  start() {
    if (this.server) return Promise.resolve(this.getStatus().port);
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this._handleConnection(socket));
      server.once('error', reject);
      server.listen(this.port, this.host, () => {
        server.removeListener('error', reject);
        server.on('error', (err) => {
          if (this.logger?.error) this.logger.error(`[PG] Server error: ${err?.message || err}`);
        });
        this.server = server;
        const st = this.getStatus();
        if (this.logger?.info) this.logger.info(`[PG] PostgreSQL wire protocol ouvindo em ${st.host}:${st.port}`);
        resolve(st.port);
      });
    });
  }

  stop() {
    const server = this.server;
    if (!server) return Promise.resolve();
    for (const s of this.sockets) { try { s.destroy(); } catch (_) { /* noop */ } }
    this.sockets.clear();
    return new Promise((resolve) => server.close(() => { this.server = null; resolve(); }));
  }

  closeSessions() {
    for (const s of this.sockets) { try { s.destroy(); } catch (_) { /* noop */ } }
    this.sockets.clear();
  }

  getStatus() {
    let port = this.port;
    if (this.server?.listening) {
      const addr = this.server.address();
      if (addr && typeof addr === 'object') port = addr.port;
    }
    return { running: !!this.server?.listening, host: this.host, port, connections: this.sockets.size };
  }

  _handleConnection(socket) {
    this.sockets.add(socket);
    const state = {
      socket,
      buf: Buffer.alloc(0),
      started: false,
      dbName: 'postgres',
      user: 'postgres',
      params: {},
      txStatus: 'I',
      statements: new Map(),
      portals: new Map()
    };

    socket.on('data', (chunk) => {
      const fs = require('fs');
      fs.appendFileSync('/tmp/pg-debug.log', `[DATA] received ${chunk.length} bytes, started=${state.started}, buf_before=${state.buf.length}\n  hex: ${chunk.toString('hex')}\n`);
      state.buf = Buffer.concat([state.buf, chunk]);
      try {
        this._pump(state);
      } catch (err) {
        fs.appendFileSync('/tmp/pg-debug.log', `[ERR] ${err?.message || err}\n${err?.stack || ''}\n`);
        if (this.logger?.error) this.logger.error(`[PG] Connection error: ${err?.message || err}`);
        try { this._sendError(state, 'erro interno'); } catch (_) { /* noop */ }
      }
    });
    socket.on('error', (err) => {
      const fs = require('fs');
      fs.appendFileSync('/tmp/pg-debug.log', `[SOCKET ERROR] ${err?.message}\n`);
    });
    socket.on('close', () => { this.sockets.delete(socket); });
    socket.on('end', () => { this.sockets.delete(socket); });
  }

  _pump(state) {
    if (this.logger?.debug) this.logger.debug(`[PG] _pump: state.started=${state.started}, buf.length=${state.buf.length}`);
    for (;;) {
      if (!state.started) {
        if (state.buf.length < 4) { if (this.logger?.debug) this.logger.debug(`[PG] _pump: waiting for startup (buf.length=${state.buf.length})`); return; }
        const len = state.buf.readInt32BE(0);
        if (this.logger?.debug) this.logger.debug(`[PG] Startup: len=${len}, buf.length=${state.buf.length}`);
        if (len < 8 || len > 100000) { if (this.logger?.error) this.logger.error(`[PG] Invalid length: ${len}`); this._drop(state); return; }
        if (state.buf.length < len) { if (this.logger?.debug) this.logger.debug(`[PG] _pump: waiting for startup body (need=${len}, have=${state.buf.length})`); return; }
        const body = state.buf.slice(4, len); // corpo começa no offset 4 (depois do length)
        state.buf = state.buf.slice(len);
        const code = body.readInt32BE(0);
        if (code === SSL_REQUEST_CODE) { this._sendSslResponse(state, false); continue; }
        if (code === GSSENC_REQUEST_CODE) { this._sendSslResponse(state, true); continue; }
        if (code === CANCEL_REQUEST_CODE) { if (this.logger?.debug) this.logger.debug(`[PG] Cancel request`); this._drop(state); return; }
        if (code === 196608) { // StartupMessage v3.0
          this._parseStartup(state, body);
          if (this.logger?.debug) this.logger.debug(`[PG] Startup complete, state.started=${state.started}, buf.length=${state.buf.length}`);
          continue; // Continua para processar novas mensagens
        }
        if (this.logger?.error) this.logger.error(`[PG] Unknown startup code: ${code}`);
        this._drop(state);
        return;
      }

      if (state.buf.length < 5) { if (this.logger?.debug) this.logger.debug(`[PG] _pump: waiting for message (buf.length=${state.buf.length})`); return; }
      const type = String.fromCharCode(state.buf[0]);
      const len = state.buf.readInt32BE(1);
      if (len < 4 || len > 10 * 1024 * 1024) { if (this.logger?.error) this.logger.error(`[PG] Invalid message length: ${len}`); this._drop(state); return; }
      if (state.buf.length < 1 + len) { if (this.logger?.debug) this.logger.debug(`[PG] _pump: waiting for message body (type=${type}, need=${1 + len}, have=${state.buf.length})`); return; }
      const payload = state.buf.slice(5, 1 + len);
      state.buf = state.buf.slice(1 + len);
      if (this.logger?.debug) this.logger.debug(`[PG] Processing message: type=${type}, len=${len}, payload.length=${payload.length}`);
      this._handleMessage(state, type, payload);
    }
  }

  _drop(state) {
    try { state.socket.destroy(); } catch (_) { /* conexao ja encerrada */ }
  }

  _parseStartup(state, body) {
    const version = body.readInt32BE(0);
    state.minorVersion = version % 65536; // versao com minor no low-16 bits
    let pos = 4;
    while (pos < body.length) {
      const end = body.indexOf(0, pos);
      if (end < 0 || end === pos) break;
      const name = body.toString('utf8', pos, end);
      const valEnd = body.indexOf(0, end + 1);
      if (valEnd < 0) break;
      const value = body.toString('utf8', end + 1, valEnd);
      state.params[name] = value;
      pos = valEnd + 1;
    }
    if (state.params.database) state.dbName = state.params.database;
    if (state.params.user) state.user = state.params.user;

    this._sendAuthOk(state);
    this._sendParameterStatus(state, 'server_version', '14.0');
    this._sendParameterStatus(state, 'server_encoding', 'UTF8');
    this._sendParameterStatus(state, 'client_encoding', 'UTF8');
    this._sendParameterStatus(state, 'DateStyle', 'ISO, MDY');
    this._sendParameterStatus(state, 'TimeZone', 'UTC');
    this._sendParameterStatus(state, 'integer_datetimes', 'on');
    this._sendParameterStatus(state, 'standard_conforming_strings', 'on');
    this._sendParameterStatus(state, 'lc_collate', 'en_US.UTF-8');
    this._sendParameterStatus(state, 'lc_ctype', 'en_US.UTF-8');
    this._sendParameterStatus(state, 'is_superuser', 'on');
    this._sendBackendKeyData(state);
    this._sendReady(state);
    state.started = true;
  }

  _handleMessage(state, type, payload) {
    if (this.logger?.debug) this.logger.debug(`[PG] handleMessage: type=${type}, payload.length=${payload.length}`);
    
    switch (type) {
      case 'S': this._sendReady(state); return; // Sync -> ReadyForQuery
      case 'H': return; // Flush
      case 'X': try { state.socket.end(); } catch (_) { /* noop */ } return; // Terminate
      case 'Q': this._handleSimpleQuery(state, payload); return;
      case 'P': this._handleParse(state, payload); return;
      case 'B': this._handleBind(state, payload); return;
      case 'D': this._handleDescribe(state, payload); return;
      case 'E': this._handleExecute(state, payload); return;
      case 'C': this._handleClose(state, payload); return;
      case 'F': this._handleFunctionCall(state, payload); return;
      case 'v': this._sendNegotiateProtocolVersion(state); return;
      case 'N': return; // NoticeResponse
      case 'A': return; // NotificationResponse
      case 'c': return; // CopyDone
      case 'd': return; // CopyData
      case 'f': return; // CopyFail
      case 'G': return; // CopyInResponse
      default: 
        if (this.logger?.warn) this.logger.warn(`[PG] Unknown message type: ${type}`);
        return; // unknown: ignore
    }
  }

  _handleSimpleQuery(state, payload) {
    const sql = payload.toString('utf8').replace(/\0$/, '');
    if (!sql.trim()) { this._send(state, this._msg('I', Buffer.alloc(0))); this._sendReady(state); return; }

    const statements = this._splitStatements(sql);
    try {
      for (const stmt of statements) {
        const s = stmt.trim();
        if (!s) continue;
        this._executeAndRespond(state, s, []);
      }
    } catch (err) {
      this._sendError(state, err?.message || 'erro no processamento da query');
    }
    this._sendReady(state);
  }

  _splitStatements(sql) {
    const parts = [];
    let cur = '';
    let inSingle = false;
    for (let i = 0; i < sql.length; i++) {
      const ch = sql[i];
      if (ch === "'" && sql[i - 1] !== '\\') { inSingle = !inSingle; cur += ch; continue; }
      if (ch === ';' && !inSingle) { if (cur.trim()) parts.push(cur); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) parts.push(cur);
    return parts.length ? parts : [sql];
  }

  _normalizeSql(sql) {
    let s = String(sql || '').trim();
    s = s.replace(/;\s*$/, '');
    if (/^SET\s+/i.test(s)) return { kind: 'set' };
    if (/^SHOW\s+/i.test(s)) return { kind: 'show', sql: s };
    if (/^(BEGIN|START\s+TRANSACTION)/i.test(s)) return { kind: 'begin' };
    if (/^COMMIT/i.test(s)) return { kind: 'commit' };
    if (/^ROLLBACK/i.test(s)) return { kind: 'rollback' };
    if (/^(DISCARD\s+ALL|DEALLOCATE\s+ALL)/i.test(s)) return { kind: 'discard' };
    return { kind: 'query', sql: s };
  }

  _execSql(state, sql, params = []) {
    const norm = this._normalizeSql(sql);
    if (norm.kind === 'set' || norm.kind === 'discard') return { type: 'command', tag: 'SET' };
    if (norm.kind === 'begin') { state.txStatus = 'T'; return { type: 'command', tag: 'BEGIN' }; }
    if (norm.kind === 'commit') { state.txStatus = 'I'; return { type: 'command', tag: 'COMMIT' }; }
    if (norm.kind === 'rollback') { state.txStatus = 'I'; return { type: 'command', tag: 'ROLLBACK' }; }
    if (norm.kind === 'show') {
      const name = String(norm.sql).match(/^SHOW\s+(\S+)/i)?.[1]?.toLowerCase() || '';
      const map = {
        server_version: '14.0',
        server_encoding: 'UTF8',
        client_encoding: 'UTF8',
        datestyle: 'ISO, MDY',
        timezone: 'UTC',
        integer_datetimes: 'on',
        standard_conforming_strings: 'on',
        current_catalog: state.dbName || 'mydb',
        current_schema: 'public',
        current_user: 'admin',
        search_path: '"$user", public'
      };
      const value = map[name] ?? map[name.toLowerCase()] ?? '';
      const colName = `show_${name}`;
      return { type: 'select', columns: [{ name: colName, type: 'TEXT' }], rows: [{ [colName]: value }] };
    }

    const ctx = this._tryContextSelect(norm.sql, state);
    if (ctx) return ctx;

    const simple = this._trySimpleSelect(norm.sql);
    if (simple) return simple;

    const catalog = this._tryCatalogQuery(state, norm.sql, params);
    if (catalog) return catalog;

    if (!this.dbEngine) throw new Error('engine de banco nao disponivel');

    const dbName = state.dbName || 'postgres';
    let q = norm.sql;
    const p = [];
    if (params && params.length) {
      const ordered = [];
      q = q.replace(/\$(\d+)/g, (_m, n) => {
        const idx = parseInt(n, 10) - 1;
        ordered.push(params[idx] === undefined ? null : params[idx]);
        return '?';
      });
      p.push(...ordered);
    }
    const result = this.dbEngine.execute(dbName, q, p);
    return this._normalizeResult(result, norm.sql);
  }

  // --- catálogo virtual do PostgreSQL (tabelas que DBeaver/JDBC esperam) ---
  _pgKeywords() {
    return [
      'select','insert','update','delete','from','where','group','order','having','limit','offset',
      'as','on','and','or','not','in','is','null','like','ilike','between','exists','case','when',
      'then','else','end','join','inner','left','right','full','outer','cross','natural','using',
      'distinct','all','any','some','union','except','intersect','with','recursive','returning',
      'values','default','create','alter','drop','table','view','index','sequence','database',
      'schema','function','procedure','trigger','constraint','primary','foreign','references',
      'unique','check','cascade','restrict','if','begin','commit','rollback','transaction',
      'work','start','savepoint','release','declare','cursor','fetch','close','for','of','into',
      'grant','revoke','truncate','set','show','reset','explain','analyze','vacuum','analyze',
      'asc','desc','true','false','unknown','cast','collate','escape','do','loop','while',
      'raise','notice','exception','language','plpgsql','sql','body','returns','out','inout',
      'variadic','volatile','stable','immutable','strict','window','over','partition','rows',
      'range','preceding','following','current','row','unbounded','filter','within','lateral',
      'only','identity','generated','always','restart','identity','serial','bigserial',
      'comment','extension','domain','type','aggregate','operator','rule','policy','row',
      'security','level','tablespace','cluster','inherit','inherits','partition','attach','detach'
    ];
  }

  _pgSettingsRows() {
    const rows = [
      { name: 'application_name', setting: '', category: 'Reporting and Logging', short_desc: 'application name', context: 'user', vartype: 'string', source: 'override', boot_val: '', reset_val: '' },
      { name: 'client_encoding', setting: 'UTF8', category: 'Client Connection Defaults', short_desc: 'client encoding', context: 'user', vartype: 'string', source: 'session', boot_val: 'UTF8', reset_val: 'UTF8' },
      { name: 'datestyle', setting: 'ISO, MDY', category: 'Client Connection Defaults', short_desc: 'date style', context: 'user', vartype: 'string', source: 'default', boot_val: 'ISO, MDY', reset_val: 'ISO, MDY' },
      { name: 'default_transaction_isolation', setting: 'read committed', category: 'Client Connection Defaults', short_desc: 'transaction isolation', context: 'user', vartype: 'enum', source: 'default', boot_val: 'read committed', reset_val: 'read committed' },
      { name: 'integer_datetimes', setting: 'on', category: 'Preset Options', short_desc: 'integer datetimes', context: 'internal', vartype: 'bool', source: 'default', boot_val: 'on', reset_val: 'on' },
      { name: 'search_path', setting: '"$user", public', category: 'Client Connection Defaults', short_desc: 'schema search path', context: 'user', vartype: 'string', source: 'session', boot_val: '"$user", public', reset_val: '"$user", public' },
      { name: 'server_encoding', setting: 'UTF8', category: 'Preset Options', short_desc: 'server encoding', context: 'internal', vartype: 'string', source: 'default', boot_val: 'UTF8', reset_val: 'UTF8' },
      { name: 'server_version', setting: '14.0', category: 'Preset Options', short_desc: 'server version', context: 'internal', vartype: 'string', source: 'default', boot_val: '14.0', reset_val: '14.0' },
      { name: 'standard_conforming_strings', setting: 'on', category: 'Version and Platform Compatibility', short_desc: 'standard conforming strings', context: 'user', vartype: 'bool', source: 'default', boot_val: 'on', reset_val: 'on' },
      { name: 'timezone', setting: 'UTC', category: 'Client Connection Defaults', short_desc: 'timezone', context: 'user', vartype: 'string', source: 'session', boot_val: 'UTC', reset_val: 'UTC' }
    ];
    return rows.map((r) => ({
      name: r.name, setting: r.setting, unit: null, category: r.category,
      short_desc: r.short_desc, extra_desc: null, context: r.context,
      vartype: r.vartype, source: r.source, min_val: null, max_val: null,
      enumvals: null, boot_val: r.boot_val, reset_val: r.reset_val,
      sourcefile: null, sourceline: null, pending_restart: 'f'
    }));
  }

  _pgSettingsColumns() {
    return ['name','setting','unit','category','short_desc','extra_desc','context','vartype','source','min_val','max_val','enumvals','boot_val','reset_val','sourcefile','sourceline','pending_restart'];
  }

  _tryCatalogQuery(state, sql, params) {
    const s = String(sql || '').trim().replace(/;\s*$/, '');
    const lower = s.toLowerCase();
    const strParam = (i) => {
      const v = params && params[i];
      return v === null || v === undefined ? null : String(v);
    };

    // extrai colunas do SELECT (entre "select" e "from")
    const selectPart = s.match(/^select\s+(.+?)\s+from\s+/i)?.[1] || '*';
    const parseColumns = (fallback) => {
      if (/\*/.test(selectPart)) return fallback;
      return selectPart.split(',').map((c) => c.trim().replace(/^.*\.(\w+)$/, '$1').replace(/\s+as\s+\w+$/i, '')).filter(Boolean);
    };

    // 1) pg_get_keywords() - usado pelo DBeaver para autocomplete
    if (/from\s+pg_get_keywords\s*\(/.test(lower)) {
      const excluded = new Set();
      const m = s.match(/'\{([^']*)\}'::text\[\]/i);
      if (m) m[1].split(',').forEach((w) => excluded.add(w.trim().toLowerCase()));
      const words = this._pgKeywords().filter((w) => !excluded.has(w.toLowerCase()));
      return { type: 'select', columns: [{ name: 'string_agg', type: 'TEXT' }], rows: [{ string_agg: words.join(', ') }] };
    }

    // 2) pg_settings / pg_catalog.pg_settings
    if (/from\s+(pg_catalog\.)?pg_settings\b/.test(lower)) {
      let nameVal = null;
      const eq = lower.match(/where\s+name\s*=\s*(\$?\d+|'[^']*')/);
      if (eq) {
        if (eq[1].startsWith('$')) nameVal = strParam(parseInt(eq[1].slice(1), 10) - 1);
        else nameVal = eq[1].replace(/'/g, '');
      }
      let rows = this._pgSettingsRows();
      if (nameVal) rows = rows.filter((r) => r.name === nameVal.toLowerCase());
      const allCols = this._pgSettingsColumns();
      const cols = parseColumns(allCols);
      return {
        type: 'select',
        columns: cols.map((c) => ({ name: c, type: 'TEXT' })),
        rows: rows.map((r) => cols.reduce((o, c) => { o[c] = r[c] !== undefined ? r[c] : ''; return o; }, {}))
      };
    }

    // 4) pg_enum (vazio)
    if (/from\s+(pg_catalog\.)?pg_enum\b/.test(lower)) {
      return {
        type: 'select',
        columns: [
          { name: 'oid', type: 'INT4' },
          { name: 'enumtypid', type: 'INT4' },
          { name: 'enumsortorder', type: 'FLOAT8' },
          { name: 'enumlabel', type: 'TEXT' }
        ],
        rows: []
      };
    }

    // 6) pg_timezone_names / pg_timezone_abbrevs (subconjunto)
    if (/from\s+(pg_catalog\.)?pg_timezone_(names|abbrevs)\b/.test(lower)) {
      return {
        type: 'select',
        columns: [
          { name: 'name', type: 'TEXT' },
          { name: 'abbrev', type: 'TEXT' },
          { name: 'utc_offset', type: 'INTERVAL' },
          { name: 'is_dst', type: 'BOOL' }
        ],
        rows: [{ name: 'UTC', abbrev: 'UTC', utc_offset: '00:00:00', is_dst: 'f' }]
      };
    }

    return this._anyCatalogQuery(state, s, params);
  }

  // ---------- catálogo genérico (pg_class, pg_attribute, pg_type, information_schema...) ----------

  _sqliteTypeToPg(sqliteType) {
    const t = String(sqliteType || '').toUpperCase();
    if (t.includes('INT')) return { name: 'int8', oid: 20, len: 8, display: 'bigint', jdbc: -5 };
    if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) return { name: 'float8', oid: 701, len: 8, display: 'double precision', jdbc: 8 };
    if (t.includes('BLOB') || t.includes('BIN')) return { name: 'bytea', oid: 17, len: -1, display: 'bytea', jdbc: -2 };
    if (t.includes('NUM') || t.includes('DEC')) return { name: 'numeric', oid: 1700, len: -1, display: 'numeric', jdbc: 2 };
    if (t.includes('BOOL')) return { name: 'bool', oid: 16, len: 1, display: 'boolean', jdbc: -7 };
    if (t.includes('TIMESTAMP') || t.includes('DATETIME')) return { name: 'timestamp', oid: 1114, len: 8, display: 'timestamp', jdbc: 93 };
    if (t.includes('DATE')) return { name: 'date', oid: 1082, len: 4, display: 'date', jdbc: 91 };
    return { name: 'text', oid: 25, len: -1, display: 'text', jdbc: 12 };
  }

  _catalogTablesInDb(state) {
    const list = [];
    try {
      if (!this.dbEngine) return list;
      const db = this.dbEngine.getOrCreateDatabase(state.dbName || 'postgres');
      const rows = db.prepare("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__aurora%' ORDER BY name").all();
      rows.forEach((r) => list.push({ name: r.name, kind: r.type === 'view' ? 'v' : 'r', sql: r.sql }));
    } catch (_) { /* banco ainda não existe */ }
    return list;
  }

  _tableColumnsP(state, tableName) {
    try {
      if (!this.dbEngine) return [];
      const db = this.dbEngine.getOrCreateDatabase(state.dbName || 'postgres');
      return db.pragma(`table_info('${String(tableName).replace(/'/g, "''")}')`) || [];
    } catch (_) { return []; }
  }

  _pgClassRows(state) {
    return this._catalogTablesInDb(state).map((t, i) => {
      const natts = this._tableColumnsP(state, t.name).length;
      return {
        oid: 20000 + i, relname: t.name, relnamespace: 2200, reltype: 0, relowner: 10, relam: 2,
        relfilenode: 20000 + i, reltablespace: 0, relpages: 0, reltuples: 0, relallvisible: 0, reltoastrelid: 0,
        relhasindex: 'f', relisshared: 'f', relpersistence: 'p', relkind: t.kind, relnatts: natts,
        relchecks: 0, relhasrules: t.kind === 'v' ? 't' : 'f', relhastriggers: 'f', relhassubclass: 'f',
        relrowsecurity: 'f', relforcerowsecurity: 'f', relispopulated: 't', relreplident: 'd',
        relispartition: 'f', relrewrite: 0, relfrozenxid: '722', relminmxid: '1', relacl: null, reloptions: null,
        relpartbound: null, nspname: 'public', description: null,
        table_cat: state.dbName, table_schem: 'public', table_name: t.name,
        table_type: t.kind === 'v' ? 'VIEW' : 'TABLE', remarks: null,
        reln_live_tuples: 0, reln_dead_tuples: 0
      };
    });
  }

  _pgAttributeRows(state) {
    const out = [];
    for (const cls of this._pgClassRows(state)) {
      this._tableColumnsP(state, cls.relname).forEach((c) => {
        const t = this._sqliteTypeToPg(c.type);
        out.push({
          attrelid: cls.oid, attname: c.name, atttypid: t.oid, atttypmod: -1, attlen: t.len,
          attnum: c.cid + 1, attcacheoff: -1, attndims: 0, attbyval: 'f', attalign: 'i', attstorage: 'p',
          attnotnull: c.notnull ? 't' : 'f', atthasdef: c.dflt_value ? 't' : 'f', attisdropped: 'f',
          attidentity: '', attgenerated: '', attstattarget: -1, attcompression: '',
          typname: t.name, format_type: t.display, attdefault: c.dflt_value || null, description: null,
          nspname: 'public', relname: cls.relname, current_database: state.dbName,
          typtypmod: -1, typbasetype: 0, typtype: 'b', adsrc: null,
          table_cat: state.dbName, table_schem: 'public', table_name: cls.relname,
          column_name: c.name, data_type: t.jdbc, type_name: t.name, column_size: null,
          decimal_digits: null, nullable: c.notnull ? 0 : 1, is_nullable: c.notnull ? 'NO' : 'YES',
          ordinal_position: c.cid + 1, column_default: c.dflt_value || null
        });
      });
    }
    return out;
  }

  _pgTypeRows() {
    const defs = [
      ['bool', 16, 1, 'B'], ['bytea', 17, -1, 'U'], ['char', 18, 1, 'Z'], ['name', 19, 64, 'S'],
      ['int8', 20, 8, 'N'], ['int2', 21, 2, 'N'], ['int2vector', 22, -1, 'A'], ['int4', 23, 4, 'N'],
      ['regproc', 24, 4, 'N'], ['text', 25, -1, 'S'], ['oid', 26, 4, 'N'], ['tid', 27, 6, 'U'],
      ['xid', 28, 4, 'U'], ['cid', 29, 4, 'U'], ['oidvector', 30, -1, 'A'], ['money', 790, 8, 'N'],
      ['float4', 700, 4, 'N'], ['float8', 701, 8, 'N'], ['unknown', 705, -2, 'X'], ['macaddr', 829, -1, 'U'],
      ['inet', 869, -1, 'I'], ['cidr', 650, -1, 'I'], ['xml', 142, -1, 'U'], ['point', 600, 16, 'G'],
      ['line', 628, 24, 'G'], ['lseg', 601, 32, 'G'], ['box', 603, 32, 'G'], ['path', 602, -1, 'G'],
      ['polygon', 604, -1, 'G'], ['circle', 718, 24, 'G'], ['bpchar', 1042, -1, 'S'], ['varchar', 1043, -1, 'S'],
      ['date', 1082, 4, 'D'], ['time', 1083, 8, 'D'], ['timestamp', 1114, 8, 'D'], ['timestamptz', 1184, 8, 'D'],
      ['interval', 1186, 16, 'T'], ['timetz', 1266, 12, 'D'], ['bit', 1560, -1, 'V'], ['varbit', 1562, -1, 'V'],
      ['numeric', 1700, -1, 'N'], ['void', 2277, 4, 'P'], ['record', 2249, -1, 'P'], ['uuid', 2950, 16, 'U'],
      ['json', 114, -1, 'U'], ['jsonb', 3802, -1, 'U'], ['tsvector', 3614, -1, 'U'], ['tsquery', 3615, -1, 'U'],
      ['regclass', 2205, 4, 'N'], ['regtype', 2206, 4, 'N'], ['any', 2276, 4, 'P']
    ];
    return defs.map(([name, oid, len, cat]) => ({
      oid, typname: name, typnamespace: 2200, typowner: 10, typlen: len, typbyval: 'f', typtype: 'b',
      typcategory: cat, typispreferred: 'f', typisdefined: 't', typdelim: ',', typrelid: 0, typelem: 0,
      typarray: 0, typinput: name + 'in', typoutput: name + 'out', typreceive: name + 'recv', typsend: name + 'send',
      typmodin: '-', typmodout: '-', typanalyze: '-', typalign: 'i', typstorage: 'p', typnotnull: 'f',
      typbasetype: 0, typtypmod: -1, typndims: 0, typcollation: 0, typdefault: null, typdefaultbin: null,
      typacl: null, typdescription: null
    }));
  }

  _catalogDataFor(state, table) {
    switch (table) {
      case 'pg_class':
        return { rows: this._pgClassRows(state) };
      case 'pg_attribute':
        return { rows: this._pgAttributeRows(state) };
      case 'pg_namespace':
        return { rows: [{ oid: 2200, nspname: 'public', nspowner: 6171, nspacl: null, table_schem: 'public', table_catalog: state.dbName, table_cat: state.dbName }] };
      case 'pg_type':
        return { rows: this._pgTypeRows() };
      case 'pg_database': {
        const dbs = (this.dbEngine && this.dbEngine.listDatabases) ? this.dbEngine.listDatabases() : [state.dbName || 'postgres'];
        return {
          rows: dbs.map((d, i) => ({
            oid: 16384 + i, datname: d, datdba: 10, encoding: 6, datcollate: 'en_US.UTF-8',
            datctype: 'en_US.UTF-8', datistemplate: 'f', datallowconn: 't', datconnlimit: -1,
            datfrozenxid: '722', datminmxid: '1', dattablespace: 1663,
            table_cat: d, table_catalog: d
          }))
        };
      }
      case 'pg_roles':
        return { rows: [{ rolname: 'admin', rolsuper: 't', rolinherit: 't', rolcreaterole: 't', rolcreatedb: 't', rolcanlogin: 't', rolreplication: 'f', rolconnlimit: -1, rolbypassrls: 'f', rolvaliduntil: null, oid: 10 }] };
      case 'information_schema.tables': {
        return {
          rows: this._catalogTablesInDb(state).map((t) => ({
            table_catalog: state.dbName, table_schema: 'public', table_name: t.name,
            table_type: t.kind === 'v' ? 'VIEW' : 'BASE TABLE', self_referencing_column_name: null,
            reference_generation: null, user_defined_type_catalog: null, user_defined_type_schema: null,
            user_defined_type_name: null, is_insertable_into: 'YES', is_typed: 'NO', commit_action: null
          }))
        };
      }
      case 'information_schema.columns': {
        return { rows: this._pgAttributeRows(state).map((a) => ({
          table_catalog: state.dbName, table_schema: 'public', table_name: a.table_name,
          column_name: a.attname, ordinal_position: a.attnum, column_default: a.column_default,
          is_nullable: a.is_nullable, data_type: a.format_type, character_maximum_length: null,
          character_octet_length: null, numeric_precision: null, numeric_precision_radix: null,
          numeric_scale: null, datetime_precision: null, interval_type: null, udt_schema: 'pg_catalog',
          udt_name: a.typname, is_identity: 'NO', identity_generation: null, is_updatable: 'YES'
        })) };
      }
      case 'information_schema.schemata':
        return { rows: [{ catalog_name: state.dbName, schema_name: 'public', schema_owner: 'admin', sql_path: null }] };
      default:
        return { rows: [] };
    }
  }

  _splitSelectItems(s) {
    const items = []; let cur = ''; let depth = 0; let inStr = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (inStr) { cur += ch; if (ch === "'") inStr = false; continue; }
      if (ch === "'") { inStr = true; cur += ch; continue; }
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { if (cur.trim()) items.push(cur.trim()); cur = ''; continue; }
      cur += ch;
    }
    if (cur.trim()) items.push(cur.trim());
    return items;
  }

  _selectItemName(item) {
    let s = String(item).trim();
    const asM = s.match(/\bas\s+["]?([A-Za-z_][A-Za-z0-9_]*)["]?\s*$/i);
    if (asM) return asM[1].toLowerCase();
    s = s.replace(/::[a-z_.]+/gi, '').trim();
    const fnM = s.match(/([a-z_][a-z0-9_]*)\s*\(/i);
    if (fnM) return fnM[1].toLowerCase();
    const colM = s.match(/([a-z_][a-z0-9_]*)$/i);
    return colM ? colM[1].toLowerCase() : null;
  }

  _anyCatalogQuery(state, sql, params) {
    const lower = sql.toLowerCase();
    const SKIP = new Set([
      'int2', 'int4', 'int8', 'oid', 'name', 'text', 'char', 'varchar', 'bool', 'regclass', 'regrole',
      'regtype', 'regproc', 'regnamespace', 'pg_get_expr', 'pg_get_keywords', 'pg_get_indexdef',
      'pg_get_constraintdef', 'pg_get_viewdef', 'col_description', 'obj_description', 'shobj_description',
      'pg_table_size', 'pg_indexes_size', 'pg_total_relation_size', 'pg_relation_size',
      'pg_encoding_to_char', 'current_setting', 'pg_backend_pid', 'format_type', 'quote_ident',
      'quote_literal', 'pg_is_in_recovery', 'pg_current_wal_lsn', 'txid_current', 'pg_stat_get_live_tuples'
    ]);

    // determina a tabela principal por scoring: a tabela com mais colunas
    // características citadas na query vence (evita escolher tabelas de JOIN)
    const qualRe = /(?:pg_catalog|information_schema)\.([a-z_][a-z0-9_]*)/g;
    const candidates = []; const seen = new Set(); let m;
    while ((m = qualRe.exec(lower)) !== null) {
      if (SKIP.has(m[1])) continue;
      const isInfo = lower.slice(m.index, m.index + m[0].length).startsWith('information_schema');
      const key = isInfo ? 'information_schema.' + m[1] : m[1];
      if (!seen.has(key)) { seen.add(key); candidates.push(key); }
    }
    if (!candidates.length) {
      // busca pg_<tabela> apenas na cláusula FROM/JOIN (evita pegar pg_catalog do SELECT)
      const fromIdx = lower.search(/\bfrom\b/);
      const fromClause = fromIdx >= 0 ? lower.slice(fromIdx) : lower;
      const bareRe = /\bpg_([a-z_][a-z0-9_]*)\b/g;
      let bm;
      while ((bm = bareRe.exec(fromClause)) !== null) {
        if (bm[1] === 'catalog' || SKIP.has(bm[1])) continue;
        candidates.push('pg_' + bm[1]);
        break;
      }
    }

    // remove tabelas de JOIN puro: nunca são a tabela principal
    const JOIN_HELPERS = new Set(['pg_description', 'pg_attrdef', 'pg_depend', 'pg_rewrite', 'pg_am', 'pg_collation', 'pg_inherits', 'pg_shdescription']);
    const mainCandidates = candidates.filter((c) => !JOIN_HELPERS.has(c));
    const effective = mainCandidates.length ? mainCandidates : candidates;

    // funções de privilégio: has_table_privilege / has_schema_privilege / has_database_privilege
    if (/has_(table|schema|database)_privilege\s*\(/.test(lower)) {
      const colName = lower.match(/as\s+([a-z_][a-z0-9_]*)\s*$/i)?.[1] || 'has_table_privilege';
      return { type: 'select', columns: [{ name: colName, type: 'BOOL' }], rows: [{ [colName]: 't' }] };
    }

    // schemas de extensões (pgagent, postgis, etc.): resposta vazia bem-formada
    if (!candidates.length) {
      const dotted = lower.match(/\b(?:from|join)\s+([a-z_][a-z0-9_]*)\.[a-z_]/);
      if (dotted) {
        const schema = dotted[1];
        const EXT_SCHEMAS = ['pgagent', 'postgis', 'topology', 'tiger', 'tiger_data', 'timescaledb', 'pgsodium', 'citus', 'pgcrypto', 'anon', 'pg_stat', 'pg_temp'];
        if (schema.startsWith('pg_') || EXT_SCHEMAS.includes(schema)) {
          const selM2 = sql.match(/^select\s+(.+?)\s+from\s+/is);
          let colNames2 = null;
          if (selM2 && !/\*/.test(selM2[1])) {
            colNames2 = this._splitSelectItems(selM2[1]).map((it) => this._selectItemName(it)).filter(Boolean);
          }
          if (!colNames2 || !colNames2.length) colNames2 = ['count'];
          return { type: 'select', columns: colNames2.map((c) => ({ name: c, type: 'TEXT' })), rows: [] };
        }
      }
      return null;
    }

    const HELPERS = new Set(['pg_namespace', 'pg_description', 'pg_attrdef', 'pg_depend', 'pg_rewrite', 'pg_am', 'pg_collation', 'pg_inherits']);
    const SCORE = {
      pg_class: ['relname', 'relkind', 'relnatts', 'relhasindex', 'relnamespace', 'reltuples', 'relispartition', 'relpartbound', 'reltype', 'relowner', 'relam', 'relhasrules', 'relhastriggers', 'relpersistence', 'relreplident', 'relrowsecurity', 'reltablespace', 'relfilenode', 'relpages', 'relallvisible', 'reltoastrelid', 'relchecks', 'relhassubclass', 'relforcerowsecurity', 'relispopulated', 'relminmxid', 'relfrozenxid', 'relacl', 'reloptions'],
      pg_attribute: ['attrelid', 'attname', 'attnum', 'atttypid', 'atttypmod', 'attnotnull', 'atthasdef', 'attisdropped', 'attlen', 'attbyval', 'attalign', 'attstorage', 'attndims', 'attcacheoff', 'attgenerated', 'attidentity', 'attstattarget', 'attcompression', 'attdefault'],
      pg_type: ['typname', 'typlen', 'typbasetype', 'typtypmod', 'typcategory', 'typisdefined', 'typtype', 'typelem', 'typrelid', 'typinput', 'typoutput', 'typnamespace', 'typowner', 'typbyval', 'typdelim', 'typarray', 'typispreferred', 'typcollation', 'typndims', 'typdefault', 'typnotnull', 'typalign', 'typstorage', 'typacl', 'typsend', 'typreceive'],
      pg_namespace: ['nspname', 'nspowner', 'nspacl'],
      pg_database: ['datname', 'datallowconn', 'datdba', 'encoding', 'datcollate', 'datctype', 'datistemplate', 'datconnlimit', 'datfrozenxid', 'dattablespace', 'datminmxid'],
      pg_proc: ['proname', 'proargtypes', 'prorettype', 'prosrc', 'pronargs', 'proallargtypes', 'prokind', 'provolatile', 'prosecdef', 'proconfig', 'proacl', 'proowner', 'prolang', 'procost', 'provariadic'],
      pg_enum: ['enumtypid', 'enumlabel', 'enumsortorder'],
      pg_description: ['objoid', 'objsubid', 'classoid', 'description'],
      pg_constraint: ['conname', 'conrelid', 'contype', 'conkey', 'confrelid', 'confkey', 'condeferrable', 'condeferred', 'convalidated', 'connamespace'],
      pg_index: ['indrelid', 'indexrelid', 'indkey', 'indisunique', 'indisprimary', 'indisvalid', 'indnatts', 'indisready', 'indisclustered', 'indoption'],
      pg_attrdef: ['adrelid', 'adnum', 'adbin', 'adsrc'],
      pg_settings: ['reset_val', 'boot_val', 'setting', 'vartype', 'sourcefile', 'sourceline', 'pending_restart', 'unit', 'category', 'short_desc', 'extra_desc', 'context', 'min_val', 'max_val', 'enumvals', 'source'],
      'information_schema.tables': ['table_type', 'self_referencing_column_name', 'reference_generation', 'is_insertable_into', 'is_typed', 'commit_action', 'user_defined_type_name'],
      'information_schema.columns': ['ordinal_position', 'column_default', 'is_nullable', 'data_type', 'character_maximum_length', 'character_octet_length', 'numeric_precision', 'numeric_precision_radix', 'numeric_scale', 'datetime_precision', 'interval_type', 'is_identity', 'identity_generation', 'is_updatable', 'udt_name', 'udt_schema'],
      'information_schema.schemata': ['catalog_name', 'schema_name', 'schema_owner', 'sql_path']
    };
    let pool = effective.filter((c) => !HELPERS.has(c));
    if (!pool.length) pool = effective;
    let table = null; let bestScore = -1;
    for (const cand of pool) {
      const cols = SCORE[cand] || [];
      let score = 0;
      for (const cn of cols) if (lower.includes(cn)) score++;
      if (score > bestScore) { bestScore = score; table = cand; }
    }
    if (!table) table = pool[0];

    const data = this._catalogDataFor(state, table);
    let rows = data.rows || [];

    // extrai filtros simples do WHERE: col = $n|'lit'|num, col <> lit, col IN (...), col NOT IN (...), col > num
    const filters = [];
    const eqRe = /(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\s*(=|<>)\s*(\$\d+|'[^']*'|-?\d+|true|false)\b/g;
    while ((m = eqRe.exec(lower)) !== null) {
      let val = m[3];
      if (val.startsWith('$')) {
        const idx = parseInt(val.slice(1), 10) - 1;
        if (!params || params[idx] === undefined) continue;
        val = String(params[idx]);
      } else val = val.replace(/^'|'$/g, '');
      if (val === 'true') val = 't';
      if (val === 'false') val = 'f';
      filters.push({ col: m[1], op: m[2], val });
    }
    const inRe = /(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\s+(not\s+)?in\s*\(([^)]*)\)/g;
    while ((m = inRe.exec(lower)) !== null) {
      const values = m[3].split(',').map((v) => v.trim().replace(/^'|'$/g, '')).filter(Boolean);
      filters.push({ col: m[1], op: m[2] ? 'notin' : 'in', values });
    }
    const gtRe = /(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\s*>\s*(\d+)/g;
    while ((m = gtRe.exec(lower)) !== null) {
      filters.push({ col: m[1], op: 'gt', val: m[2] });
    }

    // LIKE / NOT LIKE
    const likeRe = /(?:[a-z_][a-z0-9_]*\.)?([a-z_][a-z0-9_]*)\s+(?:not\s+)?like\s+(\$\d+|'[^']*')/g;
    while ((m = likeRe.exec(lower)) !== null) {
      let pat = m[2];
      if (pat.startsWith('$')) {
        const idx = parseInt(pat.slice(1), 10) - 1;
        if (!params || params[idx] === undefined) continue;
        pat = String(params[idx]);
      } else pat = pat.replace(/^'|'$/g, '');
      const re = new RegExp('^' + pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
      filters.push({ col: m[1], op: /not\s+like/.test(m[0]) ? 'notlike' : 'like', val: re });
    }

    for (const f of filters) {
      if (!rows.length || !(f.col in rows[0])) continue;
      rows = rows.filter((r) => {
        const v = (r[f.col] === null || r[f.col] === undefined) ? '' : String(r[f.col]);
        if (f.op === '=') return v === f.val;
        if (f.op === '<>') return v !== f.val;
        if (f.op === 'gt') return Number(v) > Number(f.val);
        if (f.op === 'in') return f.values.includes(v);
        if (f.op === 'notin') return !f.values.includes(v);
        if (f.op === 'like') return f.val.test(v);
        if (f.op === 'notlike') return !f.val.test(v);
        return true;
      });
    }

    // colunas do SELECT (se o SELECT externo é *, usa a lista da subquery interna)
    const selM = sql.match(/^select\s+(.+?)\s+from\s+/is);
    let colNames = null;
    if (selM && !/\*/.test(selM[1])) {
      colNames = this._splitSelectItems(selM[1]).map((it) => this._selectItemName(it)).filter(Boolean);
    }
    if (!colNames || !colNames.length) {
      // SELECT * FROM (SELECT ... FROM ...): extrai os itens da subquery
      const inner = sql.match(/\bfrom\s*\(\s*select\s+([\s\S]+?)\s+from\b/i);
      if (inner && !/\*/.test(inner[1])) {
        colNames = this._splitSelectItems(inner[1]).map((it) => this._selectItemName(it)).filter(Boolean);
      }
    }
    if (!colNames || !colNames.length) {
      colNames = rows.length ? Object.keys(rows[0]) : ['oid', 'name'];
    }

    return {
      type: 'select',
      columns: colNames.map((c) => ({ name: c, type: 'TEXT' })),
      rows: rows.map((r) => colNames.reduce((o, c) => {
        o[c] = (r[c] !== undefined && r[c] !== null) ? r[c] : null;
        return o;
      }, {}))
    };
  }

  _resolveDbName(state) {
    const dbName = state.dbName || 'postgres';
    if (this.dbEngine) {
      try { this.dbEngine.getOrCreateDatabase(dbName); } catch (_) { /* ignore */ }
    }
    return dbName;
  }

  _normalizeResult(result, sql) {
    if (!result) return { type: 'command', tag: 'OK' };
    if (result.type === 'select') {
      const cols = (result.columns || []).map((c) => ({ name: c?.name || c, type: c?.type || 'TEXT' }));
      const rows = result.rows || [];
      const normRows = rows.map((r) => (Array.isArray(r)
        ? Object.fromEntries(cols.map((c, i) => [c.name, r[i]])) : r));
      return { type: 'select', columns: cols, rows: normRows };
    }
    if (result.type === 'dml') {
      const upper = String(sql || '').trim().toUpperCase();
      let tag = 'OK';
      const n = result.changes || 0;
      if (upper.startsWith('INSERT')) tag = `INSERT 0 ${n}`;
      else if (upper.startsWith('UPDATE')) tag = `UPDATE ${n}`;
      else if (upper.startsWith('DELETE')) tag = `DELETE ${n}`;
      else tag = `OK ${n}`;
      return { type: 'command', tag, changes: n };
    }
    const upper = String(sql || '').trim().toUpperCase();
    let tag = 'OK';
    if (upper.startsWith('CREATE TABLE')) tag = 'CREATE TABLE';
    else if (upper.startsWith('DROP TABLE')) tag = 'DROP TABLE';
    else if (upper.startsWith('CREATE')) tag = 'CREATE';
    else if (upper.startsWith('DROP')) tag = 'DROP';
    else if (upper.startsWith('ALTER')) tag = 'ALTER';
    return { type: 'command', tag };
  }

  _tryContextSelect(sql, state) {
    const s = String(sql || '').trim().replace(/;\s*$/, '');
    const selPart = s.match(/^select\s+(.+?)(?:\s+from\s+.*)?$/is)?.[1];
    if (!selPart) return null;
    const items = this._splitSelectItems(selPart);
    if (!items.length) return null;
    const vals = {
      'current_schema()': 'public',
      'current_schema': 'public',
      'current_catalog': (state && state.dbName) || 'mydb',
      'current_database()': (state && state.dbName) || 'postgres',
      'session_user': 'admin',
      'current_user': 'admin',
      'user': 'admin',
      'version()': 'PostgreSQL 14.0 (aws-local-simulator)'
    };
    const cols = []; const row = {};
    for (const raw of items) {
      const key = raw.toLowerCase().replace(/\s+/g, '');
      if (!(key in vals)) return null;
      const name = key.replace(/\(\)$/, '');
      cols.push({ name, type: 'TEXT' });
      row[name] = vals[key];
    }
    return { type: 'select', columns: cols, rows: [row] };
  }

  _trySimpleSelect(sql) {
    const s = String(sql || '').trim();
    let m;
    if (/^SELECT\s+1(\s+AS\s+\w+)?\s*$/i.test(s)) {
      const alias = (s.match(/AS\s+(\w+)/i) || [null, 'one'])[1];
      return { type: 'select', columns: [{ name: alias, type: 'INT4' }], rows: [{ [alias]: 1 }] };
    }
    if ((m = s.match(/^SELECT\s+version\(\s*\)\s*(?:AS\s+(\w+))?\s*$/i))) {
      const name = m[1] || 'version';
      return { type: 'select', columns: [{ name, type: 'TEXT' }], rows: [{ [name]: 'PostgreSQL 14.0 (aws-local-simulator)' }] };
    }
    if ((m = s.match(/^SELECT\s+current_database\(\s*\)\s*(?:AS\s+(\w+))?\s*$/i))) {
      const name = m[1] || 'current_database';
      return { type: 'select', columns: [{ name, type: 'TEXT' }], rows: [{ [name]: 'postgres' }] };
    }
    if ((m = s.match(/^SELECT\s+current_user\s*(?:AS\s+(\w+))?\s*$/i))) {
      const name = m[1] || 'current_user';
      return { type: 'select', columns: [{ name, type: 'TEXT' }], rows: [{ [name]: 'admin' }] };
    }
    if ((m = s.match(/^SELECT\s+current_schema\(\s*\)\s*(?:AS\s+(\w+))?\s*$/i))) {
      const name = m[1] || 'current_schema';
      return { type: 'select', columns: [{ name, type: 'TEXT' }], rows: [{ [name]: 'public' }] };
    }
    if (/^SELECT\s+pg_catalog\.version\(\)/i.test(s)) {
      return { type: 'select', columns: [{ name: 'version', type: 'TEXT' }], rows: [{ version: 'PostgreSQL 14.0 (aws-local-simulator)' }] };
    }
    if (/^SELECT\s+1\s+FROM\s+\w+/i.test(s)) {
      const alias = String(s).match(/^SELECT\s+1\s+FROM\s+[\w]+\s*(?:AS\s+(\w+))?/i)?.[1] || 'one';
      return { type: 'select', columns: [{ name: alias, type: 'INT4' }], rows: [{ [alias]: 1 }] };
    }
    return null;
  }

  _executeAndRespond(state, sql, params) {
    const result = this._execSql(state, sql, params);
    if (result.type === 'select') {
      this._send(state, this._msg('T', this._rowDescriptionBody(result.columns)));
      for (const row of result.rows) this._send(state, this._dataRowBody(result.columns, row));
      this._send(state, this._msg('C', this._commandCompleteBody(`SELECT ${result.rows.length}`)));
    } else {
      this._send(state, this._msg('C', this._commandCompleteBody(result.tag || 'OK')));
    }
    return result;
  }

  _readCString(buf, offset) {
    const end = buf.indexOf(0, offset);
    if (end < 0) return { value: buf.toString('utf8', offset), next: buf.length };
    return { value: buf.toString('utf8', offset, end), next: end + 1 };
  }

  _handleParse(state, payload) {
    let pos = 0;
    const name = this._readCString(payload, pos); pos = name.next;
    const query = this._readCString(payload, pos); pos = query.next;
    const numTypes = payload.readInt16BE(pos); pos += 2;
    const types = [];
    for (let i = 0; i < numTypes; i++) { types.push(payload.readInt32BE(pos)); pos += 4; }
    state.statements.set(name.value, { sql: query.value, types });
    this._send(state, this._msg('1', Buffer.alloc(0))); // ParseComplete
  }

  _handleBind(state, payload) {
    let pos = 0;
    const portal = this._readCString(payload, pos); pos = portal.next;
    const stmtName = this._readCString(payload, pos); pos = stmtName.next;
    const numFormats = payload.readInt16BE(pos); pos += 2;
    const formats = [];
    for (let i = 0; i < numFormats; i++) { formats.push(payload.readInt16BE(pos)); pos += 2; }
    const numParams = payload.readInt16BE(pos); pos += 2;
    const params = [];
    for (let i = 0; i < numParams; i++) {
      const len = payload.readInt32BE(pos); pos += 4;
      if (len === -1) { params.push(null); continue; }
      const raw = payload.slice(pos, pos + len); pos += len;
      const fmt = formats.length === 1 ? formats[0] : (formats[i] || 0);
      if (fmt === 0) params.push(raw.toString('utf8'));
      else if (len === 4) params.push(raw.readInt32BE(0));
      else if (len === 8) { try { params.push(Number(raw.readBigInt64BE(0))); } catch (_) { params.push(raw.toString('hex')); } }
      else if (len === 2) params.push(raw.readInt16BE(0));
      else if (len === 1) params.push(raw.readUInt8(0));
      else params.push(raw.toString('utf8'));
    }
    payload.readInt16BE(pos); pos += 2; // numero de formatos de resultado: descartado (texto)

    state.portals.set(portal.value, { sql: state.statements.get(stmtName.value)?.sql || '', params });
    this._send(state, this._msg('2', Buffer.alloc(0))); // BindComplete
  }

  _handleDescribe(state, payload) {
    const kind = String.fromCharCode(payload[0]);
    const name = this._readCString(payload, 1).value;
    try {
      if (kind === 'S') {
        this._send(state, this._msg('t', this._parameterDescriptionBody([])));
      } else if (kind === 'P') {
        const portal = state.portals.get(name) || { sql: '', params: [] };
        const norm = this._normalizeSql(portal.sql);
        let res = this._tryContextSelect(norm.sql, state)
          || (norm.kind === 'query' ? this._trySimpleSelect(norm.sql) : null);
        if (!res && norm.kind === 'show') {
          const colName = `show_${String(norm.sql).match(/^SHOW\s+(\S+)/i)?.[1]?.toLowerCase() || ''}`;
          res = { columns: [{ name: colName, type: 'TEXT' }] };
        }
        if (!res && norm.kind === 'query') {
          try { res = this._tryCatalogQuery(state, norm.sql, portal.params || []); } catch (_) { res = null; }
        }
        if (res) {
          this._send(state, this._msg('T', this._rowDescriptionBody(res.columns)));
        } else if (norm.kind === 'show') {
          const colName = `show_${String(norm.sql).match(/^SHOW\s+(\S+)/i)?.[1]?.toLowerCase() || ''}`;
          this._send(state, this._msg('T', this._rowDescriptionBody([{ name: colName, type: 'TEXT' }])));
        } else {
          this._send(state, this._msg('n', Buffer.alloc(0))); // NoData
        }
      }
    } catch (err) {
      this._sendError(state, err?.message || 'erro no describe');
    }
  }

  _handleExecute(state, payload) {
    const portalRef = this._readCString(payload, 0);
    const portalName = portalRef.value;
    const maxRows = payload.readInt32BE(portalRef.next);
    const portal = state.portals.get(portalName) || { sql: '', params: [], executed: false, result: null, rows: null };
    try {
      const result = this._executePortal(state, portal);
      if (result?.type === 'select') {
        const rows = result.rows || [];
        const limit = maxRows > 0 ? Math.min(maxRows, rows.length) : rows.length;
        const sendRows = rows.slice(0, limit);
        for (const row of sendRows) this._send(state, this._dataRowBody(result.columns, row));
        this._send(state, this._msg('C', this._commandCompleteBody(`SELECT ${sendRows.length}`)));
        if (limit >= rows.length) portal.executed = true;
        else this._send(state, this._msg('s', Buffer.alloc(0))); // PortalSuspended
      } else {
        this._send(state, this._msg('C', this._commandCompleteBody(result?.tag || 'OK')));
      }
      // ReadyForQuery só é enviado em resposta ao Sync — não enviar aqui
    } catch (err) {
      this._sendError(state, err?.message || 'erro na execucao');
    }
  }

  _executePortal(state, portal) {
    if (portal.executed && portal.result) return portal.result;
    const result = this._execSql(state, portal.sql, portal.params || []);
    portal.result = result;
    portal.executed = true;
    return result;
  }

  _handleClose(state, payload) {
    const kind = String.fromCharCode(payload[0]);
    const name = this._readCString(payload, 1).value;
    if (kind === 'S') state.statements.delete(name);
    else state.portals.delete(name);
    this._send(state, this._msg('3', Buffer.alloc(0))); // CloseComplete
  }

  _handleFunctionCall(state, payload) {
    // FunctionCall: Int32 funcOID, Int16 numArgFormats, format codes..., Int16 numArgs, args, Int16 resultFormat
    let pos = 0;
    const funcOID = payload.readInt32BE(pos); pos += 4;
    const numArgFormats = payload.readInt16BE(pos); pos += 2;
    for (let i = 0; i < numArgFormats; i++) pos += 2;
    const numArgs = payload.readInt16BE(pos); pos += 2;
    for (let i = 0; i < numArgs; i++) { const len = payload.readInt32BE(pos); pos += 4 + (len === -1 ? 0 : len); }
    const resultFormat = payload.readInt16BE(pos); pos += 2;
    void funcOID; void resultFormat;
    const body = Buffer.alloc(4);
    body.writeInt32BE(-1, 0); // null result
    this._send(state, this._msg('V', body)); // FunctionCallResponse
  }

  _sendNegotiateProtocolVersion(state) {
    const minor = state.minorVersion ?? 0;
    const body = Buffer.alloc(8);
    body.writeInt32BE(minor, 0);
    body.writeInt32BE(0, 4); // numero de opcoes nao reconhecidas
    this._send(state, this._msg('v', body));
  }

  // --- helpers de mensagem ---
  _msg(typeChar, body) {
    const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(String(body ?? ''));
    const out = Buffer.alloc(1 + 4 + bodyBuf.length);
    out.writeUInt8(typeChar.charCodeAt(0), 0);
    // Comprimento inclui: 4 (header de tamanho) + body.length (o tipo byte NÃO conta no comprimento)
    out.writeInt32BE(4 + bodyBuf.length, 1);
    bodyBuf.copy(out, 5);
    return out;
  }

  _send(state, buf) {
    const fs = require('fs');
    fs.appendFileSync('/tmp/pg-debug.log', `[SEND] ${buf.length} bytes: ${buf.toString('hex')}\n`);
    try { state.socket.write(buf); } catch (_) { /* noop */ }
  }

  _sendAuthOk(state) {
    const body = Buffer.alloc(4);
    body.writeInt32BE(0, 0);
    this._send(state, this._msg('R', body));
  }

  _sendParameterStatus(state, key, value) {
    const name = Buffer.from(String(key), 'utf8');
    const val = Buffer.from(String(value), 'utf8');
    // ParameterStatus = String(key) + '\0' + String(value) + '\0' (no length prefix!)
    const body = Buffer.alloc(name.length + 1 + val.length + 1);
    let off = 0;
    name.copy(body, off); off += name.length; body[off++] = 0;
    val.copy(body, off); off += val.length; body[off++] = 0;
    this._send(state, this._msg('S', body));
  }

  _sendBackendKeyData(state) {
    const p = Buffer.alloc(8);
    p.writeInt32BE(process.pid & 0x7fffffff, 0);
    p.writeInt32BE(1, 4);
    this._send(state, this._msg('K', p));
  }

  _sendReady(state) {
    const p = Buffer.alloc(1);
    p.writeUInt8(state.txStatus.charCodeAt(0), 0);
    this._send(state, this._msg('Z', p));
  }

  _sendParseComplete(state) { this._send(state, this._msg('1', Buffer.alloc(0))); }
  _sendBindComplete(state) { this._send(state, this._msg('2', Buffer.alloc(0))); }
  _sendCloseComplete(state) { this._send(state, this._msg('3', Buffer.alloc(0))); }
  _sendNoData(state) { this._send(state, this._msg('n', Buffer.alloc(0))); }
  _sendEmptyQuery(state) { this._send(state, this._msg('I', Buffer.alloc(0))); }

  _sendParameterDescription(state, types) {
    const body = Buffer.alloc(2 + types.length * 4);
    body.writeInt16BE(types.length, 0);
    let off = 2;
    for (const t of types) { body.writeInt32BE(t, off); off += 4; }
    this._send(state, this._msg('t', body));
  }

  _commandCompleteBody(tag) {
    // CommandComplete body = tag string + '\0' (sem prefixo de tamanho)
    return Buffer.from(`${tag}\0`, 'utf8');
  }

  _sendCommandComplete(state, tag) { this._send(state, this._msg('C', this._commandCompleteBody(tag))); }

  _sendSslResponse(state, enabled) {
    const p = Buffer.alloc(4);
    p.writeInt32BE(enabled ? 80877104 : 0, 0);
    this._send(state, this._msg('S', p));
  }

  _sendError(state, message, sqlState = 'XX000') {
    const fields = [
      { code: 'S', value: 'ERROR' },
      { code: 'V', value: 'ERROR' },
      { code: 'C', value: sqlState },
      { code: 'M', value: message || 'erro' }
    ];
    const parts = [];
    for (const f of fields) {
      // ErrorResponse field = code byte (1) + string + '\0' (sem prefixo de tamanho)
      parts.push(Buffer.from(`${f.code}${f.value}\0`, 'utf8'));
    }
    parts.push(Buffer.from([0])); // terminator
    this._send(state, this._msg('E', Buffer.concat(parts)));
    if (state.txStatus === 'T') state.txStatus = 'E';
  }

  _rowDescriptionBody(columns) {
    const cols = columns || [];
    const parts = [Buffer.alloc(2)];
    parts[0].writeInt16BE(cols.length, 0);
    for (const col of cols) {
      const nameBuf = Buffer.from(String(col?.name || 'col'), 'utf8');
      const t = this._pgType(col);
      // RowDescription field: name\0 + tableOID(4) + colAttr(2) + typeOID(4) + typeSize(2) + typeMod(4) + format(2)
      const field = Buffer.alloc(nameBuf.length + 1 + 4 + 2 + 4 + 2 + 4 + 2);
      let off = 0;
      nameBuf.copy(field, off); off += nameBuf.length; field[off++] = 0;
      field.writeInt32BE(0, off); off += 4;   // table OID
      field.writeInt16BE(0, off); off += 2;   // column attribute number
      field.writeInt32BE(t.oid, off); off += 4;
      field.writeInt16BE(t.size, off); off += 2;
      field.writeInt32BE(-1, off); off += 4;  // type modifier
      field.writeInt16BE(0, off); off += 2;   // format text
      parts.push(field);
    }
    return Buffer.concat(parts);
  }

  _pgType(col) {
    const t = String(col?.type || '').toUpperCase();
    if (t.includes('INT')) return { oid: 23, size: 4 };
    if (t.includes('REAL') || t.includes('DOUBLE') || t.includes('FLOAT') || t.includes('NUMERIC') || t.includes('DECIMAL')) return { oid: 701, size: 8 };
    if (t.includes('BOOL')) return { oid: 16, size: 1 };
    if (t.includes('DATE') || t.includes('TIME') || t.includes('TIMESTAMP')) return { oid: 1114, size: 8 };
    if (t.includes('BLOB') || t.includes('BYTEA')) return { oid: 17, size: -1 };
    return { oid: 25, size: -1 };
  }

  _dataRowBody(columns, row) {
    const cols = columns || [];
    const chunks = [Buffer.alloc(2)];
    chunks[0].writeInt16BE(cols.length, 0);
    for (const col of cols) {
      const val = row?.[col?.name];
      if (val === null || val === undefined) {
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeInt32BE(-1, 0);
        chunks.push(lenBuf);
      } else {
        const s = Buffer.from(this._formatValue(val), 'utf8');
        const lenBuf = Buffer.alloc(4);
        lenBuf.writeInt32BE(s.length, 0);
        chunks.push(lenBuf, s); // tamanho e valor separados, sem duplicar
      }
    }
    return this._msg('D', Buffer.concat(chunks));
  }

  _formatValue(val) {
    if (Buffer.isBuffer(val)) return val.toString('utf8');
    if (val instanceof Date) return val.toISOString();
    if (typeof val === 'boolean') return val ? 't' : 'f';
    if (typeof val === 'object') return JSON.stringify(val);
    return String(val);
  }
}

module.exports = { PgServer };
