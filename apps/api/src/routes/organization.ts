import crypto from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AvailabilityBlockReason,
  BookingSource,
  BookingStatus,
  MembershipRole,
  OrgHomepageKind,
  RentableUnitKind,
  RentableUnitMatrixRole,
  ReviewPlatform,
  GalleryCategory,
} from '@prisma/client';
import type { Prisma } from '@mavu/db';
import { getMembership, requireUser } from '../lib/org-access.js';
import { confirmPendingBooking, refreshCompoundAvailabilityBlocksForOrg, releasePendingWebsiteHold, upsertConfirmedBooking } from '../services/booking-flow.js';
import { syncInboundIcals } from '../services/ical-sync.js';
import { getSiteAnalyticsSummary, listRecentSiteVisits } from '../services/site-analytics.js';
import { validateOffersForBookingUnit } from '../services/booking-offers.js';
import { fetchAirbnbListingImageCandidates } from '../services/airbnb-listing-images.js';
import { pickAllPublishedAirbnbListingUrls, syncExternalGuestReviews } from '../services/external-reviews-sync.js';
import { normalizeOfferCode } from '../lib/landing-offer-code.js';
import {
  stayGalleryMergeAppend,
  stayGalleryToJson,
  type StayGallerySlot,
} from '@mavu/contracts';

const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** `YYYY-MM-DD` → UTC midnight Date for `@db.Date`; empty string → null. */
function landingOfferDateFromBody(v: string | null | undefined): Date | null | undefined {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (!ISO_DATE_ONLY.test(v)) return undefined;
  return new Date(`${v}T00:00:00.000Z`);
}

type PropertyWithUnitsForListings = Prisma.PropertyGetPayload<{
  include: {
    units: { orderBy: { slug: 'asc' }; include: { listingProfile: true; listingLinks: true } };
  };
}>;

type MediaAssetAdminRow = Prisma.MediaAssetGetPayload<{
  include: { linkedUnits: { select: { rentableUnitId: true } } };
}>;

const adminRoles: MembershipRole[] = [MembershipRole.OWNER, MembershipRole.ADMIN];
const opsRoles: MembershipRole[] = [...adminRoles];
const careRoles: MembershipRole[] = [...opsRoles, MembershipRole.CARETAKER];

async function membershipForRoles(
  app: FastifyInstance,
  req: FastifyRequest,
  reply: FastifyReply,
  allowed: MembershipRole[],
) {
  if (!(await requireUser(req, reply))) return null;
  const orgSlug = (req.params as { orgSlug: string }).orgSlug;
  const m = await getMembership(app, req.user.sub, orgSlug, allowed);
  if (!m) {
    await reply.status(403).send({ error: 'Forbidden' });
    return null;
  }
  return m;
}

async function airbnbHostAccountInOrg(app: FastifyInstance, organizationId: string, accountId: string) {
  const n = await app.prisma.airbnbHostAccount.count({
    where: { id: accountId, organizationId },
  });
  return n === 1;
}

const MAX_STAY_GALLERY_URLS = 24;

function staySlotsFromListingUpsertBody(
  rows: Array<string | { url: string; category?: GalleryCategory | null }>,
): StayGallerySlot[] {
  const out: StayGallerySlot[] = [];
  for (const x of rows) {
    if (typeof x === 'string') {
      const u = x.trim();
      if (u.length > 8) out.push({ url: u, category: null });
    } else if (x && typeof x.url === 'string') {
      const u = x.url.trim();
      if (u.length < 8) continue;
      out.push({
        url: u,
        category: x.category === undefined ? null : x.category,
      });
    }
    if (out.length >= MAX_STAY_GALLERY_URLS) break;
  }
  return out;
}

async function assertRentableUnitIdsInOrg(
  prisma: FastifyInstance['prisma'],
  organizationId: string,
  unitIds: string[],
): Promise<string[] | null> {
  const uniq = [...new Set(unitIds)];
  if (uniq.length === 0) return [];
  const n = await prisma.rentableUnit.count({
    where: { id: { in: uniq }, property: { organizationId } },
  });
  if (n !== uniq.length) return null;
  return uniq;
}

/** Replace junction rows for one media asset; `rawUnitIds` must all belong to `organizationId`. */
async function setMediaLinkedRentableUnits(
  prisma: FastifyInstance['prisma'],
  mediaAssetId: string,
  organizationId: string,
  rawUnitIds: string[],
): Promise<boolean> {
  const validated = await assertRentableUnitIdsInOrg(prisma, organizationId, rawUnitIds);
  if (validated === null) return false;
  await prisma.$transaction(async (tx) => {
    await tx.mediaAssetRentableUnit.deleteMany({ where: { mediaAssetId } });
    if (validated.length > 0) {
      await tx.mediaAssetRentableUnit.createMany({
        data: validated.map((rentableUnitId) => ({ mediaAssetId, rentableUnitId })),
      });
    }
  });
  return true;
}

async function fetchMediaAssetsForOrg(
  prisma: FastifyInstance['prisma'],
  organizationId: string,
): Promise<MediaAssetAdminRow[]> {
  return prisma.mediaAsset.findMany({
    where: { organizationId },
    include: { linkedUnits: { select: { rentableUnitId: true } } },
    orderBy: [{ createdAt: 'asc' }],
  });
}

async function ensureMediaAssetInOrg(prisma: FastifyInstance['prisma'], organizationId: string, mediaId: string) {
  return prisma.mediaAsset.findFirst({
    where: { id: mediaId, organizationId },
    select: { id: true },
  });
}

async function ensureRentableUnitListingStub(app: FastifyInstance, organizationId: string, unitId: string) {
  const existing = await app.prisma.rentableUnitListing.findUnique({ where: { rentableUnitId: unitId } });
  if (existing) return existing;
  const unit = await app.prisma.rentableUnit.findFirst({
    where: { id: unitId, property: { organizationId } },
    select: { id: true, name: true },
  });
  if (!unit) return null;
  return app.prisma.rentableUnitListing.create({
    data: {
      rentableUnitId: unit.id,
      published: false,
      matrixRole: RentableUnitMatrixRole.NONE,
      cardTitle: unit.name,
      cardShort: 'Configure marketing copy under CMS → Stay listings.',
      descriptionMarkdown: '_Edit details under CMS → Stay listings._',
    },
  });
}

