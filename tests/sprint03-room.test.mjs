import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let room;
let http;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  room = await vite.ssrLoadModule('/src/server/room.ts');
  http = await vite.ssrLoadModule('/src/server/http.ts');
});

after(async () => {
  await vite?.close();
});

function fastStore(options = {}) {
  return room.createRoomStore({ rateLimitMax: 100_000, ...options });
}

function statusOf(expected) {
  return (error) => error?.status === expected;
}

test('create, join, ready, start fills three AI seats and keeps roles private', async () => {
  const store = fastStore();
  const host = await store.createRoom({ name: 'Arthur' });
  assert.equal(host.phase, 'lobby');
  assert.equal(host.hostSeat, 0);
  assert.equal(host.seatId, 0);
  assert.match(host.joinCode, /^[0-9A-F]{6}$/);
  assert.match(host.token, /^[0-9a-f]{64}$/);

  const guest = await store.joinRoom(host.joinCode, { name: 'Guinevere' });
  assert.equal(guest.seatId, 1);

  await store.setReady(host.roomId, host.seatId, host.token, true);
  await store.setReady(guest.roomId, guest.seatId, guest.token, true);
  const started = await store.startRoom(host.roomId, host.seatId, host.token);

  assert.equal(started.phase, 'reveal');
  assert.equal(started.seats.length, 5);
  const aiSeats = started.seats.filter((seat) => seat.kind === 'ai');
  assert.equal(aiSeats.length, 3);
  assert.ok(aiSeats.every((seat) => /^AI-\d+$/.test(seat.name)));

  const hostView = await store.getSnapshot(host.roomId, host.seatId, host.token);
  assert.ok(hostView.private.role, 'the seat sees its own role');
  assert.equal(hostView.private.allRoles, undefined);
  assert.equal(JSON.stringify(hostView.public).includes('"role"'), false);
  assert.equal(JSON.stringify(hostView.public).includes('"side"'), false);
});

test('only host starts; one human, not-ready, invalid code, duplicate name and full room fail safely', async () => {
  const store = fastStore();

  const onlyHost = await store.createRoom({ name: 'Solo' });
  await store.setReady(onlyHost.roomId, 0, onlyHost.token, true);
  await assert.rejects(
    store.startRoom(onlyHost.roomId, 0, onlyHost.token),
    (error) => error.status === 409 && error.code === 'NOT_ENOUGH_HUMANS'
  );

  const host = await store.createRoom({ name: 'Host' });
  const guest = await store.joinRoom(host.joinCode, { name: 'Guest' });
  await store.setReady(host.roomId, 0, host.token, true);
  await assert.rejects(
    store.startRoom(host.roomId, 0, host.token),
    (error) => error.status === 409 && error.code === 'NOT_READY'
  );

  await store.setReady(host.roomId, guest.seatId, guest.token, true);
  await assert.rejects(
    store.startRoom(host.roomId, guest.seatId, guest.token),
    (error) => error.status === 403
  );

  await assert.rejects(
    store.joinRoom('ZZZZZZ', { name: 'Nobody' }),
    (error) => error.status === 404
  );
  await assert.rejects(
    store.joinRoom(host.joinCode, { name: 'host' }),
    (error) => error.status === 409 && error.code === 'DUPLICATE_NAME'
  );

  const full = await store.createRoom({ name: 'Full0' });
  for (let index = 1; index < 5; index += 1) {
    await store.joinRoom(full.joinCode, { name: `Full${index}` });
  }
  await assert.rejects(
    store.joinRoom(full.joinCode, { name: 'Full5' }),
    (error) => error.status === 409 && error.code === 'ROOM_FULL'
  );
});

