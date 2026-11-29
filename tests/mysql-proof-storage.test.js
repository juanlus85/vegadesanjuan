import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// Ni siquiera el pool importado conoce la URL de una base gestionada. Sus dos
// métodos utilizados se sustituyen por mocks antes de cada operación.
process.env.DATABASE_URL = 'mysql://unit:unit@127.0.0.1:1/no_database';
const { default: db } = await import('../server/lib/db.js');
const { storeMysqlProof, fetchMysqlProof, readLockedProofQuota, MAX_MYSQL_PROOF_BYTES, MAX_MYSQL_FAMILY_PROOFS,
  MAX_MYSQL_FAMILY_PROOF_BYTES } = await import('../server/lib/mysql-proof-storage.js');

const pdf = Buffer.from('%PDF-1.7\ncontenido privado');
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const input = (body = pdf, mime = 'application/pdf') => ({ body, mime, name: '../recibo\r\n.pdf', userId: 11, familyId: 21 });
const sha = body => createHash('sha256').update(body).digest('hex');
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const sqlText = sql => sql.replace(/\s+/g, ' ').trim();
const isStorageError = error => error?.status === 503 && error?.code === 'TRANSFER_PROOF_STORAGE' && !error.message.includes('PRIVADO');
const isUnknown = error => error?.status === 503 && error?.code === 'TRANSFER_PROOF_COMMIT_UNKNOWN' &&
  /^[a-f0-9-]{36}$/.test(error.proofId) && /No se pudo determinar/.test(error.message);

