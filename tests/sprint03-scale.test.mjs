import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'vite';

let vite;
let room;
let setup;
let http;
let gameTypes;
let avalon;

before(async () => {
  vite = await createServer({
    server: { middlewareMode: true, hmr: false },
    appType: 'custom',
    logLevel: 'error',
  });
  room = await vite.ssrLoadModule('/src/server/room.ts');
  setup = await vite.ssrLoadModule('/src/engine/setup.ts');
  http = await vite.ssrLoadModule('/src/server/http.ts');
  gameTypes = await vite.ssrLoadModule('/src/types/game.ts');
  avalon = await vite.ssrLoadModule('/src/types/avalon.ts');
});

after(async () => {
  await vite?.close();
});

function fastStore(options = {}) {
  return room.createRoomStore({
    rateLimitMax: 100_000,
    random: () => 0,
    ...options,
  });
}

async function readyTwo(store, seats) {
  const host = await store.createRoom({
    name: `Host${seats}`,
    mode: 'expedition',
    seats,
  });
  const guest = await store.joinRoom(host.joinCode, { name: `Guest${seats}` });
  await store.setReady(host.roomId, host.seatId, host.token, true);
  await store.setReady(host.roomId, guest.seatId, guest.token, true);
  const started = await store.startRoom(host.roomId, host.seatId, host.token);
  return { host, guest, started };
}

test('7/10/12 experimental rooms freeze composition, schedule and AI fill', async () => {
  const store = fastStore();
  const expected = {
    7: { good: 5, evil: 2, sizes: [2, 3, 3, 4, 4] },
    10: { good: 7, evil: 3, sizes: [3, 4, 4, 5, 5] },
    12: { good: 8, evil: 4, sizes: [3, 4, 4, 5, 5] },
  };
  for (const seats of [7, 10, 12]) {
    const { started } = await readyTwo(store, seats);
    assert.equal(started.playerCount, seats, `room reports ${seats} seats`);
    assert.equal(started.variant, 'experimental');
    assert.equal(started.variantLabel, 'Experimental finale');
    assert.deepEqual(started.composition, {
      good: expected[seats].good,
      evil: expected[seats].evil,
    });
    assert.deepEqual(started.missionSizes, expected[seats].sizes);
    assert.equal(started.seats.length, seats);
    assert.equal(started.seats.filter((seat) => seat.kind === 'ai').length, seats - 2);
    assert.equal(started.permittedActions.humanSeats, 2);
    assert.equal(started.phase, 'reveal');
  }
});

test('classic five is unchanged; classic 7/10 keep the old tables', async () => {
  const store = fastStore();
  const five = await store.createRoom({ name: 'R0' });
  assert.equal(five.playerCount, 5);
  assert.equal(five.variant, 'classic');
  assert.deepEqual(five.composition, { good: 3, evil: 2 });
  assert.deepEqual(five.missionSizes, [2, 3, 2, 3, 3]);
  assert.equal(five.seats.length, 1);

  const seven = await store.createRoom({ name: 'Classic7', mode: 'classic', seats: 7 });
  assert.equal(seven.variant, 'classic');
  assert.deepEqual(seven.composition, { good: 4, evil: 3 });
  assert.deepEqual(seven.missionSizes, [2, 3, 3, 4, 4]);

  const ten = await store.createRoom({ name: 'Classic10', mode: 'classic', seats: 10 });
  assert.deepEqual(ten.composition, { good: 6, evil: 4 });
  assert.deepEqual(ten.missionSizes, [3, 4, 4, 5, 5]);

  assert.equal(avalon.EXPERIMENTAL_SEATS.includes(5), false);
});