test('join code alone cannot recover an existing seat', async () => {
  const store = fastStore();
  const first = await store.createRoom({ name: 'First' });
  const second = await store.joinRoom(first.joinCode, { name: 'Second' });

  assert.equal(second.seatId, 1);
  assert.notEqual(second.token, first.token);

  const recovered = await store.joinRoom(first.joinCode, { name: 'Third' });
  assert.equal(recovered.seatId, 2);
  assert.notEqual(recovered.token, first.token);
  assert.equal(JSON.stringify(recovered).includes(first.token), false);

  const original = await store.getSnapshot(first.roomId, first.seatId, first.token);
  assert.equal(original.private.seatId, 0);
  assert.equal(original.private.name, 'First');
});

test('wrong token, wrong seat and expired room are rejected', async () => {
  const store = fastStore();
  const host = await store.createRoom({ name: 'Host' });
  await store.joinRoom(host.joinCode, { name: 'Guest' });

  await assert.rejects(
    store.getSnapshot(host.roomId, host.seatId, 'deadbeef'),
    statusOf(403)
  );
  await assert.rejects(store.getSnapshot(host.roomId, 1, host.token), statusOf(403));
  await assert.rejects(store.getSnapshot('missing-room', 0, host.token), statusOf(404));

  let clock = 1_000;
  const expiring = room.createRoomStore({
    rateLimitMax: 100_000,
    now: () => clock,
    roomTtlMs: 1_000,
  });
  const old = await expiring.createRoom({ name: 'Old' });
  clock += 1_001;
  await assert.rejects(
    expiring.getSnapshot(old.roomId, old.seatId, old.token),
    (error) => error.status === 410 && error.code === 'ROOM_EXPIRED'
  );
});

test('snapshot exposes seat names/readiness but no token, role or side', async () => {
  const store = fastStore();
  const host = await store.createRoom({ name: 'Visible' });
  const guest = await store.joinRoom(host.joinCode, { name: 'Friend' });
  await store.setReady(host.roomId, guest.seatId, guest.token, true);

  const snapshot = await store.getSnapshot(host.roomId, host.seatId, host.token);
  assert.deepEqual(
    snapshot.seats.map((seat) => seat.id),
    [0, 1]
  );
  assert.equal(snapshot.seats[0].name, 'Visible');
  assert.equal(snapshot.seats[0].ready, false);
  assert.equal(snapshot.seats[1].name, 'Friend');
  assert.equal(snapshot.seats[1].ready, true);
  for (const seat of snapshot.seats) {
    assert.equal('token' in seat, false);
    assert.equal('role' in seat, false);
    assert.equal('side' in seat, false);
  }
  assert.equal(JSON.stringify(snapshot).includes(host.token), false);
  assert.equal(JSON.stringify(snapshot).includes(guest.token), false);
});