function fakePool() {
  const state = {
    proofs: new Map(), data: new Map(), locks: new Map(), sql: [], transactions: [],
    users: new Map([[11, { id: 11, family_id: 21, role: 'member', active: true }],
      [12, { id: 12, family_id: 21, role: 'member', active: false }],
      [13, { id: 13, family_id: 21, role: 'admin', active: true }],
      [14, { id: 14, family_id: 22, role: 'member', active: true }]]),
    families: new Set([21, 22]), familyStatus: 'pending', commitBehavior: 'normal', connectionCount: 0,
  };

  async function getConnection() {
    if (state.failConnection) throw new Error('PRIVADO conexión');
    const number = ++state.connectionCount;
    const tx = { number, pendingProof: null, pendingData: null, events: [], pendingCommit: false };
    state.transactions.push(tx);
    function unlock() {
      if (!tx.unlock) return;
      tx.unlock(); tx.unlock = null;
    }
    function apply() {
      if (tx.pendingProof) state.proofs.set(tx.pendingProof.id, tx.pendingProof);
      if (tx.pendingData) state.data.set(tx.pendingData.proof_id, tx.pendingData);
      tx.pendingProof = tx.pendingData = null;
      if (state.afterApply) state.afterApply(state);
    }
    return {
      async beginTransaction() {
        tx.events.push('begin');
        if (state.failBegin) throw new Error('PRIVADO begin');
        // Modelo sintético: BEGIN captura el snapshot, no es una emulación de TiDB.
        tx.snapshot = [...state.proofs.values()].map(row => ({ ...row }));
      },
      async execute(sql, args = []) {
        const query = sqlText(sql);
        state.sql.push({ number, query, args });
        if (query.startsWith('SELECT id FROM families') || query.startsWith('SELECT id, status FROM families')) {
          if (state.failReconcile && number > 1) throw new Error('PRIVADO reconcile');
          const family = args[0];
          const old = state.locks.get(family) || Promise.resolve();
          const gate = deferred();
          state.locks.set(family, gate.promise);
          await old;
          tx.unlock = () => { gate.resolve(); if (state.locks.get(family) === gate.promise) state.locks.delete(family); };
          return [state.families.has(family) ? [{ id: family, status: state.familyStatus }] : []];
        }
        if (query.startsWith('SELECT id FROM users WHERE id = ? AND family_id = ?')) {
          if (state.beforeAccountLock) { const hook = state.beforeAccountLock; state.beforeAccountLock = null; hook(state); }
          const user = state.users.get(args[0]);
          return [user && user.family_id === args[1] && user.role === 'member' && user.active ? [{ id: user.id }] : []];
        }
        if (query.startsWith('SELECT COUNT(*) AS proof_count')) {
          const rows = tx.snapshot.filter(row => row.family_id === args[0]);
          return [[{ proof_count: rows.length, total_bytes: rows.reduce((sum, row) => sum + row.size_bytes, 0) }]];
        }
        if (query.startsWith('SELECT size_bytes FROM transfer_proofs WHERE family_id = ?')) {
          if (Object.hasOwn(state, 'quotaRowsOverride')) return [state.quotaRowsOverride];
          const source = query.endsWith('FOR UPDATE') ? [...state.proofs.values()] : tx.snapshot;
          return [source.filter(row => row.family_id === args[0]).slice(0, 51).map(row => ({ size_bytes: row.size_bytes }))];
        }
        if (query.startsWith('INSERT INTO transfer_proofs ')) {
          if (state.failInsert === 'metadataBefore') throw new Error('PRIVADO metadatos');
          const [id, original_name, stored_name, mime_type, size_bytes, user_id, family_id] = args;
          const user = state.users.get(user_id);
          if (!user || user.family_id !== family_id || user.role !== 'member' || !user.active) return [{ affectedRows: 0 }];
          tx.pendingProof = { id, original_name, stored_name, mime_type, size_bytes, user_id, family_id };
          if (state.failInsert === 'metadataAfter') throw new Error('PRIVADO metadatos');
          return [{ affectedRows: 1 }];
        }
        if (query.startsWith('INSERT INTO transfer_proof_data ')) {
          if (state.failInsert === 'blobBefore') throw new Error('PRIVADO datos');
          tx.pendingData = { proof_id: args[0], content: Buffer.from(args[1]), sha256: args[2] };
          if (state.failInsert === 'blobAfter') throw new Error('PRIVADO datos');
          if (state.failInsert === 'blobAffectedRows') return [{ affectedRows: 0 }];
          return [{ affectedRows: 1 }];
        }
        if (query.startsWith('SELECT id, family_id, user_id, original_name, stored_name, mime_type, size_bytes FROM transfer_proofs')) {
          assert.ok(query.endsWith('FOR UPDATE'));
          return [[...state.proofs.values()].filter(row => row.id === args[0] || row.stored_name === args[1])];
        }
        if (query.startsWith('SELECT proof_id, content, sha256 FROM transfer_proof_data')) {
          assert.ok(query.endsWith('FOR UPDATE'));
          const row = state.data.get(args[0]);
          return [row ? [row] : []];
        }
        throw new Error(`SQL inesperado en la simulación: ${query}`);
      },
      async commit() {
        tx.events.push('commit');
        if (state.holdFirstCommit && number === 1) {
          state.commitReached.resolve();
          await state.commitGate.promise;
        }
        const behavior = state.commitBehavior;
        state.commitBehavior = 'normal';
        if (behavior === 'pending') {
          tx.pendingCommit = true;
          state.commitReached.resolve();
          state.commitGate.promise.then(() => { apply(); unlock(); });
          throw new Error('PRIVADO respuesta COMMIT perdida');
        }
        if (behavior !== 'rejected') apply();
        unlock();
        if (behavior !== 'normal') throw new Error('PRIVADO respuesta COMMIT perdida');
      },
      async rollback() {
        tx.events.push('rollback');
        if (state.failRollback) throw new Error('PRIVADO rollback');
        tx.pendingProof = tx.pendingData = null; unlock();
      },
      release() { tx.events.push('release'); },
      destroy() {
        tx.events.push('destroy');
        if (!tx.pendingCommit) { tx.pendingProof = tx.pendingData = null; unlock(); }
      },
    };
  }
  async function execute(sql, args = []) {
    const query = sqlText(sql);
    state.sql.push({ number: 0, query, args });
    if (state.failFetch) throw new Error('PRIVADO consulta');
    if (!query.includes('LEFT JOIN transfer_proof_data')) throw new Error(`SQL inesperado: ${query}`);
    const row = state.proofs.get(args[0]);
    const blob = state.data.get(args[0]);
    return [row ? [{ ...row, ...(blob || { proof_id: null, content: null, sha256: null }) }] : []];
  }
  return { state, getConnection, execute };
}