test('12-seat role pool fits 8G4E and exercises every supported role', async () => {
  const config = {
    playerCount: 12,
    specialRoles: [...avalon.EXPERIMENTAL_SPECIAL_ROLES[12]],
    humanPlayerIndex: 0,
    useLakeOfAvalon: true,
    roleComposition: avalon.EXPERIMENTAL_COMPOSITION[12],
  };
  const players = setup.assignRoles(config, () => 0.25);
  assert.equal(players.length, 12);
  assert.equal(players.filter((player) => player.side === 'good').length, 8);
  assert.equal(players.filter((player) => player.side === 'evil').length, 4);
  assert.equal(players.filter((player) => player.role === 'merlin').length, 1);
  assert.equal(players.filter((player) => player.role === 'assassin').length, 1);
  assert.deepEqual(
    [...new Set(players.map((player) => player.role))].sort(),
    [
      'assassin',
      'loyal_servant',
      'merlin',
      'mordred',
      'morgana',
      'oberon',
      'percival',
    ].sort()
  );
  assert.equal(players.filter((player) => player.role === 'loyal_servant').length, 6);
  assert.equal(new Set(players.map((player) => player.id)).size, 12);

  for (const seats of [7, 10, 12]) {
    const composition = avalon.EXPERIMENTAL_COMPOSITION[seats];
    const roles = avalon.EXPERIMENTAL_SPECIAL_ROLES[seats];
    const goodSpecials = roles.filter((role) => avalon.ROLE_SIDE[role] === 'good').length;
    const evilSpecials = roles.filter((role) => avalon.ROLE_SIDE[role] === 'evil').length;
    assert.ok(goodSpecials <= composition.good, `${seats} good specials fit`);
    assert.ok(evilSpecials <= composition.evil, `${seats} evil specials fit`);
  }
});

test('invalid seat counts and compositions fail without inventing a table', async () => {
  const store = fastStore();
  for (const seats of [0, 4, 11, 13, 99]) {
    await assert.rejects(
      store.createRoom({ name: `Bad${seats}`, seats }),
      (error) => error.status === 400 && error.code === 'INVALID_SEATS'
    );
  }
  assert.throws(
    () => room.createRoomStore({ maxSeats: 11 }),
    (error) => error.status === 400 && error.code === 'INVALID_SEATS'
  );
  assert.throws(() => setup.compositionFor(7, { good: 6, evil: 2 }), /do not sum|sum to/);
  assert.throws(() => setup.compositionFor(4), /Invalid player count|5\.\.12/);
  assert.throws(
    () =>
      setup.assignRoles(
        {
          playerCount: 7,
          specialRoles: ['merlin', 'percival', 'assassin'],
          humanPlayerIndex: 0,
          useLakeOfAvalon: true,
          roleComposition: { good: 6, evil: 2 },
        },
        () => 0.5
      ),
    /sum to/
  );
  for (const count of [7, 10, 12]) {
    const sizes = gameTypes.MISSION_SIZES[count];
    assert.equal(sizes.length, 5);
    assert.ok(sizes.every((size) => size >= 2 && size <= 5));
  }
});

test('a 12-seat room accepts twelve humans and then rejects a thirteenth', async () => {
  const store = fastStore();
  const host = await store.createRoom({ name: 'Full12', mode: 'classic', seats: 12 });
  for (let index = 1; index < 12; index += 1) {
    const joined = await store.joinRoom(host.joinCode, { name: `Seat${index}` });
    assert.equal(joined.seatId, index);
  }
  await assert.rejects(
    store.joinRoom(host.joinCode, { name: 'Seat12' }),
    (error) => error.status === 409 && error.code === 'ROOM_FULL'
  );
});

test('HTTP create carries seats/mode/playerCount/variant', async () => {
  const store = fastStore();
  const server = await http.startRoomServer({ port: 0, host: '127.0.0.1', store });
  try {
    const response = await fetch(`${server.url}/api/rooms`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Http10', mode: 'expedition', seats: 10 }),
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(response.status, 201);
    const created = await response.json();
    assert.equal(created.playerCount, 10);
    assert.equal(created.variant, 'experimental');
    assert.deepEqual(created.composition, { good: 7, evil: 3 });

    const invalid = await fetch(`${server.url}/api/rooms`, {
      method: 'POST',
      body: JSON.stringify({ name: 'Http11', seats: 11 }),
      headers: { 'Content-Type': 'application/json' },
    });
    assert.equal(invalid.status, 400);
    const body = await invalid.json();
    assert.equal(body.error.code, 'INVALID_SEATS');
  } finally {
    await server.close();
  }
});