test('HTTP smoke: create/join/snapshot/ready/start over real loopback', async () => {
  const store = fastStore();
  const server = await http.startRoomServer({ port: 0, host: '127.0.0.1', store });
  const call = async (path, init = {}) => {
    const response = await fetch(`${server.url}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        Origin: 'http://127.0.0.1:5173',
        ...(init.headers ?? {}),
      },
    });
    return { response, body: await response.json() };
  };

  try {
    const created = await call('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({ name: 'HttpHost' }),
    });
    assert.equal(created.response.status, 201);
    assert.equal(created.response.headers.get('access-control-allow-origin'), 'http://127.0.0.1:5173');
    assert.ok(created.body.token);

    const joined = await call(`/api/rooms/${created.body.joinCode}/join`, {
      method: 'POST',
      body: JSON.stringify({ name: 'HttpGuest' }),
    });
    assert.equal(joined.response.status, 200);

    const snapshot = await call(
      `/api/rooms/${created.body.roomId}/snapshot?seat=0&token=${created.body.token}`
    );
    assert.equal(snapshot.response.status, 200);
    assert.equal(snapshot.body.private.seatId, 0);

    const ready = await call(`/api/rooms/${created.body.roomId}/ready`, {
      method: 'POST',
      body: JSON.stringify({ seat: 0, token: created.body.token, ready: true }),
    });
    assert.equal(ready.response.status, 200);

    await call(`/api/rooms/${created.body.roomId}/ready`, {
      method: 'POST',
      body: JSON.stringify({ seat: 1, token: joined.body.token, ready: true }),
    });

    const started = await call(`/api/rooms/${created.body.roomId}/start`, {
      method: 'POST',
      body: JSON.stringify({ seat: 0, token: created.body.token }),
    });
    assert.equal(started.response.status, 200);
    assert.equal(started.body.phase, 'reveal');
    assert.equal(started.body.seats.length, 5);

    const missing = await call(`/api/rooms/${created.body.roomId}/snapshot?seat=0&token=nope`);
    assert.equal(missing.response.status, 403);
    assert.equal(JSON.stringify(missing.body).includes('nope'), false);
  } finally {
    await server.close();
  }
});

test('room capacity, room TTL and leave/host transfer are bounded', async () => {
  const store = room.createRoomStore({ rateLimitMax: 100_000, maxRooms: 2 });
  const first = await store.createRoom({ name: 'A' });
  await store.createRoom({ name: 'B' });
  await assert.rejects(
    store.createRoom({ name: 'C' }),
    (error) => error.status === 409 && error.code === 'ROOM_LIMIT'
  );

  const guest = await store.joinRoom(first.joinCode, { name: 'Guest' });
  await store.leave(first.roomId, first.seatId, first.token);
  const afterHostLeave = await store.getSnapshot(first.roomId, guest.seatId, guest.token);
  assert.equal(afterHostLeave.hostSeat, guest.seatId);
  assert.equal(
    afterHostLeave.seats.find((seat) => seat.id === first.seatId).connected,
    false
  );
  assert.equal(afterHostLeave.seats.find((seat) => seat.id === guest.seatId).connected, true);

  let clock = 5_000;
  const expiring = room.createRoomStore({
    rateLimitMax: 100_000,
    now: () => clock,
    roomTtlMs: 2_000,
  });
  const old = await expiring.createRoom({ name: 'Old' });
  clock += 2_001;
  await assert.rejects(
    expiring.getSnapshot(old.roomId, old.seatId, old.token),
    (error) => error.status === 410
  );
  assert.equal(expiring.roomCount(), 0);
});

test('rate limit trips at 20 requests per 10s without leaking a token', async () => {
  const store = room.createRoomStore({
    rateLimitMax: 20,
    rateLimitWindowMs: 10_000,
    now: () => 1_000,
  });
  const host = await store.createRoom({ name: 'Busy' });
  for (let index = 0; index < 20; index += 1) {
    await store.getSnapshot(host.roomId, host.seatId, host.token);
  }
  await assert.rejects(store.getSnapshot(host.roomId, host.seatId, host.token), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.message.includes(host.token), false);
    assert.equal(JSON.stringify(error).includes(host.token), false);
    return true;
  });

  const server = await http.startRoomServer({
    port: 0,
    store: room.createRoomStore({ rateLimitMax: 3, rateLimitWindowMs: 10_000, now: () => 1_000 }),
  });
  try {
    const created = await fetch(`${server.url}/api/rooms`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Limited' }),
      headers: { 'Content-Type': 'application/json' },
    }).then((response) => response.json());
    for (let index = 0; index < 3; index += 1) {
      const ok = await fetch(
        `${server.url}/api/rooms/${created.roomId}/snapshot?seat=0&token=${created.token}`
      );
      assert.equal(ok.status, 200);
    }
    const limited = await fetch(
      `${server.url}/api/rooms/${created.roomId}/snapshot?seat=0&token=${created.token}`
    );
    assert.equal(limited.status, 429);
    const body = await limited.json();
    assert.equal(body.error.code, 'RATE_LIMITED');
    assert.equal(JSON.stringify(body).includes(created.token), false);
  } finally {
    await server.close();
  }
});