export function registerOrganizationRoutes(app: FastifyInstance) {
  app.get('/orgs/:orgSlug/dashboard', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const now = new Date();
    const horizon = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
    const [upcoming, alerts, links, analytics] = await Promise.all([
      app.prisma.booking.findMany({
        where: {
          organizationId: m.organizationId,
          status: { in: [BookingStatus.CONFIRMED, BookingStatus.PENDING] },
          checkInUtc: { lte: horizon },
          checkOutUtc: { gte: now },
        },
        orderBy: { checkInUtc: 'asc' },
        take: 50,
        include: { rentableUnit: true },
      }),
      app.prisma.conflictAlert.findMany({
        where: { organizationId: m.organizationId, dismissedAt: null },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
      app.prisma.listingLink.findMany({
        where: { rentableUnit: { property: { organizationId: m.organizationId } } },
        include: {
          rentableUnit: { include: { property: true } },
          airbnbHostAccount: { select: { id: true, label: true } },
        },
        take: 100,
      }),
      getSiteAnalyticsSummary(app.prisma, m.organizationId),
    ]);
    return reply.send({
      upcoming,
      alerts: alerts.map((a) => ({
        id: a.id,
        message: a.summary,
        severity: a.severity,
        createdAt: a.createdAt,
      })),
      listingLinks: links,
      analytics,
    });
  });

  app.get('/orgs/:orgSlug/analytics/visits', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const q = z
      .object({
        days: z.coerce.number().int().min(1).max(90).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
        offset: z.coerce.number().int().min(0).optional(),
      })
      .safeParse(req.query);
    if (!q.success) return reply.status(400).send({ error: q.error.flatten() });
    const data = await listRecentSiteVisits(app.prisma, m.organizationId, q.data);
    return reply.send(data);
  });

  app.post('/orgs/:orgSlug/invites', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const body = z
      .object({
        email: z.string().email(),
        role: z.nativeEnum(MembershipRole).default(MembershipRole.CARETAKER),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });

    const token = crypto.randomUUID();
    const invite = await app.prisma.invite.create({
      data: {
        organizationId: m.organizationId,
        email: body.data.email.toLowerCase(),
        role: body.data.role,
        token,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        invitedByUserId: req.user.sub,
      },
    });
    return reply.send({ invite: { id: invite.id, token: invite.token, expiresAt: invite.expiresAt } });
  });

  /** Airbnb host grouping labels (admin Host tab); requires prisma migration for AirbnbHostAccount. */
  app.get('/orgs/:orgSlug/airbnb-host-accounts', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const rows = await app.prisma.airbnbHostAccount.findMany({
      where: { organizationId: m.organizationId },
      orderBy: { createdAt: 'asc' },
      include: { _count: { select: { listingLinks: true } } },
    });
    return reply.send({
      accounts: rows.map((a) => ({
        id: a.id,
        label: a.label,
        notes: a.notes,
        createdAt: a.createdAt,
        updatedAt: a.updatedAt,
        listingLinkCount: a._count.listingLinks,
      })),
    });
  });

  app.post('/orgs/:orgSlug/airbnb-host-accounts', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const body = z
      .object({
        label: z.string().min(1).max(120),
        notes: z.string().max(8000).nullable().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    const acc = await app.prisma.airbnbHostAccount.create({
      data: {
        organizationId: m.organizationId,
        label: body.data.label.trim(),
        notes: body.data.notes?.trim() ?? null,
      },
    });
    return reply.send({ account: acc });
  });

  app.patch('/orgs/:orgSlug/airbnb-host-accounts/:accountId', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const accountId = (req.params as { accountId: string }).accountId;
    const body = z
      .object({
        label: z.string().min(1).max(120).optional(),
        notes: z.union([z.string().max(8000), z.null()]).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    const patched = await app.prisma.airbnbHostAccount.updateMany({
      where: { id: accountId, organizationId: m.organizationId },
      data: {
        ...(body.data.label !== undefined ? { label: body.data.label.trim() } : {}),
        ...(body.data.notes !== undefined ? { notes: body.data.notes === null ? null : body.data.notes.trim() } : {}),
      },
    });
    if (patched.count === 0) return reply.status(404).send({ error: 'Account not found' });
    const acc = await app.prisma.airbnbHostAccount.findUniqueOrThrow({ where: { id: accountId } });
    return reply.send({ account: acc });
  });

  app.delete('/orgs/:orgSlug/airbnb-host-accounts/:accountId', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const accountId = (req.params as { accountId: string }).accountId;
    const del = await app.prisma.airbnbHostAccount.deleteMany({
      where: { id: accountId, organizationId: m.organizationId },
    });
    if (del.count === 0) return reply.status(404).send({ error: 'Account not found' });
    return reply.send({ ok: true });
  });

  app.get('/orgs/:orgSlug/properties', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const rows = await app.prisma.property.findMany({
      where: { organizationId: m.organizationId },
      include: {
        units: {
          include: {
            listingLinks: { include: { airbnbHostAccount: { select: { id: true, label: true } } } },
            children: true,
          },
        },
      },
    });
    return reply.send({ properties: rows });
  });

  const propertyBody = z.object({
    name: z.string().min(1),
    slug: z
      .string()
      .min(1)
      .regex(/^[a-z0-9-]+$/),
  });

  app.post('/orgs/:orgSlug/properties', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const body = propertyBody.safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    try {
      const p = await app.prisma.property.create({
        data: {
          organizationId: m.organizationId,
          name: body.data.name,
          slug: body.data.slug,
        },
      });
      return reply.send({ property: p });
    } catch {
      return reply.status(409).send({ error: 'Property slug already exists' });
    }
  });

  app.patch('/orgs/:orgSlug/properties/:propertySlug', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const body = z
      .object({
        name: z.string().min(1).optional(),
        googlePlaceId: z.union([z.string(), z.literal('')]).nullable().optional(),
      })
      .refine((data) => data.name !== undefined || data.googlePlaceId !== undefined, {
        message: 'Provide name and/or googlePlaceId',
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    const propertySlug = (req.params as { propertySlug: string }).propertySlug;
    const data: { name?: string; googlePlaceId?: string | null } = {};
    if (body.data.name !== undefined) data.name = body.data.name;
    if (body.data.googlePlaceId !== undefined) {
      const t =
        body.data.googlePlaceId === null
          ? ''
          : typeof body.data.googlePlaceId === 'string'
            ? body.data.googlePlaceId.trim()
            : '';
      data.googlePlaceId = t.length === 0 ? null : t;
    }
    const p = await app.prisma.property.updateMany({
      where: { organizationId: m.organizationId, slug: propertySlug },
      data,
    });
    if (p.count === 0) return reply.status(404).send({ error: 'Not found' });
    return reply.send({ ok: true });
  });

  app.delete('/orgs/:orgSlug/properties/:propertySlug', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const propertySlug = (req.params as { propertySlug: string }).propertySlug;
    await app.prisma.property.deleteMany({
      where: { organizationId: m.organizationId, slug: propertySlug },
    });
    return reply.send({ ok: true });
  });

  const unitBody = z.object({
    name: z.string().min(1),
    slug: z
      .string()
      .min(1)
      .regex(/^[a-z0-9-]+$/),
    kind: z.nativeEnum(RentableUnitKind).default(RentableUnitKind.WHOLE_HOME),
    parentRentableUnitId: z.string().uuid().nullable().optional(),
  });

  app.post('/orgs/:orgSlug/properties/:propertySlug/units', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const body = unitBody.safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    const propertySlug = (req.params as { propertySlug: string }).propertySlug;
    const prop = await app.prisma.property.findFirst({
      where: { organizationId: m.organizationId, slug: propertySlug },
    });
    if (!prop) return reply.status(404).send({ error: 'Property not found' });
    try {
      const u = await app.prisma.rentableUnit.create({
        data: {
          propertyId: prop.id,
          name: body.data.name,
          slug: body.data.slug,
          kind: body.data.kind,
          parentRentableUnitId: body.data.parentRentableUnitId ?? undefined,
        },
      });
      return reply.send({ unit: u });
    } catch {
      return reply.status(409).send({ error: 'Unit slug collision' });
    }
  });

  app.patch('/orgs/:orgSlug/rentable-units/:unitId', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const unitId = (req.params as { unitId: string }).unitId;
    const body = unitBody.partial().omit({ slug: true }).safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    const count = await app.prisma.rentableUnit.count({
      where: { id: unitId, property: { organizationId: m.organizationId } },
    });
    if (!count) return reply.status(404).send({ error: 'Unit not found' });
    const u = await app.prisma.rentableUnit.update({
      where: { id: unitId },
      data: body.data,
    });
    return reply.send({ unit: u });
  });

  app.post('/orgs/:orgSlug/rentable-units/:unitId/listing-links', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const unitId = (req.params as { unitId: string }).unitId;
    const body = z
      .object({
        channel: z.string().min(1),
        inboundIcalUrl: z.string().url().nullable().optional(),
        externalLabel: z.string().nullable().optional(),
        outboundFeedSlug: z.string().min(8).regex(/^[a-z0-9-]+$/).optional(),
        airbnbHostAccountId: z.string().uuid().nullable().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    const count = await app.prisma.rentableUnit.count({
      where: { id: unitId, property: { organizationId: m.organizationId } },
    });
    if (!count) return reply.status(404).send({ error: 'Unit not found' });
    if (
      body.data.airbnbHostAccountId &&
      !(await airbnbHostAccountInOrg(app, m.organizationId, body.data.airbnbHostAccountId))
    ) {
      return reply.status(400).send({ error: 'Airbnb account not found for this org' });
    }
    const slug = body.data.outboundFeedSlug ?? crypto.randomBytes(10).toString('hex');
    try {
      const link = await app.prisma.listingLink.create({
        data: {
          rentableUnitId: unitId,
          channel: body.data.channel,
          inboundIcalUrl: body.data.inboundIcalUrl ?? undefined,
          externalLabel: body.data.externalLabel ?? undefined,
          outboundFeedSlug: slug,
          airbnbHostAccountId: body.data.airbnbHostAccountId ?? undefined,
        },
      });
      return reply.send({ listingLink: link });
    } catch {
      return reply.status(409).send({ error: 'Could not create listing link (e.g. duplicate outbound feed slug)' });
    }
  });

  app.patch('/orgs/:orgSlug/listing-links/:linkId', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const linkId = (req.params as { linkId: string }).linkId;
    const body = z
      .object({
        inboundIcalUrl: z.string().url().nullable().optional(),
        externalLabel: z.string().nullable().optional(),
        airbnbHostAccountId: z.string().uuid().nullable().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    const owned = await app.prisma.listingLink.count({
      where: { id: linkId, rentableUnit: { property: { organizationId: m.organizationId } } },
    });
    if (!owned) return reply.status(404).send({ error: 'Not found' });
    if (
      body.data.airbnbHostAccountId &&
      !(await airbnbHostAccountInOrg(app, m.organizationId, body.data.airbnbHostAccountId))
    ) {
      return reply.status(400).send({ error: 'Airbnb account not found for this org' });
    }
    const patch: Prisma.ListingLinkUpdateInput = {};
    if (body.data.inboundIcalUrl !== undefined) patch.inboundIcalUrl = body.data.inboundIcalUrl ?? null;
    if (body.data.externalLabel !== undefined) patch.externalLabel = body.data.externalLabel;
    if (body.data.airbnbHostAccountId !== undefined) {
      patch.airbnbHostAccount = body.data.airbnbHostAccountId
        ? { connect: { id: body.data.airbnbHostAccountId } }
        : { disconnect: true };
    }
    const updated = await app.prisma.listingLink.update({
      where: { id: linkId },
      data: patch,
    });
    return reply.send({ listingLink: updated });
  });

  /** Airbnb listing URL, inbound iCal, optional profile tag, gallery scrape append — isolated from CMS marketing PUT. */
  app.patch('/orgs/:orgSlug/rentable-units/:unitId/host-channel', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const unitId = (req.params as { unitId: string }).unitId;
    const patchHostChannelBody = z.object({
      airbnbListingUrl: z.union([z.string().trim().pipe(z.string().url()), z.null()]).optional(),
      airbnbProfileLabel: z.union([z.string().max(200).trim(), z.literal(''), z.null()]).optional(),
      inboundIcalUrl: z.union([z.string().url(), z.null()]).optional(),
      airbnbHostAccountId: z.union([z.string().uuid(), z.null()]).optional(),
      appendGalleryUrls: z.array(z.string().url()).max(96).optional(),
    });
    const parsed = patchHostChannelBody.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });

    const unitOk = await app.prisma.rentableUnit.findFirst({
      where: { id: unitId, property: { organizationId: m.organizationId } },
      select: { id: true },
    });
    if (!unitOk) return reply.status(404).send({ error: 'Unit not found' });

    const d = parsed.data;

    if (
      d.airbnbHostAccountId &&
      !(await airbnbHostAccountInOrg(app, m.organizationId, d.airbnbHostAccountId))
    ) {
      return reply.status(400).send({ error: 'Airbnb profile not found for this org' });
    }

    let galleryAppendSummary: { addedCount: number; galleryTotal: number } | undefined;

    const needsListingStub =
      d.airbnbListingUrl !== undefined ||
      d.airbnbProfileLabel !== undefined ||
      (d.appendGalleryUrls !== undefined && d.appendGalleryUrls.length > 0);

    if (needsListingStub) {
      const lp = await ensureRentableUnitListingStub(app, m.organizationId, unitId);
      if (!lp) return reply.status(404).send({ error: 'Unit not found' });
      const listingPatch: Prisma.RentableUnitListingUpdateInput = {};
      if (d.airbnbListingUrl !== undefined) {
        listingPatch.airbnbListingUrl = d.airbnbListingUrl;
      }
      if (d.airbnbProfileLabel !== undefined) {
        listingPatch.airbnbProfileLabel =
          d.airbnbProfileLabel === null || d.airbnbProfileLabel === '' ? null : d.airbnbProfileLabel;
      }
      if (d.appendGalleryUrls !== undefined && d.appendGalleryUrls.length > 0) {
        const fresh = await app.prisma.rentableUnitListing.findUnique({ where: { rentableUnitId: unitId } });
        const merged = stayGalleryMergeAppend(fresh?.galleryImageUrls, d.appendGalleryUrls, MAX_STAY_GALLERY_URLS);
        listingPatch.galleryImageUrls = stayGalleryToJson(merged.slots);
        galleryAppendSummary = { addedCount: merged.addedCount, galleryTotal: merged.slots.length };
      }
      if (Object.keys(listingPatch).length > 0) {
        await app.prisma.rentableUnitListing.update({
          where: { rentableUnitId: unitId },
          data: listingPatch,
        });
      }
    }

    if (d.inboundIcalUrl !== undefined) {
      const airbnbLink = await app.prisma.listingLink.findFirst({
        where: { rentableUnitId: unitId, channel: 'AIRBNB' },
      });
      if (!airbnbLink && d.inboundIcalUrl !== null) {
        await app.prisma.listingLink.create({
          data: {
            rentableUnitId: unitId,
            channel: 'AIRBNB',
            inboundIcalUrl: d.inboundIcalUrl,
            outboundFeedSlug: crypto.randomBytes(10).toString('hex'),
            ...(d.airbnbHostAccountId ? { airbnbHostAccountId: d.airbnbHostAccountId } : {}),
          },
        });
      } else if (airbnbLink) {
        const linkPatch: Prisma.ListingLinkUpdateInput = { inboundIcalUrl: d.inboundIcalUrl };
        if (d.airbnbHostAccountId !== undefined) {
          linkPatch.airbnbHostAccount = d.airbnbHostAccountId
            ? { connect: { id: d.airbnbHostAccountId } }
            : { disconnect: true };
        }
        await app.prisma.listingLink.update({
          where: { id: airbnbLink.id },
          data: linkPatch,
        });
      }
    } else if (d.airbnbHostAccountId !== undefined) {
      const airbnbLink = await app.prisma.listingLink.findFirst({
        where: { rentableUnitId: unitId, channel: 'AIRBNB' },
      });
      if (!airbnbLink && d.airbnbHostAccountId) {
        await app.prisma.listingLink.create({
          data: {
            rentableUnitId: unitId,
            channel: 'AIRBNB',
            inboundIcalUrl: null,
            outboundFeedSlug: crypto.randomBytes(10).toString('hex'),
            airbnbHostAccountId: d.airbnbHostAccountId,
          },
        });
      } else if (airbnbLink) {
        await app.prisma.listingLink.update({
          where: { id: airbnbLink.id },
          data: {
            airbnbHostAccount: d.airbnbHostAccountId
              ? { connect: { id: d.airbnbHostAccountId } }
              : { disconnect: true },
          },
        });
      }
    }

    return reply.send({
      ok: true,
      ...(galleryAppendSummary ? { galleryAppend: galleryAppendSummary } : {}),
    });
  });

  /** Pull inbound iCal URLs for this org, upsert mirror bookings, cancel stale mirrors (two-way inbound leg). */
  app.post('/orgs/:orgSlug/channels/sync-ical', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const result = await syncInboundIcals(app.prisma, app.notify, { organizationId: m.organizationId });
    const compoundBlocksRefreshed = await refreshCompoundAvailabilityBlocksForOrg(
      app.prisma,
      m.organizationId,
    );
    const staleAlertsDismissed = await app.prisma.conflictAlert.updateMany({
      where: {
        organizationId: m.organizationId,
        dismissedAt: null,
        summary: 'Booking clashes with existing hold or reservation',
      },
      data: { dismissedAt: new Date() },
    });
    return reply.send({
      ...result,
      compoundBlocksRefreshed,
      staleAlertsDismissed: staleAlertsDismissed.count,
    });
  });

  app.get('/orgs/:orgSlug/bookings', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    // Wide overlap window for admin calendar — past stays must load for history view.
    const horizonPast = new Date(Date.now() - 1825 * 24 * 60 * 60 * 1000); // ~5 years
    const horizonFuture = new Date(Date.now() + 540 * 24 * 60 * 60 * 1000); // ~18 months ahead
    await refreshCompoundAvailabilityBlocksForOrg(app.prisma, m.organizationId);
    const rows = await app.prisma.booking.findMany({
      where: {
        organizationId: m.organizationId,
        checkInUtc: { lt: horizonFuture },
        checkOutUtc: { gt: horizonPast },
      },
      orderBy: { checkInUtc: 'desc' },
      take: 5000,
      include: {
        rentableUnit: true,
        offerSelections: { include: { landingOffer: { select: { id: true, label: true } } } },
      },
    });
    const blockRows = await app.prisma.availabilityBlock.findMany({
      where: {
        organizationId: m.organizationId,
        reason: AvailabilityBlockReason.BOOKING,
        bookingId: { not: null },
        startsAtUtc: { lt: horizonFuture },
        endsAtUtc: { gt: horizonPast },
        booking: { status: { in: [BookingStatus.CONFIRMED, BookingStatus.PENDING] } },
      },
      include: {
        rentableUnit: { select: { id: true, name: true, slug: true } },
        booking: {
          include: {
            rentableUnit: { select: { id: true, name: true, slug: true } },
            offerSelections: { include: { landingOffer: { select: { id: true, label: true } } } },
          },
        },
      },
    });
    const compoundBlocks = blockRows
      .filter(
        (row) =>
          row.booking &&
          row.rentableUnitId !== row.booking.rentableUnitId,
      )
      .map((row) => ({
        id: row.id,
        startsAtUtc: row.startsAtUtc,
        endsAtUtc: row.endsAtUtc,
        rentableUnit: row.rentableUnit,
        booking: row.booking,
      }));
    return reply.send({ bookings: rows, compoundBlocks });
  });

  app.post('/orgs/:orgSlug/bookings', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const body = z
      .object({
        rentableUnitId: z.string().uuid(),
        checkInUtc: z.coerce.date(),
        checkOutUtc: z.coerce.date(),
        guestName: z.string().optional(),
        guestEmail: z.string().email().optional(),
        guestPhone: z.string().optional(),
        note: z.string().optional(),
        offerIds: z.array(z.string().uuid()).max(24).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });

    const unitOk = await app.prisma.rentableUnit.count({
      where: { id: body.data.rentableUnitId, property: { organizationId: m.organizationId } },
    });
    if (!unitOk) return reply.status(404).send({ error: 'Unit not found' });

    const offerCheck = await validateOffersForBookingUnit(
      app.prisma,
      m.organizationId,
      body.data.rentableUnitId,
      body.data.offerIds,
    );
    if (!offerCheck.ok) return reply.status(400).send({ error: offerCheck.error });

    const res = await upsertConfirmedBooking(app.prisma, app.notify, {
      organizationId: m.organizationId,
      rentableUnitId: body.data.rentableUnitId,
      checkInUtc: body.data.checkInUtc,
      checkOutUtc: body.data.checkOutUtc,
      source: BookingSource.MANUAL,
      guestName: body.data.guestName,
      guestEmail: body.data.guestEmail,
      guestPhone: body.data.guestPhone,
      note: body.data.note,
      sendCaretakerNotifications: true,
      landingOfferIds: offerCheck.ids,
    });
    if (!res.ok) return reply.status(409).send({ conflict: true, clash: res.clash });
    return reply.send({ booking: res.booking });
  });

  app.post('/orgs/:orgSlug/bookings/:bookingId/confirm', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const bookingId = (req.params as { bookingId: string }).bookingId;
    const row = await confirmPendingBooking(app.prisma, app.notify, bookingId, (req.params as { orgSlug: string }).orgSlug);
    if (!row) return reply.status(404).send({ error: 'Pending booking not found' });
    return reply.send({ booking: row });
  });

  app.post('/orgs/:orgSlug/bookings/:bookingId/release-hold', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const { bookingId } = req.params as { bookingId: string };
    const released = await releasePendingWebsiteHold(app.prisma, bookingId, m.organizationId);
    if (!released) {
      return reply.status(409).send({
        error: 'This request is not a pending website hold. Refresh Bookings to see its current status.',
      });
    }
    return reply.send({ released: true });
  });

  app.patch('/orgs/:orgSlug/bookings/:bookingId', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const bookingId = (req.params as { bookingId: string }).bookingId;
    const body = z
      .object({
        guestName: z.string().max(200).nullable().optional(),
        guestEmail: z.union([z.string().email(), z.literal(''), z.null()]).optional(),
        guestPhone: z.string().max(40).nullable().optional(),
        note: z.string().max(4000).nullable().optional(),
        travellingWithPets: z.boolean().nullable().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    if (Object.keys(body.data).length === 0) {
      return reply.status(400).send({ error: 'No fields to update' });
    }
    const exists = await app.prisma.booking.findFirst({
      where: { id: bookingId, organizationId: m.organizationId },
    });
    if (!exists) return reply.status(404).send({ error: 'Booking not found' });

    const data: Prisma.BookingUpdateInput = {};
    if (body.data.guestName !== undefined) {
      data.guestName = body.data.guestName === null ? null : body.data.guestName.trim() || null;
    }
    if (body.data.guestEmail !== undefined) {
      data.guestEmail =
        body.data.guestEmail === null || body.data.guestEmail === '' ? null : body.data.guestEmail;
    }
    if (body.data.guestPhone !== undefined) {
      data.guestPhone = body.data.guestPhone === null ? null : body.data.guestPhone.trim() || null;
    }
    if (body.data.note !== undefined) {
      data.note = body.data.note === null ? null : body.data.note.trim() || null;
    }
    if (body.data.travellingWithPets !== undefined) data.travellingWithPets = body.data.travellingWithPets;

    const booking = await app.prisma.booking.update({
      where: { id: bookingId },
      data,
      include: { rentableUnit: true },
    });
    return reply.send({ booking });
  });

  app.post('/orgs/:orgSlug/availability-blocks', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, [
      MembershipRole.OWNER,
      MembershipRole.ADMIN,
      MembershipRole.STAFF_BLOCK,
    ]);
    if (!m) return;
    const body = z
      .object({
        rentableUnitId: z.string().uuid(),
        startsAtUtc: z.coerce.date(),
        endsAtUtc: z.coerce.date(),
        reason: z.nativeEnum(AvailabilityBlockReason),
        note: z.string().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });

    const isOps = opsRoles.includes(m.role);
    const isStaffBlock = m.role === MembershipRole.STAFF_BLOCK;
    if (!isOps && !isStaffBlock) return reply.status(403).send({ error: 'Forbidden' });
    if (body.data.reason === AvailabilityBlockReason.MAINTENANCE && !isOps) {
      return reply.status(403).send({ error: 'Only admins can schedule maintenance' });
    }
    if (body.data.reason === AvailabilityBlockReason.PERSONAL_HOLD && !(isOps || isStaffBlock)) {
      return reply.status(403).send({ error: 'Forbidden' });
    }
    if (body.data.reason === AvailabilityBlockReason.BOOKING) {
      return reply.status(400).send({ error: 'BOOKING blocks are created only via reservations' });
    }

    const unitOk = await app.prisma.rentableUnit.count({
      where: { id: body.data.rentableUnitId, property: { organizationId: m.organizationId } },
    });
    if (!unitOk) return reply.status(404).send({ error: 'Unit not found' });

    await app.prisma.availabilityBlock.create({
      data: {
        organizationId: m.organizationId,
        rentableUnitId: body.data.rentableUnitId,
        startsAtUtc: body.data.startsAtUtc,
        endsAtUtc: body.data.endsAtUtc,
        reason: body.data.reason,
        note: body.data.note,
        createdByUserId: req.user.sub,
      },
    });
    return reply.send({ ok: true });
  });

  app.post('/orgs/:orgSlug/conflict-alerts/dismiss-all', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const r = await app.prisma.conflictAlert.updateMany({
      where: { organizationId: m.organizationId, dismissedAt: null },
      data: { dismissedAt: new Date() },
    });
    return reply.send({ ok: true, dismissed: r.count });
  });

  app.post('/orgs/:orgSlug/conflict-alerts/:alertId/dismiss', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const alertId = (req.params as { alertId: string }).alertId;
    const r = await app.prisma.conflictAlert.updateMany({
      where: { id: alertId, organizationId: m.organizationId, dismissedAt: null },
      data: { dismissedAt: new Date() },
    });
    return reply.send({ ok: true, dismissed: r.count });
  });

  /* --- CMS --- */
  app.get('/orgs/:orgSlug/cms/site-settings', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const row = await app.prisma.orgSiteSettings.findUnique({ where: { organizationId: m.organizationId } });
    return reply.send({
      homepageKind: row?.homepageKind ?? OrgHomepageKind.LISTING_GRID,
      googlePlaceId: row?.googlePlaceId ?? '',
      airbnbReviewsListingUrl: row?.airbnbReviewsListingUrl ?? '',
    });
  });

  app.patch('/orgs/:orgSlug/cms/site-settings', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const patchSchema = z
      .object({
        homepageKind: z.nativeEnum(OrgHomepageKind).optional(),
        googlePlaceId: z.union([z.string(), z.literal('')]).nullable().optional(),
        airbnbReviewsListingUrl: z.union([z.string(), z.literal('')]).nullable().optional(),
      })
      .refine((data) => data.homepageKind != null || data.googlePlaceId !== undefined || data.airbnbReviewsListingUrl !== undefined, {
        message: 'Provide homepageKind or at least one review sync field.',
      })
      .safeParse(req.body);
    if (!patchSchema.success) return reply.status(400).send({ error: patchSchema.error.flatten() });
    const p = patchSchema.data;
    const cur = await app.prisma.orgSiteSettings.findUnique({
      where: { organizationId: m.organizationId },
    });

    let googlePatch: string | null | undefined;
    if (p.googlePlaceId === undefined) googlePatch = undefined;
    else if (p.googlePlaceId === null) googlePatch = null;
    else {
      const trimmed = typeof p.googlePlaceId === 'string' ? p.googlePlaceId.trim() : '';
      googlePatch = trimmed.length === 0 ? null : trimmed;
    }
    const gpStored = googlePatch === undefined ? cur?.googlePlaceId ?? null : googlePatch;

    let airbnbPatch: string | null | undefined;
    if (p.airbnbReviewsListingUrl === undefined) airbnbPatch = undefined;
    else if (typeof p.airbnbReviewsListingUrl === 'string') {
      const t = p.airbnbReviewsListingUrl.trim();
      airbnbPatch = t === '' ? null : t;
    } else airbnbPatch = null;

    if (typeof airbnbPatch === 'string' && airbnbPatch.length > 10) {
      try {
        void new URL(airbnbPatch);
      } catch {
        return reply.status(400).send({ error: 'airbnbReviewsListingUrl must be a valid HTTP(S) URL or empty.' });
      }
      if (!/airbnb\.|abnb/i.test(airbnbPatch)) {
        return reply.status(400).send({
          error: 'airbnbReviewsListingUrl should point to an Airbnb listing (airbnb.co / airbnb.com).',
        });
      }
    }
    const airbnbStored = airbnbPatch === undefined ? cur?.airbnbReviewsListingUrl ?? null : airbnbPatch;
    const homepageNext = p.homepageKind ?? cur?.homepageKind ?? OrgHomepageKind.LISTING_GRID;

    await app.prisma.orgSiteSettings.upsert({
      where: { organizationId: m.organizationId },
      create: {
        organizationId: m.organizationId,
        homepageKind: homepageNext,
        googlePlaceId: gpStored ?? null,
        airbnbReviewsListingUrl: airbnbStored ?? null,
      },
      update: {
        homepageKind: homepageNext,
        ...(googlePatch !== undefined ? { googlePlaceId: googlePatch ?? null } : {}),
        ...(airbnbPatch !== undefined ? { airbnbReviewsListingUrl: airbnbPatch ?? null } : {}),
      },
    });
    const rowAfter = await app.prisma.orgSiteSettings.findUnique({
      where: { organizationId: m.organizationId },
    });
    return reply.send({
      ok: true,
      homepageKind: rowAfter?.homepageKind ?? OrgHomepageKind.LISTING_GRID,
      googlePlaceId: rowAfter?.googlePlaceId ?? '',
      airbnbReviewsListingUrl: rowAfter?.airbnbReviewsListingUrl ?? '',
    });
  });

  app.get('/orgs/:orgSlug/cms/unit-listings', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const props: PropertyWithUnitsForListings[] = await app.prisma.property.findMany({
      where: { organizationId: m.organizationId },
      orderBy: { createdAt: 'asc' },
      include: {
        units: { orderBy: { slug: 'asc' }, include: { listingProfile: true, listingLinks: true } },
      },
    });
    const units = props.flatMap((p: PropertyWithUnitsForListings) =>
      p.units.map((u: PropertyWithUnitsForListings['units'][number]) => ({
        propertySlug: p.slug,
        propertyName: p.name,
        unit: u,
        listingProfile: u.listingProfile,
      })),
    );
    return reply.send({ units });
  });

  const listingProfileUpsertBody = z.object({
    published: z.boolean().optional(),
    sortOrder: z.number().int().optional(),
    matrixRole: z.nativeEnum(RentableUnitMatrixRole).optional(),
    cardTitle: z.string().min(1),
    cardShort: z.string().max(4000),
    bestFor: z.array(z.string()).optional(),
    descriptionMarkdown: z.string().min(1),
    highlights: z.array(z.string()).optional(),
    amenities: z.array(z.string()).optional(),
    ctaLabel: z.union([z.string(), z.null()]).optional(),
    weekdayPriceMinor: z.union([z.number().int(), z.null()]).optional(),
    fridayPriceMinor: z.union([z.number().int(), z.null()]).optional(),
    saturdayPriceMinor: z.union([z.number().int(), z.null()]).optional(),
    sundayPriceMinor: z.union([z.number().int(), z.null()]).optional(),
    longWeekendPriceMinor: z.union([z.number().int(), z.null()]).optional(),
    extraGuestPriceMinor: z.union([z.number().int(), z.null()]).optional(),
    guestsHint: z.union([z.number().int(), z.null()]).optional(),
    bedroomsHint: z.union([z.number().int(), z.null()]).optional(),
    seoTitle: z.union([z.string(), z.null()]).optional(),
    seoDescription: z.union([z.string(), z.null()]).optional(),
    detailHeroUrl: z
      .union([
        z.string().url(),
        z.string().regex(/^\/[^\s]+$/),
        z.literal(''),
        z.null(),
      ])
      .optional(),
    airbnbProfileLabel: z.union([z.string().max(200), z.literal(''), z.null()]).optional(),
    airbnbListingUrl: z.union([z.string().url(), z.literal(''), z.null()]).optional(),
    galleryImageUrls: z
      .array(
        z.union([
          z.string().url(),
          z.object({
            url: z.string().url(),
            category: z.nativeEnum(GalleryCategory).nullable().optional(),
          }),
        ]),
      )
      .max(MAX_STAY_GALLERY_URLS)
      .optional(),
  });

  app.put('/orgs/:orgSlug/rentable-units/:unitId/listing-profile', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const unitId = (req.params as { unitId: string }).unitId;
    const parsed = listingProfileUpsertBody.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: parsed.error.flatten() });

    const unit = await app.prisma.rentableUnit.findFirst({
      where: { id: unitId, property: { organizationId: m.organizationId } },
      select: { id: true },
    });
    if (!unit) return reply.status(404).send({ error: 'Unit not found' });

    const d = parsed.data;
    const detailHeroUrl =
      d.detailHeroUrl === undefined || d.detailHeroUrl === null || d.detailHeroUrl === ''
        ? null
        : d.detailHeroUrl;

    const airbnbListingUrl =
      d.airbnbListingUrl === undefined || d.airbnbListingUrl === null || d.airbnbListingUrl === ''
        ? null
        : d.airbnbListingUrl;

    const airbnbProfileLabel =
      d.airbnbProfileLabel === undefined || d.airbnbProfileLabel === null || d.airbnbProfileLabel === ''
        ? null
        : d.airbnbProfileLabel.trim();

    const galleryPersist = stayGalleryToJson(staySlotsFromListingUpsertBody(d.galleryImageUrls ?? []));

    const payload = {
      published: d.published ?? true,
      sortOrder: d.sortOrder ?? 0,
      matrixRole: d.matrixRole ?? RentableUnitMatrixRole.NONE,
      cardTitle: d.cardTitle.trim(),
      cardShort: d.cardShort.trim(),
      bestFor: d.bestFor ?? [],
      descriptionMarkdown: d.descriptionMarkdown,
      highlights: d.highlights ?? [],
      amenities: d.amenities ?? [],
      ctaLabel: d.ctaLabel === undefined ? null : d.ctaLabel,
      weekdayPriceMinor: d.weekdayPriceMinor ?? null,
      fridayPriceMinor: d.fridayPriceMinor ?? null,
      saturdayPriceMinor: d.saturdayPriceMinor ?? null,
      sundayPriceMinor: d.sundayPriceMinor ?? null,
      longWeekendPriceMinor: d.longWeekendPriceMinor ?? null,
      extraGuestPriceMinor: d.extraGuestPriceMinor ?? null,
      guestsHint: d.guestsHint ?? null,
      bedroomsHint: d.bedroomsHint ?? null,
      seoTitle: d.seoTitle ?? null,
      seoDescription: d.seoDescription ?? null,
      detailHeroUrl,
      airbnbProfileLabel,
      airbnbListingUrl,
      galleryImageUrls: galleryPersist,
    };

    const listing = await app.prisma.rentableUnitListing.upsert({
      where: { rentableUnitId: unitId },
      create: { rentableUnitId: unitId, ...payload },
      update: payload,
    });
    return reply.send({ listingProfile: listing });
  });

  /** Best-effort: fetch public listing HTML and extract muscache photo URLs (admin-only). */
  app.post('/orgs/:orgSlug/tools/airbnb-listing-images', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const body = z.object({ listingUrl: z.string().url() }).safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    try {
      const urls = await fetchAirbnbListingImageCandidates(body.data.listingUrl);
      return reply.send({ urls });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not load Airbnb listing HTML';
      return reply.status(422).send({ error: msg });
    }
  });

  app.get('/orgs/:orgSlug/cms/sections', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const rows = await app.prisma.siteSection.findMany({
      where: { organizationId: m.organizationId },
      orderBy: { sortOrder: 'asc' },
    });
    return reply.send({ sections: rows });
  });

  app.post('/orgs/:orgSlug/cms/sections', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const body = z
      .object({
        key: z.string().min(1).regex(/^[a-z0-9-]+$/),
        title: z.string().min(1),
        bodyMarkdown: z.string().min(1),
        sortOrder: z.number().int().optional(),
        published: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    try {
      const s = await app.prisma.siteSection.create({
        data: {
          organizationId: m.organizationId,
          key: body.data.key,
          title: body.data.title,
          bodyMarkdown: body.data.bodyMarkdown,
          sortOrder: body.data.sortOrder ?? 0,
          published: body.data.published ?? false,
        },
      });
      return reply.send({ section: s });
    } catch {
      return reply.status(409).send({ error: 'Section key exists' });
    }
  });

  app.patch('/orgs/:orgSlug/cms/sections/:key', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const key = decodeURIComponent((req.params as { key: string }).key);
    const body = z
      .object({
        title: z.string().optional(),
        bodyMarkdown: z.string().optional(),
        sortOrder: z.number().int().optional(),
        published: z.boolean().optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    await app.prisma.siteSection.updateMany({
      where: { organizationId: m.organizationId, key },
      data: body.data,
    });
    return reply.send({ ok: true });
  });

  app.get('/orgs/:orgSlug/cms/media', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const rows = await fetchMediaAssetsForOrg(app.prisma, m.organizationId);
    return reply.send({
      media: rows.map(({ linkedUnits, ...rest }) => ({
        ...rest,
        linkedRentableUnitIds: linkedUnits.map((x) => x.rentableUnitId),
      })),
    });
  });

  app.post('/orgs/:orgSlug/cms/media', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const galleryCategoryEnum = z.enum(['ROOM', 'OUTDOOR', 'PORCH', 'VIEW', 'OTHER']);
    const body = z
      .object({
        key: z.string().min(1).regex(/^[a-z0-9-]+$/),
        publicUrl: z
          .string()
          .min(1)
          .refine(
            (s) => /^https?:\/\/.+/i.test(s) || /^\/[^\s]+$/.test(s),
            'Use an http(s) URL or a root-relative path like /marketing/hero.jpg',
          ),
        alt: z.string().optional(),
        galleryCategory: galleryCategoryEnum.optional(),
        linkedRentableUnitIds: z.array(z.string().uuid()).max(64).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    try {
      const row = await app.prisma.mediaAsset.create({
        data: {
          organizationId: m.organizationId,
          key: body.data.key,
          publicUrl: body.data.publicUrl,
          alt: body.data.alt,
          galleryCategory: body.data.galleryCategory,
        },
      });
      const linkIds = body.data.linkedRentableUnitIds ?? [];
      if (linkIds.length > 0) {
        const ok = await setMediaLinkedRentableUnits(app.prisma, row.id, m.organizationId, linkIds);
        if (!ok) {
          await app.prisma.mediaAsset.delete({ where: { id: row.id } });
          return reply.status(400).send({
            error: 'linkedRentableUnitIds contains a unit ID that does not belong to this organization.',
          });
        }
      }
      const fullRow = (await fetchMediaAssetsForOrg(app.prisma, m.organizationId)).find((r) => r.id === row.id);
      const { linkedUnits, ...rest } = fullRow!;
      return reply.send({
        media: { ...rest, linkedRentableUnitIds: linkedUnits.map((x) => x.rentableUnitId) },
      });
    } catch {
      return reply.status(409).send({ error: 'Media key exists' });
    }
  });

  app.patch('/orgs/:orgSlug/cms/media/:mediaId', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const mediaId = (req.params as { mediaId: string }).mediaId;
    const galleryCategoryEnum = z.enum(['ROOM', 'OUTDOOR', 'PORCH', 'VIEW', 'OTHER']);
    const body = z
      .object({
        publicUrl: z
          .string()
          .min(1)
          .refine(
            (s) => /^https?:\/\/.+/i.test(s) || /^\/[^\s]+$/.test(s),
            'Use an http(s) URL or a root-relative path like /marketing/hero.jpg',
          )
          .optional(),
        alt: z.union([z.string(), z.null()]).optional(),
        galleryCategory: z.union([galleryCategoryEnum, z.null()]).optional(),
        linkedRentableUnitIds: z.array(z.string().uuid()).max(64).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });

    const existing = await ensureMediaAssetInOrg(app.prisma, m.organizationId, mediaId);
    if (!existing) return reply.status(404).send({ error: 'Media asset not found' });

    const data: { publicUrl?: string; alt?: string | null; galleryCategory?: GalleryCategory | null } = {};
    if (body.data.publicUrl !== undefined) data.publicUrl = body.data.publicUrl;
    if (body.data.alt !== undefined) data.alt = body.data.alt;
    if (body.data.galleryCategory !== undefined) data.galleryCategory = body.data.galleryCategory;

    const hasRowPatch = Object.keys(data).length > 0;
    const linksPatch = body.data.linkedRentableUnitIds !== undefined;

    if (!hasRowPatch && !linksPatch) {
      return reply.status(400).send({ error: 'No fields to update' });
    }

    if (hasRowPatch) {
      await app.prisma.mediaAsset.update({
        where: { id: mediaId },
        data,
      });
    }

    if (linksPatch) {
      const ok = await setMediaLinkedRentableUnits(
        app.prisma,
        mediaId,
        m.organizationId,
        body.data.linkedRentableUnitIds ?? [],
      );
      if (!ok) {
        return reply.status(400).send({
          error: 'linkedRentableUnitIds contains a unit ID that does not belong to this organization.',
        });
      }
    }

    const fullRow = (await fetchMediaAssetsForOrg(app.prisma, m.organizationId)).find((r) => r.id === mediaId);
    if (!fullRow) return reply.status(404).send({ error: 'Media asset not found' });

    const { linkedUnits, ...rest } = fullRow;
    return reply.send({
      media: { ...rest, linkedRentableUnitIds: linkedUnits.map((x) => x.rentableUnitId) },
    });
  });

  app.get('/orgs/:orgSlug/cms/offers', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const rows = await app.prisma.landingOffer.findMany({
      where: { organizationId: m.organizationId },
      orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
    });
    return reply.send({ offers: rows });
  });

  app.post('/orgs/:orgSlug/cms/offers', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const body = z
      .object({
        code: z.string().min(1).max(64),
        label: z.string().min(1).max(500),
        detailMarkdown: z.union([z.string().max(20000), z.null()]).optional(),
        validFrom: z.union([z.string().regex(ISO_DATE_ONLY), z.literal(''), z.null()]).optional(),
        validTo: z.union([z.string().regex(ISO_DATE_ONLY), z.literal(''), z.null()]).optional(),
        showOnHomeTicker: z.boolean().optional(),
        sortOrder: z.number().int().optional(),
        published: z.boolean().optional(),
        rentableUnitId: z.union([z.string().uuid(), z.null()]).optional(),
      })
      .safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });

    const code = normalizeOfferCode(body.data.code);
    if (code.length < 2) {
      return reply.status(400).send({
        error: 'Code must be at least 2 characters (letters, digits, hyphen, or underscore) after normalizing.',
      });
    }

    const unitRef = body.data.rentableUnitId;
    if (unitRef) {
      const okUnit = await app.prisma.rentableUnit.count({
        where: { id: unitRef, property: { organizationId: m.organizationId } },
      });
      if (!okUnit) return reply.status(400).send({ error: 'Unit not found' });
    }

    const parseDate = (v: string | null | undefined): Date | null => {
      if (v === undefined || v === null || v === '') return null;
      const d = landingOfferDateFromBody(v);
      if (d === undefined) throw new Error('bad_date');
      return d;
    };

    let validFrom: Date | null;
    let validTo: Date | null;
    try {
      validFrom = parseDate(body.data.validFrom);
      validTo = parseDate(body.data.validTo);
    } catch {
      return reply.status(400).send({ error: 'validFrom and validTo must be YYYY-MM-DD when set.' });
    }
    if (validFrom && validTo && validFrom.getTime() > validTo.getTime()) {
      return reply.status(400).send({ error: 'validFrom must be on or before validTo.' });
    }

    const clash = await app.prisma.landingOffer.findFirst({
      where: { organizationId: m.organizationId, code },
      select: { id: true },
    });
    if (clash) return reply.status(400).send({ error: 'An offer with this code already exists in your organization.' });

    const detail =
      body.data.detailMarkdown === undefined
        ? null
        : body.data.detailMarkdown === null
          ? null
          : body.data.detailMarkdown.trim() || null;

    const row = await app.prisma.landingOffer.create({
      data: {
        organizationId: m.organizationId,
        code,
        label: body.data.label.trim(),
        detailMarkdown: detail,
        validFrom,
        validTo,
        showOnHomeTicker: body.data.showOnHomeTicker ?? true,
        sortOrder: body.data.sortOrder ?? 0,
        published: body.data.published ?? true,
        rentableUnitId: unitRef === undefined ? null : unitRef,
      },
    });
    return reply.send({ offer: row });
  });

  app.patch('/orgs/:orgSlug/cms/offers/:offerId', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const offerId = (req.params as { offerId: string }).offerId;
    const patch = z
      .object({
        code: z.string().min(1).max(64).optional(),
        label: z.string().min(1).max(500).optional(),
        detailMarkdown: z.union([z.string().max(20000), z.null()]).optional(),
        validFrom: z.union([z.string().regex(ISO_DATE_ONLY), z.literal(''), z.null()]).optional(),
        validTo: z.union([z.string().regex(ISO_DATE_ONLY), z.literal(''), z.null()]).optional(),
        showOnHomeTicker: z.boolean().optional(),
        sortOrder: z.number().int().optional(),
        published: z.boolean().optional(),
        rentableUnitId: z.union([z.string().uuid(), z.null()]).optional(),
      })
      .safeParse(req.body);
    if (!patch.success) return reply.status(400).send({ error: patch.error.flatten() });
    const exists = await app.prisma.landingOffer.findFirst({
      where: { id: offerId, organizationId: m.organizationId },
    });
    if (!exists) return reply.status(404).send({ error: 'Offer not found' });

    if (patch.data.rentableUnitId) {
      const okUnit = await app.prisma.rentableUnit.count({
        where: { id: patch.data.rentableUnitId, property: { organizationId: m.organizationId } },
      });
      if (!okUnit) return reply.status(400).send({ error: 'Unit not found' });
    }

    let nextCode = exists.code;
    if (patch.data.code != null) {
      nextCode = normalizeOfferCode(patch.data.code);
      if (nextCode.length < 2) {
        return reply.status(400).send({
          error: 'Code must be at least 2 characters (letters, digits, hyphen, or underscore) after normalizing.',
        });
      }
      if (nextCode !== exists.code) {
        const clash = await app.prisma.landingOffer.findFirst({
          where: { organizationId: m.organizationId, code: nextCode, NOT: { id: offerId } },
          select: { id: true },
        });
        if (clash) return reply.status(400).send({ error: 'An offer with this code already exists in your organization.' });
      }
    }

    const parseDatePatch = (v: string | null | undefined): Date | null | undefined => {
      if (v === undefined) return undefined;
      if (v === null || v === '') return null;
      const d = landingOfferDateFromBody(v);
      if (d === undefined) return undefined;
      return d;
    };

    const nextValidFrom =
      patch.data.validFrom === undefined ? undefined : parseDatePatch(patch.data.validFrom);
    const nextValidTo = patch.data.validTo === undefined ? undefined : parseDatePatch(patch.data.validTo);
    if (nextValidFrom === undefined && patch.data.validFrom !== undefined && patch.data.validFrom !== null && patch.data.validFrom !== '') {
      return reply.status(400).send({ error: 'validFrom must be YYYY-MM-DD when set.' });
    }
    if (nextValidTo === undefined && patch.data.validTo !== undefined && patch.data.validTo !== null && patch.data.validTo !== '') {
      return reply.status(400).send({ error: 'validTo must be YYYY-MM-DD when set.' });
    }

    const mergedFrom = nextValidFrom !== undefined ? nextValidFrom : exists.validFrom;
    const mergedTo = nextValidTo !== undefined ? nextValidTo : exists.validTo;
    if (mergedFrom && mergedTo && mergedFrom.getTime() > mergedTo.getTime()) {
      return reply.status(400).send({ error: 'validFrom must be on or before validTo.' });
    }

    const nextLabel = patch.data.label != null ? patch.data.label.trim() : undefined;
    const nextDetail =
      patch.data.detailMarkdown === undefined
        ? undefined
        : patch.data.detailMarkdown === null
          ? null
          : patch.data.detailMarkdown.trim() || null;

    const offer = await app.prisma.landingOffer.update({
      where: { id: offerId },
      data: {
        ...(patch.data.code != null ? { code: nextCode } : {}),
        ...(nextLabel != null ? { label: nextLabel } : {}),
        ...(nextDetail !== undefined ? { detailMarkdown: nextDetail } : {}),
        ...(nextValidFrom !== undefined ? { validFrom: nextValidFrom } : {}),
        ...(nextValidTo !== undefined ? { validTo: nextValidTo } : {}),
        ...(patch.data.showOnHomeTicker !== undefined ? { showOnHomeTicker: patch.data.showOnHomeTicker } : {}),
        ...(patch.data.sortOrder !== undefined ? { sortOrder: patch.data.sortOrder } : {}),
        ...(patch.data.published !== undefined ? { published: patch.data.published } : {}),
        ...(patch.data.rentableUnitId !== undefined ? { rentableUnitId: patch.data.rentableUnitId } : {}),
      },
    });
    return reply.send({ offer });
  });

  app.delete('/orgs/:orgSlug/cms/offers/:offerId', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const offerId = (req.params as { offerId: string }).offerId;
    const res = await app.prisma.landingOffer.deleteMany({
      where: { id: offerId, organizationId: m.organizationId },
    });
    if (res.count === 0) return reply.status(404).send({ error: 'Offer not found' });
    return reply.send({ ok: true });
  });

  const guestReviewCreate = z
    .object({
      platform: z.nativeEnum(ReviewPlatform).default(ReviewPlatform.OTHER),
      rating: z.number().int().min(1).max(5),
      ratingMax: z.number().int().min(1).max(10).default(5),
      guestDisplayName: z.string().optional(),
      title: z.string().optional(),
      body: z.string().min(10),
      reviewedAt: z.coerce.date().optional(),
      showOnLanding: z.boolean().default(true),
      pinnedOrder: z.number().int().min(0).max(100000).optional(),
      externalId: z.string().optional(),
    })
    .refine((d) => d.rating <= d.ratingMax, { message: 'rating cannot exceed ratingMax', path: ['rating'] });

  app.get('/orgs/:orgSlug/cms/reviews', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, careRoles);
    if (!m) return;
    const whereOrg = { organizationId: m.organizationId };
    const [rows, syncAgg] = await Promise.all([
      app.prisma.guestReview.findMany({
        where: whereOrg,
        orderBy: [{ pinnedOrder: 'asc' }, { reviewedAt: 'desc' }, { createdAt: 'desc' }],
        take: 200,
      }),
      app.prisma.guestReview.aggregate({
        where: { ...whereOrg, autoSynced: true },
        _max: { syncedAt: true },
      }),
    ]);
    const lastExternalReviewsSyncAt = syncAgg._max.syncedAt?.toISOString() ?? null;
    return reply.send({ reviews: rows, lastExternalReviewsSyncAt });
  });

  app.patch('/orgs/:orgSlug/cms/reviews/auto-synced-landing', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const body = z.object({ showOnLanding: z.boolean() }).safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    const res = await app.prisma.guestReview.updateMany({
      where: { organizationId: m.organizationId, autoSynced: true },
      data: { showOnLanding: body.data.showOnLanding },
    });
    return reply.send({ updated: res.count });
  });

  app.post('/orgs/:orgSlug/cms/reviews', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const body = guestReviewCreate.safeParse(req.body);
    if (!body.success) return reply.status(400).send({ error: body.error.flatten() });
    try {
      const review = await app.prisma.guestReview.create({
        data: {
          organizationId: m.organizationId,
          platform: body.data.platform,
          rating: body.data.rating,
          ratingMax: body.data.ratingMax,
          guestDisplayName: body.data.guestDisplayName ?? null,
          title: body.data.title ?? null,
          body: body.data.body,
          reviewedAt: body.data.reviewedAt ?? null,
          showOnLanding: body.data.showOnLanding,
          pinnedOrder: body.data.pinnedOrder ?? 1000,
          externalId: body.data.externalId ?? null,
          autoSynced: false,
        },
      });
      return reply.send({ review });
    } catch {
      return reply.status(500).send({ error: 'Could not create review' });
    }
  });

  app.patch('/orgs/:orgSlug/cms/reviews/:reviewId', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const reviewId = (req.params as { reviewId: string }).reviewId;
    const patch = z
      .object({
        platform: z.nativeEnum(ReviewPlatform).optional(),
        rating: z.number().int().min(1).max(5).optional(),
        ratingMax: z.number().int().min(1).max(10).optional(),
        guestDisplayName: z.string().nullable().optional(),
        title: z.string().nullable().optional(),
        body: z.string().min(10).optional(),
        reviewedAt: z.coerce.date().nullable().optional(),
        showOnLanding: z.boolean().optional(),
        pinnedOrder: z.number().int().min(0).max(100000).optional(),
        externalId: z.string().nullable().optional(),
      })
      .safeParse(req.body);
    if (!patch.success) return reply.status(400).send({ error: patch.error.flatten() });
    const exists = await app.prisma.guestReview.findFirst({
      where: { id: reviewId, organizationId: m.organizationId },
    });
    if (!exists) return reply.status(404).send({ error: 'Review not found' });
    const nextRating = patch.data.rating ?? exists.rating;
    const nextMax = patch.data.ratingMax ?? exists.ratingMax;
    if (nextRating > nextMax) {
      return reply.status(400).send({ error: 'rating cannot exceed ratingMax' });
    }
    const review = await app.prisma.guestReview.update({
      where: { id: reviewId },
      data: patch.data,
    });
    return reply.send({ review });
  });

  app.delete('/orgs/:orgSlug/cms/reviews/:reviewId', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const reviewId = (req.params as { reviewId: string }).reviewId;
    const res = await app.prisma.guestReview.deleteMany({
      where: { id: reviewId, organizationId: m.organizationId },
    });
    if (res.count === 0) return reply.status(404).send({ error: 'Review not found' });
    return reply.send({ ok: true });
  });

  app.post('/orgs/:orgSlug/cms/reviews/sync-external', async (req, reply) => {
    const m = await membershipForRoles(app, req, reply, opsRoles);
    if (!m) return;
    const orgPayload = await app.prisma.organization.findFirst({
      where: { id: m.organizationId },
      select: {
        siteSettings: {
          select: { googlePlaceId: true, airbnbReviewsListingUrl: true },
        },
        properties: {
          select: {
            googlePlaceId: true,
            units: {
              select: {
                listingProfile: {
                  select: { airbnbListingUrl: true },
                },
              },
            },
          },
        },
      },
    });
    const propertyGooglePlaceIds = (orgPayload?.properties ?? [])
      .map((p) => p.googlePlaceId)
      .filter((x): x is string => typeof x === 'string' && x.trim().length > 6)
      .map((x) => x.trim());
    const listingAirbnbUrls = pickAllPublishedAirbnbListingUrls(orgPayload);
    const gs = orgPayload?.siteSettings;
    const googleKey =
      typeof process.env.GOOGLE_PLACES_API_KEY === 'string' ? process.env.GOOGLE_PLACES_API_KEY.trim() : '';
    const altGoogleKey =
      typeof process.env.GOOGLE_MAPS_API_KEY === 'string' ? process.env.GOOGLE_MAPS_API_KEY.trim() : '';
    const outKey = typeof process.env.OUTSCRAPER_API_KEY === 'string' ? process.env.OUTSCRAPER_API_KEY.trim() : '';

    const result = await syncExternalGuestReviews(app.prisma, {
      organizationId: m.organizationId,
      propertyGooglePlaceIds,
      legacyOrgGooglePlaceId: gs?.googlePlaceId,
      listingAirbnbUrls,
      legacyAirbnbReviewsListingUrl: gs?.airbnbReviewsListingUrl,
      googleApiKey: googleKey.length > 10 ? googleKey : altGoogleKey.length > 10 ? altGoogleKey : undefined,
      outscraperApiKey: outKey.length > 10 ? outKey : undefined,
    });

    app.log.debug({ tag: 'review-sync-external', orgId: m.organizationId, ok: result.ok, createdCount: result.createdCount });
    const statusCode = result.ok ? 200 : 502;
    return reply.status(statusCode).send(result);
  });
}
