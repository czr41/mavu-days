import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import type { PrismaClient } from '@prisma/client';
import { registerPublicRoutes } from '../src/routes/public.js';
import { upsertConfirmedBooking } from '../src/services/booking-flow.js';

const day = (d: number) => new Date(Date.UTC(2026, 11, d));
const dates = { checkInUtc: day(26), checkOutUtc: day(27) };
const requiredContact = { guestName: 'Test Guest', guestEmail: 'guest@example.com', guestPhone: '+91 90000 00000' };
const body = { propertySlug: 'mavu-farm', unitSlug: '1bhk-villa', ...dates };
const url = '/public/orgs/mavu-days/bookings';

type Data = Record<string, unknown>;
function fakePrisma(existing: { checkInUtc: Date; checkOutUtc: Date } | null = null) {
  const bookings: Data[] = [];
  const blocks: Data[] = [];
  function overlaps(startBefore: Date, endAfter: Date) {
    return Number(Boolean(existing && existing.checkInUtc < startBefore && existing.checkOutUtc > endAfter));
  }
  const models = {
    conflictAlert: { create: async () => undefined },
    organization: { findFirst: async () => ({ id: 'org', properties: [{ units: [{ id: 'villa' }] }] }) },
    rentableUnit: {
      findUnique: async () => ({ id: 'villa', parentRentableUnitId: null }),
      findMany: async () => [],
    },
    booking: {
      count: async ({ where }: { where: { checkInUtc: { lt: Date }; checkOutUtc: { gt: Date } } }) => {
        assert.deepEqual(where.checkInUtc, { lt: dates.checkOutUtc });
        assert.deepEqual(where.checkOutUtc, { gt: dates.checkInUtc });
        return overlaps(where.checkInUtc.lt, where.checkOutUtc.gt);
      },
      create: async ({ data }: { data: Data }) => {
        bookings.push(data);
        return { id: 'booking', ...data };
      },
    },
    availabilityBlock: {
      count: async ({ where }: { where: { startsAtUtc: { lt: Date }; endsAtUtc: { gt: Date } } }) => {
        assert.deepEqual(where.startsAtUtc, { lt: dates.checkOutUtc });
        assert.deepEqual(where.endsAtUtc, { gt: dates.checkInUtc });
        return overlaps(where.startsAtUtc.lt, where.endsAtUtc.gt);
      },
      deleteMany: async () => undefined,
      create: async ({ data }: { data: Data }) => { blocks.push(data); },
    },
  };
  const prisma = {
    ...models,
    $transaction: async (job: Promise<unknown>[] | ((tx: typeof models) => Promise<unknown>)) =>
      Array.isArray(job) ? Promise.all(job) : job(models),
  } as unknown as PrismaClient;
  return { prisma, bookings, blocks };
}

test('public booking rejects anonymous, missing and invalid contact details without placing a hold', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.decorate('prisma', {} as PrismaClient); // Invalid requests must never touch the database.
  registerPublicRoutes(app);
  for (const info of [
    {},
    { ...requiredContact, guestName: '  ' },
    { ...requiredContact, guestEmail: 'not-an-email' },
    { ...requiredContact, guestPhone: '123' },
    { ...requiredContact, guestPhone: 'call me 9000000000' },
  ]) {
    const response = await app.inject({ method: 'POST', url, payload: { ...body, ...info } });
    assert.equal(response.statusCode, 400, response.body);
  }
});

test('public booking saves trimmed contact details with the pending hold and does not echo them', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  const db = fakePrisma();
  app.decorate('prisma', db.prisma);
  registerPublicRoutes(app);
  const response = await app.inject({
    method: 'POST', url, payload: { ...body, ...requiredContact, guestName: ' Test Guest ' },
  });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().booking, { id: 'booking', status: 'PENDING' });
  assert.deepEqual(db.bookings[0], {
    organizationId: 'org', rentableUnitId: 'villa', source: 'DIRECT_WEB', status: 'PENDING',
    ...dates, ...requiredContact,
  });
  assert.equal(db.blocks.length, 1);
});

test('manual Dec 26–27 stay allows a Dec 27 arrival but blocks a Dec 24–27 overlap', async () => {
  for (const [existing, allowed] of [
    [{ checkInUtc: day(27), checkOutUtc: day(29) }, true],
    [{ checkInUtc: day(24), checkOutUtc: day(27) }, false],
  ] as const) {
    const db = fakePrisma(existing);
    const result = await upsertConfirmedBooking(
      db.prisma, { send: async () => {}, notifyBookingConfirmed: async () => {} },
      { organizationId: 'org', rentableUnitId: 'villa', source: 'MANUAL', ...dates, sendCaretakerNotifications: false },
    );
    assert.equal(result.ok, allowed);
    assert.equal(db.bookings.length, Number(allowed));
    assert.equal(db.blocks.length, Number(allowed));
  }
});