async function fixture(fn) {
  const fake = fakePool();
  const getConnection = db.getConnection;
  const execute = db.execute;
  db.getConnection = fake.getConnection;
  db.execute = fake.execute;
  try { await fn(fake.state); }
  finally { db.getConnection = getConnection; db.execute = execute; }
}

test('guarda atómicamente PDF, JPEG y PNG con UUID, nombre aleatorio y hash; recupera bytes verificados', async () => {
  await fixture(async state => {
    for (const [bytes, mime] of [[pdf, 'application/pdf'], [jpeg, 'image/jpeg'], [png, 'image/png']]) {
      const result = await storeMysqlProof(input(bytes, mime));
      assert.deepEqual(Object.keys(result), ['id']);
      assert.match(result.id, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
      const row = state.proofs.get(result.id), data = state.data.get(result.id);
      assert.equal(row.original_name, 'recibo__.pdf');
      assert.match(row.stored_name, /^[a-f0-9]{64}$/);
      assert.equal(data.sha256, sha(bytes));
      assert.deepEqual(data.content, bytes);
      const loaded = await fetchMysqlProof(result.id);
      assert.deepEqual(loaded, { ...row, sha256: sha(bytes), content: bytes });
    }
    assert.equal(new Set([...state.proofs.values()].map(row => row.stored_name)).size, 3);
    assert.ok(state.transactions.every(tx => tx.events.join(',') === 'begin,commit,release'));
    const queries = state.sql.map(x => x.query);
    assert.ok(queries.some(q => q === 'SELECT id, status FROM families WHERE id = ? FOR UPDATE'));
    assert.ok(queries.some(q => q.includes("u.role = 'member' AND u.active = TRUE") && q.includes('u.family_id = ?')));
    assert.ok(queries.every(q => !/\b(?:charges|payments)\b/i.test(q)));
  });
});

test('entradas y cabeceras se validan sin consultar la base y sin filtrar contenido', async () => {
  await fixture(async state => {
    const invalid = [
      [undefined, 400], [null, 400], ['no es un objeto', 400],
      [{ ...input(), userId: 0 }, 403], [{ ...input(), familyId: '21' }, 403],
      [{ ...input(), name: '' }, 400], [{ ...input(), name: 'a'.repeat(3001) }, 400],
      [{ ...input(), body: 'PRIVADO' }, 415], [{ ...input(), body: Buffer.alloc(0) }, 415],
      [{ ...input(), body: Buffer.from('PRIVADO') }, 415], [{ ...input(), mime: 'image/png' }, 415],
      [{ ...input(), mime: '__proto__' }, 415],
    ];
    for (const [value, status] of invalid) await assert.rejects(storeMysqlProof(value), error => error.status === status && !error.message.includes('PRIVADO'));
    assert.equal(await fetchMysqlProof('mal-id'), null);
    assert.equal(state.connectionCount, 0);
    assert.equal(state.sql.length, 0);
  });
});

test('8 MiB inclusive, 8 MiB + 1 rechazado antes de la transacción', async () => {
  await fixture(async state => {
    const exact = Buffer.alloc(MAX_MYSQL_PROOF_BYTES); pdf.copy(exact);
    const { id } = await storeMysqlProof(input(exact));
    assert.equal(state.data.get(id).content.length, MAX_MYSQL_PROOF_BYTES);
    const tooLarge = Buffer.alloc(MAX_MYSQL_PROOF_BYTES + 1); pdf.copy(tooLarge);
    await assert.rejects(storeMysqlProof(input(tooLarge)), error => error.status === 413);
    assert.equal(state.connectionCount, 1);
  });
});

test('verifica familia existente y cuenta activa, member y perteneciente a esa familia en el INSERT', async () => {
  await fixture(async state => {
    for (const userId of [12, 13, 14, 999]) {
      await assert.rejects(storeMysqlProof({ ...input(), userId }), error => error.status === 409);
    }
    await assert.rejects(storeMysqlProof({ ...input(), familyId: 99 }), error => error.status === 409);
    assert.equal(state.proofs.size, 0); assert.equal(state.data.size, 0);
    assert.ok(state.transactions.every(tx => tx.events.includes('rollback')));
  });
});

test('solo familias pending o active admiten subidas; reconciliar no exige estado activo', async () => {
  await fixture(async state => {
    for (const status of ['pending', 'active']) {
      state.familyStatus = status;
      await storeMysqlProof(input());
    }
    for (const status of ['inactive', null, 'desconocido']) {
      state.familyStatus = status;
      const before = state.sql.length;
      await assert.rejects(storeMysqlProof(input()), error => error.status === 409);
      const queries = state.sql.slice(before).map(item => item.query);
      assert.deepEqual(queries, ['SELECT id, status FROM families WHERE id = ? FOR UPDATE']);
    }
    assert.equal(state.proofs.size, 2); assert.equal(state.data.size, 2);
    state.familyStatus = 'active';
    state.afterApply = current => { current.familyStatus = 'inactive'; };
    state.commitBehavior = 'accepted';
    const result = await storeMysqlProof(input());
    assert.ok(state.proofs.has(result.id));
    assert.equal(state.sql.filter(item => item.query === 'SELECT id FROM families WHERE id = ? FOR UPDATE').length, 1);
  });
});

test('lectura de cuota acotada valida tipos, filas y suma sin desbordamiento', async () => {
  let rows = [{ size_bytes: '2' }, { size_bytes: 3 }, { size_bytes: 0 }];
  const connection = { async execute(sql, args) {
    assert.equal(sqlText(sql), 'SELECT size_bytes FROM transfer_proofs WHERE family_id = ? LIMIT 51 FOR UPDATE');
    assert.deepEqual(args, [21]);
    return [rows];
  } };
  assert.deepEqual(await readLockedProofQuota(connection, 21), { count: 3, bytes: 5 });
  rows = Array.from({ length: 51 }, () => ({ size_bytes: '1' }));
  assert.deepEqual(await readLockedProofQuota(connection, 21), { count: 51, bytes: 51 });
  for (const bad of [null, true, false, '', ' 1', '1e2', '1.0', '-1', -1, 1.5,
    '9007199254740992', 9007199254740992, {}, undefined]) {
    rows = [{ size_bytes: bad }];
    await assert.rejects(readLockedProofQuota(connection, 21));
  }
  for (const invalid of [null, {}, [null], [{}], Array.from({ length: 52 }, () => ({ size_bytes: 1 })),
    [{ size_bytes: '9007199254740991' }, { size_bytes: 1 }]]) {
    rows = invalid;
    await assert.rejects(readLockedProofQuota(connection, 21));
  }
});

test('cuota de 50 justificantes y 100 MiB: límites exactos, exceso y valores inválidos', async () => {
  await fixture(async state => {
    state.quotaRowsOverride = [{ size_bytes: String(MAX_MYSQL_FAMILY_PROOF_BYTES - pdf.length - 48) },
      ...Array.from({ length: 48 }, () => ({ size_bytes: 1 }))];
    await storeMysqlProof(input());
    for (const count of [50, 51]) {
      state.quotaRowsOverride = Array.from({ length: count }, () => ({ size_bytes: 1 }));
      await assert.rejects(storeMysqlProof(input()), error => error.status === 409);
    }
    state.quotaRowsOverride = [{ size_bytes: MAX_MYSQL_FAMILY_PROOF_BYTES - pdf.length + 1 }];
    await assert.rejects(storeMysqlProof(input()), error => error.status === 409);
    for (const value of [null, -1, 'invalido', '9007199254740992']) {
      state.quotaRowsOverride = [{ size_bytes: value }];
      await assert.rejects(storeMysqlProof(input()), isStorageError);
    }
    assert.equal(state.proofs.size, 1);
  });
});

for (const limit of ['count', 'bytes']) {
  test(`modelo sintético de snapshot anterior: lectura actual respeta cuota por ${limit}`, async () => {
    await fixture(async state => {
      if (limit === 'count') {
        for (let i = 0; i < 49; i++) state.proofs.set(`fake-${i}`, { family_id: 21, size_bytes: 1 });
      } else {
        state.proofs.set('fake', { family_id: 21, size_bytes: MAX_MYSQL_FAMILY_PROOF_BYTES - pdf.length });
      }
      state.holdFirstCommit = true; state.commitReached = deferred(); state.commitGate = deferred();
      const first = storeMysqlProof(input());
      await state.commitReached.promise;
      const second = storeMysqlProof(input());
      try {
        for (let n = 0; n < 100 && !state.sql.some(x => x.number === 2 && x.query.startsWith('SELECT id, status FROM families')); n++) {
          await new Promise(resolve => setTimeout(resolve, 2));
        }
        assert.ok(state.sql.some(x => x.number === 2 && x.query.startsWith('SELECT id, status FROM families')));
        assert.equal(state.transactions[1].snapshot.length, limit === 'count' ? 49 : 1);
        assert.ok(!state.sql.some(x => x.number === 2 && x.query.startsWith('SELECT size_bytes')));
      } finally { state.commitGate.resolve(); }
      await first;
      await assert.rejects(second, error => error.status === 409);
      const queries = state.sql.filter(x => x.number === 2).map(x => x.query);
      assert.deepEqual(queries, [
        'SELECT id, status FROM families WHERE id = ? FOR UPDATE',
        "SELECT id FROM users WHERE id = ? AND family_id = ? AND role = 'member' AND active = TRUE FOR UPDATE",
        'SELECT size_bytes FROM transfer_proofs WHERE family_id = ? LIMIT 51 FOR UPDATE',
      ]);
      assert.equal(state.proofs.size, limit === 'count' ? 50 : 2);
      assert.equal(state.data.size, 1);
      assert.deepEqual(state.transactions[1].events, ['begin', 'rollback', 'release']);
    });
  });
}

test('subidas simultáneas serializadas por familia no superan la cuota', async () => {
  await fixture(async state => {
    for (let i = 0; i < MAX_MYSQL_FAMILY_PROOFS - 1; i++) {
      state.proofs.set(`fake-${i}`, { id: `fake-${i}`, family_id: 21, size_bytes: 1 });
    }
    const outcomes = await Promise.allSettled([storeMysqlProof(input()), storeMysqlProof(input())]);
    assert.equal(outcomes.filter(x => x.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter(x => x.status === 'rejected' && x.reason.status === 409).length, 1);
    assert.equal(state.proofs.size, 50); assert.equal(state.data.size, 1);
  });
});

test('fallos antes y después de ambos INSERT revierten todo y no propagan mensajes SQL', async () => {
  for (const failure of ['metadataBefore', 'metadataAfter', 'blobBefore', 'blobAfter', 'blobAffectedRows']) {
    await fixture(async state => {
      state.failInsert = failure;
      await assert.rejects(storeMysqlProof(input()), isStorageError);
      assert.equal(state.proofs.size, 0); assert.equal(state.data.size, 0);
      assert.deepEqual(state.transactions[0].events, ['begin', 'rollback', 'release']);
      assert.equal(state.connectionCount, 1);
    });
  }
});

test('un rollback fallido destruye la conexión sin filtrar errores', async () => {
  await fixture(async state => {
    state.failInsert = 'blobAfter'; state.failRollback = true;
    await assert.rejects(storeMysqlProof(input()), isStorageError);
    assert.deepEqual(state.transactions[0].events, ['begin', 'rollback', 'destroy']);
    assert.equal(state.proofs.size, 0); assert.equal(state.data.size, 0);
  });
});

test('COMMIT perdido: reconciliación confirma ambos registros íntegros o ausencia de ambos', async () => {
  await fixture(async state => {
    state.commitBehavior = 'accepted';
    const { id } = await storeMysqlProof(input());
    assert.deepEqual((await fetchMysqlProof(id)).content, pdf);
    assert.deepEqual(state.transactions[0].events, ['begin', 'commit', 'destroy']);
    assert.deepEqual(state.transactions[1].events, ['begin', 'rollback', 'release']);
    const reconciliation = state.sql.filter(x => x.number === 2).map(x => x.query);
    assert.equal(reconciliation[0], 'SELECT id FROM families WHERE id = ? FOR UPDATE');
    assert.ok(reconciliation[1].includes('id = ? OR stored_name = ?') && reconciliation[1].endsWith('FOR UPDATE'));
    assert.ok(reconciliation[2].includes('transfer_proof_data') && reconciliation[2].endsWith('FOR UPDATE'));
    state.commitBehavior = 'rejected';
    await assert.rejects(storeMysqlProof(input()), isStorageError);
    assert.equal(state.proofs.size, 1); assert.equal(state.data.size, 1);
  });
});

test('COMMIT aún en curso: reconciliación espera el bloqueo de la familia antes de leer', async () => {
  await fixture(async state => {
    state.commitBehavior = 'pending'; state.commitReached = deferred(); state.commitGate = deferred();
    const result = storeMysqlProof(input());
    await state.commitReached.promise;
    try {
      for (let n = 0; n < 100 && state.sql.filter(x => /SELECT id(?:, status)? FROM families/.test(x.query)).length < 2; n++) {
        await new Promise(resolve => setTimeout(resolve, 2));
      }
      assert.equal(state.sql.filter(x => /SELECT id(?:, status)? FROM families/.test(x.query)).length, 2);
      assert.equal(state.sql.some(x => x.query.startsWith('SELECT id, family_id')), false);
    } finally { state.commitGate.resolve(); }
    const { id } = await result;
    assert.deepEqual((await fetchMysqlProof(id)).content, pdf);
  });
});

test('COMMIT perdido sin poder comprobarlo es indeterminado, con id y sin reintentos', async () => {
  await fixture(async state => {
    state.commitBehavior = 'accepted'; state.failReconcile = true;
    await assert.rejects(storeMysqlProof(input()), error => {
      assert.ok(isUnknown(error));
      assert.ok(state.proofs.has(error.proofId));
      assert.ok(!error.message.includes('PRIVADO'));
      return true;
    });
    assert.equal(state.connectionCount, 2);
    assert.equal(state.proofs.size, 1);
  });
  await fixture(async state => {
    state.commitBehavior = 'rejected'; state.failReconcile = true;
    await assert.rejects(storeMysqlProof(input()), isUnknown);
    assert.equal(state.proofs.size, 0);
  });
});

test('COMMIT incierto con datos parciales o discordantes nunca se presenta como éxito ni ausencia', async () => {
  for (const corrupt of [
    state => state.data.clear(),
    state => state.proofs.clear(),
    state => { [...state.proofs.values()][0].original_name = 'otro.pdf'; },
    state => { [...state.proofs.values()][0].stored_name = 'a'.repeat(64); },
    state => { [...state.data.values()][0].sha256 = 'a'.repeat(64); },
    state => { [...state.data.values()][0].content = Buffer.from('%PDF-otro contenido'); },
  ]) {
    await fixture(async state => {
      state.commitBehavior = 'accepted'; state.afterApply = corrupt;
      await assert.rejects(storeMysqlProof(input()), isUnknown);
    });
  }
});

test('descarga sin fila devuelve null; fila huérfana o corrupta falla cerrada', async () => {
  await fixture(async state => {
    const { id } = await storeMysqlProof(input());
    assert.equal(await fetchMysqlProof('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), null);
    const proof = state.proofs.get(id), data = state.data.get(id);
    for (const [object, property, bad] of [
      [proof, 'size_bytes', pdf.length + 1], [proof, 'mime_type', 'image/jpeg'],
      [proof, 'stored_name', '../fuera'], [proof, 'original_name', 'x\n.pdf'],
      [data, 'sha256', 'a'.repeat(64)], [data, 'content', Buffer.from('x'.repeat(pdf.length))],
      [data, 'content', 'no-buffer'], [data, 'proof_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    ]) {
      const old = object[property]; object[property] = bad;
      await assert.rejects(fetchMysqlProof(id), isStorageError);
      object[property] = old;
    }
    state.data.delete(id);
    await assert.rejects(fetchMysqlProof(id), isStorageError);
    state.failFetch = true;
    await assert.rejects(fetchMysqlProof(id), isStorageError);
  });
});

test('copia los bytes al inicio y no usa una referencia modificable por el llamador', async () => {
  await fixture(async state => {
    const body = Buffer.from(pdf);
    const pending = storeMysqlProof(input(body));
    body.fill(0);
    const { id } = await pending;
    assert.deepEqual(state.data.get(id).content, pdf);
    assert.equal(state.data.get(id).sha256, sha(pdf));
  });
});

test.after(async () => { await db.end(); });
