import assert from 'node:assert/strict';
import test from 'node:test';
import type { PrismaClient } from '@prisma/client';
import { confirmPendingBooking, refreshCompoundAvailabilityBlocksForOrg, releasePendingWebsiteHold } from '../src/services/booking-flow.js';

test('release marks only the selected pending direct booking cancelled and removes its blocks', async () => {
  const run = async (count: number) => {
    const changes: unknown[] = [];
    const deleted: unknown[] = [];
    const tx = {
      booking: { updateMany: async (args: unknown) => { changes.push(args); return { count }; } },
      availabilityBlock: { deleteMany: async (args: unknown) => { deleted.push(args); } },
    };
    const prisma = { $transaction: async (cb: (client: typeof tx) => unknown) => cb(tx) } as unknown as PrismaClient;
    const released = await releasePendingWebsiteHold(prisma, 'booking-one', 'org-one');
    assert.deepEqual(changes, [{
      where: { id: 'booking-one', organizationId: 'org-one', source: 'DIRECT_WEB', status: 'PENDING' },
      data: { status: 'CANCELLED' },
    }]);
    return { released, deleted };
  };
  assert.deepEqual(await run(1), {
    released: true,
    deleted: [{ where: { bookingId: 'booking-one', organizationId: 'org-one' } }],
  });
  assert.deepEqual(await run(0), { released: false, deleted: [] });
});

test('confirm stops if another request already released the hold', async () => {
  const tx = { booking: { updateMany: async () => ({ count: 0 }) } };
  const prisma = {
    $transaction: async (cb: (client: typeof tx) => unknown) => cb(tx),
    booking: { findFirst: async () => ({ id: 'booking-one', organizationId: 'org-one' }) },
  } as unknown as PrismaClient;
  const notify = { send: async () => assert.fail('Must not send for a released hold'), notifyBookingConfirmed: async () => assert.fail('Must not notify for a released hold') };
  assert.equal(await confirmPendingBooking(prisma, notify, 'booking-one', 'test-org'), null);
});

test('calendar refresh does not recreate blocks for a booking released after its initial read', async () => {
  const tx = {
    $queryRaw: async () => [{ status: 'CANCELLED' }],
    availabilityBlock: { deleteMany: async () => assert.fail('Must not rebuild a released hold') },
  };
  const prisma = {
    $transaction: async (cb: (client: typeof tx) => unknown) => cb(tx),
    booking: { findMany: async () => [{ id: 'booking-one' }] },
  } as unknown as PrismaClient;
  assert.equal(await refreshCompoundAvailabilityBlocksForOrg(prisma, 'org-one'), 0);
});
