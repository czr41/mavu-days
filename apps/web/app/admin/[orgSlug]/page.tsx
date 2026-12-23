'use client';

import Link from 'next/link';
import {
  GALLERY_CATEGORY_OPTIONS,
  galleryCategoryFromPrisma,
  galleryCategoryToPrisma,
  type GalleryCategoryId,
} from '@/lib/gallery-categories';
import { MEDIA_KEY, SECTION_KEY } from '@/lib/landing-content';
import { resolveMarketingImageSrcForPreview } from '@/lib/marketing-image-url';
import { useParams, usePathname, useRouter } from 'next/navigation';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { GuestReviewPlatformBadge } from '@/components/landing/guest-review-platform-badge';
import { PLT_LABEL } from '@/lib/guest-review-platform-labels';
import { stayGallerySlotsFromUnknown, stayGalleryUrlsFromUnknown } from '@mavu/contracts';
import { formatBookingGuestDisplay } from '@/lib/booking-display';
import { mergeCompoundBlocks, type CompoundBlock } from '@/lib/compound-calendar';
import {
  SiteInsightsOverview,
  SiteVisitorsTab,
  type SiteAnalyticsSummary,
  type SiteVisitRow,
} from '@/components/admin/site-insights';

/* ─────────────────────────────── Types ─────────────────────────────── */
type ListingLink = {
  id: string;
  channel: string;
  outboundFeedSlug: string;
  inboundIcalUrl: string | null;
  externalLabel: string | null;
  airbnbHostAccount: { id: string; label: string } | null;
  /** Set after a successful calendar import fetch (manual sync or scheduled refresh). */
  lastIcalFetchedAt?: string | null;
  lastIcalFetchError?: string | null;
};
type RentableUnit = {
  id: string;
  name: string;
  slug: string;
  kind: string;
  listingLinks?: ListingLink[];
  children: RentableUnit[];
};
type Property = {
  id: string;
  name: string;
  slug: string;
  googlePlaceId?: string | null;
  units: RentableUnit[];
};

type AirbnbHostAccountRow = {
  id: string;
  label: string;
  notes: string | null;
  listingLinkCount: number;
  createdAt: string;
  updatedAt: string;
};

type Booking = {
  id: string; checkInUtc: string; checkOutUtc: string; status: string; source: string;
  guestName: string | null; guestEmail: string | null; guestPhone: string | null;
  guestCount: number | null; note: string | null;
  externalProvider?: string | null;
  externalId?: string | null;
  rentableUnit: { id: string; name: string; slug: string } | null;
  offerSelections?: { landingOffer: { id: string; label: string } }[];
};

type GuestReview = {
  id: string;
  platform: string;
  rating: number;
  ratingMax: number;
  guestDisplayName: string | null;
  title: string | null;
  body: string;
  reviewedAt: string | null;
  showOnLanding: boolean;
  pinnedOrder: number;
  externalId: string | null;
  autoSynced?: boolean;
  syncedAt?: string | null;
};

type SiteSection = { id: string; key: string; title: string; bodyMarkdown: string; sortOrder: number; published: boolean };
type LandingOfferRow = {
  id: string;
  code: string;
  label: string;
  detailMarkdown: string | null;
  validFrom: string | null;
  validTo: string | null;
  showOnHomeTicker: boolean;
  sortOrder: number;
  published: boolean;
  rentableUnitId: string | null;
};
type MediaAsset = {
  id: string;
  key: string;
  publicUrl: string;
  alt: string | null;
  galleryCategory?: string | null;
  /** Rentable units (stays) that include this asset’s URL in their public gallery after manual listing URLs. */
  linkedRentableUnitIds?: string[];
};
type ListingProfileDto = {
  id: string;
  published: boolean;
  sortOrder: number;
  matrixRole: string;
  cardTitle: string;
  cardShort: string;
  bestFor: unknown;
  descriptionMarkdown: string;
  highlights: unknown;
  amenities: unknown;
  ctaLabel: string | null;
  weekdayPriceMinor: number | null;
  fridayPriceMinor: number | null;
  saturdayPriceMinor: number | null;
  sundayPriceMinor: number | null;
  longWeekendPriceMinor: number | null;
  extraGuestPriceMinor: number | null;
  guestsHint: number | null;
  bedroomsHint: number | null;
  seoTitle: string | null;
  seoDescription: string | null;
  detailHeroUrl: string | null;
  airbnbProfileLabel: string | null;
  airbnbListingUrl: string | null;
  galleryImageUrls: unknown;
};
type UnitListingBundle = {
  propertySlug: string;
  propertyName: string;
  unit: { id: string; name: string; slug: string; kind: string; listingLinks?: ListingLink[] };
  listingProfile: ListingProfileDto | null;
};
type Alert       = { id: string; message?: string; summary?: string; severity: string };
type DashStats   = {
  upcoming: Booking[];
  alerts: Alert[];
  listingLinks: ListingLink[];
  analytics?: SiteAnalyticsSummary | null;
};

const MAX_STAY_GALLERY_URLS = 24;
type StayGalleryDraftRow = { url: string; categoryId: GalleryCategoryId | '' };

type ListingDraftState = {
  published: boolean;
  sortOrder: string;
  matrixRole: string;
  cardTitle: string;
  cardShort: string;
  bestForText: string;
  descriptionMarkdown: string;
  highlightsText: string;
  amenitiesText: string;
  ctaLabel: string;
  weekday: string;
  friday: string;
  saturday: string;
  sunday: string;
  longWeekend: string;
  extraGuest: string;
  guestsHint: string;
  bedroomsHint: string;
  seoTitle: string;
  seoDescription: string;
  detailHeroUrl: string;
  airbnbProfileLabel: string;
  airbnbListingUrl: string;
  /** Stay gallery URLs + optional homepage-category tag (`''` → infer keywords). */
  galleryRows: StayGalleryDraftRow[];
};

function jsonStringArr(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === 'string');
}

function toggleRentableUnitInList(ids: string[], unitId: string): string[] {
  return ids.includes(unitId) ? ids.filter((id) => id !== unitId) : [...ids, unitId];
}

function listingDraftFromRow(row: UnitListingBundle): ListingDraftState {
  const lp = row.listingProfile;
  return {
    published: lp?.published ?? false,
    sortOrder: String(lp?.sortOrder ?? 0),
    matrixRole: lp?.matrixRole ?? 'NONE',
    cardTitle: lp?.cardTitle ?? row.unit.name,
    cardShort: lp?.cardShort ?? '',
    bestForText: jsonStringArr(lp?.bestFor).join('\n'),
    descriptionMarkdown: lp?.descriptionMarkdown ?? '',
    highlightsText: jsonStringArr(lp?.highlights).join('\n'),
    amenitiesText: jsonStringArr(lp?.amenities).join('\n'),
    ctaLabel: lp?.ctaLabel ?? '',
    weekday: lp?.weekdayPriceMinor != null ? String(lp.weekdayPriceMinor) : '',
    friday: lp?.fridayPriceMinor != null ? String(lp.fridayPriceMinor) : '',
    saturday: lp?.saturdayPriceMinor != null ? String(lp.saturdayPriceMinor) : '',
    sunday: lp?.sundayPriceMinor != null ? String(lp.sundayPriceMinor) : '',
    longWeekend: lp?.longWeekendPriceMinor != null ? String(lp.longWeekendPriceMinor) : '',
    extraGuest: lp?.extraGuestPriceMinor != null ? String(lp.extraGuestPriceMinor) : '',
    guestsHint: lp?.guestsHint != null ? String(lp.guestsHint) : '',
    bedroomsHint: lp?.bedroomsHint != null ? String(lp.bedroomsHint) : '',
    seoTitle: lp?.seoTitle ?? '',
    seoDescription: lp?.seoDescription ?? '',
    detailHeroUrl: lp?.detailHeroUrl ?? '',
    airbnbProfileLabel: lp?.airbnbProfileLabel ?? '',
    airbnbListingUrl: lp?.airbnbListingUrl ?? '',
    galleryRows: stayGallerySlotsFromUnknown(lp?.galleryImageUrls ?? []).map((s) => ({
      url: s.url,
      categoryId:
        ((s.category ? galleryCategoryFromPrisma(s.category) : undefined) ?? '') as GalleryCategoryId | '',
    })),
  };
}

function ListingGalleryThumb({ url }: { url: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) {
    return (
      <div className="adm-listing-gallery-thumb-fallback">
        <span className="adm-listing-gallery-thumb-fallback-msg">Couldn&apos;t load preview</span>
        <span className="adm-listing-gallery-thumb-fallback-url" title={url}>
          {url.length > 96 ? `${url.slice(0, 96)}…` : url}
        </span>
      </div>
    );
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={resolveMarketingImageSrcForPreview(url)}
      alt=""
      className="adm-listing-gallery-thumb-img"
      loading="lazy"
      onError={() => setBroken(true)}
    />
  );
}

function ListingGalleryThumbMini({ url }: { url: string }) {
  const [broken, setBroken] = useState(false);
  if (broken) {
    return <div className="adm-listing-gallery-trigger-thumb adm-listing-gallery-trigger-thumb-broken" aria-hidden />;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={resolveMarketingImageSrcForPreview(url)}
      alt=""
      className="adm-listing-gallery-trigger-thumb-img"
      loading="lazy"
      onError={() => setBroken(true)}
    />
  );
}

function StayGalleryEditorPanel({
  rows,
  onRowsChange,
  addUrlInputId,
}: {
  rows: StayGalleryDraftRow[];
  onRowsChange: (next: StayGalleryDraftRow[]) => void;
  addUrlInputId: string;
}) {
  const [addUrl, setAddUrl] = useState('');

  const commit = (next: StayGalleryDraftRow[]) => {
    onRowsChange(next.slice(0, MAX_STAY_GALLERY_URLS));
  };

  const move = (i: number, delta: number) => {
    const j = i + delta;
    if (j < 0 || j >= rows.length) return;
    const cp = [...rows];
    [cp[i], cp[j]] = [cp[j], cp[i]];
    commit(cp);
  };

  const removeAt = (i: number) => {
    commit(rows.filter((_, idx) => idx !== i));
  };

  const setCategory = (index: number, categoryId: GalleryCategoryId | '') => {
    const cp = [...rows];
    cp[index] = { ...cp[index], categoryId };
    commit(cp);
  };

  const handleAdd = () => {
    const u = addUrl.trim();
    if (!u || rows.length >= MAX_STAY_GALLERY_URLS) return;
    if (rows.some((r) => r.url.trim() === u)) {
      setAddUrl('');
      return;
    }
    commit([...rows, { url: u, categoryId: '' }]);
    setAddUrl('');
  };

  const textareaValue = rows.map((r) => r.url).join('\n');

  return (
    <div className="adm-listing-gallery-field adm-listing-gallery-panel">
      <div className="adm-listing-gallery-head">
        <label className="adm-label" htmlFor={addUrlInputId} style={{ marginBottom: 0 }}>
          Stay gallery{' '}
          <span className="adm-listing-gallery-count">
            ({rows.length}/{MAX_STAY_GALLERY_URLS})
          </span>
        </label>
        <p className="adm-listing-gallery-lead">
          Photos show on the public stay page in this order. Pick a <strong>homepage category</strong> so the right shots group together on the home page, or leave Auto.
          You can also pull photos under <strong>Host &amp; Airbnb → Pull photos</strong>, then arrange them here.
        </p>
      </div>

      {rows.length === 0 ? (
        <div className="adm-listing-gallery-empty">No photos yet — add an image URL below or pull from Airbnb.</div>
      ) : (
        <ul className="adm-listing-gallery-grid">
          {rows.map((row, i) => (
            <li key={`${row.url}:${i}:${row.categoryId}`} className="adm-listing-gallery-card">
              <div className="adm-listing-gallery-thumb-wrap">
                <ListingGalleryThumb url={row.url} />
              </div>
              <div className="adm-listing-gallery-card-footer">
                <span className="adm-listing-gallery-card-pos">{i + 1}</span>
                <span className="adm-listing-gallery-card-url" title={row.url}>
                  {row.url.length > 52 ? `${row.url.slice(0, 52)}…` : row.url}
                </span>
                <div className="adm-listing-gallery-card-cat-row">
                  <label className="adm-listing-gallery-cat-label" htmlFor={`stay-gal-cat-${addUrlInputId}-${i}`}>
                    Homepage category
                  </label>
                  <select
                    id={`stay-gal-cat-${addUrlInputId}-${i}`}
                    className="adm-select adm-select-sm adm-listing-gallery-cat-select"
                    value={row.categoryId}
                    onChange={(e) => setCategory(i, e.target.value as GalleryCategoryId | '')}
                  >
                    <option value="">Auto (infer)</option>
                    {GALLERY_CATEGORY_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="adm-listing-gallery-card-actions">
                  <button
                    type="button"
                    className="adm-btn adm-btn-ghost adm-btn-sm"
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                    aria-label="Move earlier in gallery"
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="adm-btn adm-btn-ghost adm-btn-sm"
                    disabled={i >= rows.length - 1}
                    onClick={() => move(i, 1)}
                    aria-label="Move later in gallery"
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="adm-btn adm-btn-ghost adm-btn-sm"
                    style={{ color: '#B91C1C' }}
                    onClick={() => removeAt(i)}
                    aria-label="Remove from gallery"
                  >
                    Remove
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      <div className="adm-listing-gallery-add-row">
        <input
          id={addUrlInputId}
          type="text"
          className="adm-input"
          placeholder="https://… or /photos/your-image.jpg"
          value={addUrl}
          onChange={(e) => setAddUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleAdd();
            }
          }}
        />
        <button
          type="button"
          className="adm-btn adm-btn-primary adm-btn-sm"
          disabled={rows.length >= MAX_STAY_GALLERY_URLS || !addUrl.trim()}
          onClick={handleAdd}
        >
          Add to gallery
        </button>
      </div>

      <details className="adm-listing-gallery-raw">
        <summary>Paste or edit as plain text (one URL per line)</summary>
        <textarea
          className="adm-textarea"
          rows={5}
          value={textareaValue}
          onChange={(e) => {
            const lines = e.target.value
              .split('\n')
              .map((l) => l.trim())
              .filter(Boolean)
              .slice(0, MAX_STAY_GALLERY_URLS);
            const next = lines.map((url, idx) => ({
              url,
              categoryId: (rows[idx]?.categoryId ?? '') as GalleryCategoryId | '',
            }));
            commit(next);
          }}
          placeholder={'https://example.com/photo-1.jpg\nhttps://example.com/photo-2.jpg'}
          spellCheck={false}
        />
        <p className="adm-listing-gallery-bulk-note">
          Bulk edits preserve category tags on indexes that still line up — after big pastes you may want to revisit
          the dropdown tags.
        </p>
      </details>
    </div>
  );
}

function StayGalleryCollapsible({
  rows,
  onRowsChange,
}: {
  rows: StayGalleryDraftRow[];
  onRowsChange: (next: StayGalleryDraftRow[]) => void;
}) {
  const urls = rows.map((r) => r.url.trim()).filter(Boolean);
  const [open, setOpen] = useState(false);
  const addUrlInputId = useId();

  return (
    <div className="adm-field adm-field-full adm-listing-gallery-collapsible">
      <label className="adm-label">Stay gallery</label>
      <div className="adm-listing-gallery-trigger-card">
        <div className="adm-listing-gallery-trigger-main">
          {urls.length === 0 ? (
            <p className="adm-listing-gallery-trigger-copy">No photos on the stay detail page yet.</p>
          ) : (
            <ul className="adm-listing-gallery-trigger-strip" aria-hidden>
              {urls.slice(0, 6).map((url, i) => (
                <li key={`strip-${url}-${i}`}>
                  <ListingGalleryThumbMini url={url} />
                </li>
              ))}
              {urls.length > 6 ? (
                <li className="adm-listing-gallery-trigger-more-pill" aria-hidden>
                  +{urls.length - 6}
                </li>
              ) : null}
            </ul>
          )}
          <p className="adm-listing-gallery-trigger-meta">
            {urls.length === 0
              ? `0 of ${MAX_STAY_GALLERY_URLS} slots used`
              : `${urls.length} image${urls.length === 1 ? '' : 's'} · max ${MAX_STAY_GALLERY_URLS}`}
          </p>
        </div>
        <button
          type="button"
          className={`adm-btn adm-btn-sm ${open ? 'adm-btn-ghost' : 'adm-btn-primary'}`}
          onClick={() => setOpen((v) => !v)}
          aria-expanded={open}
        >
          {open ? 'Hide gallery' : 'Manage gallery'}
        </button>
      </div>
      {open ? <StayGalleryEditorPanel rows={rows} onRowsChange={onRowsChange} addUrlInputId={addUrlInputId} /> : null}
    </div>
  );
}

const MATRIX_ROLE_OPTS = ['NONE', 'FULL_FARM', 'VILLA_1BHK', 'VILLA_2BHK'] as const;
const EMPTY_UNIT_FORM = { name: '', slug: '', kind: 'WHOLE_HOME', airbnbListingUrl: '', inboundIcalUrl: '' };

type HostDraftRow = {
  listingUrl: string;
  inboundIcal: string;
  profileLabel: string;
  tagAccountId: string;
};
const PLATFORMS  = ['AIRBNB', 'GOOGLE', 'BOOKING_COM', 'DIRECT', 'OTHER'] as const;
const NAV = [
  { key: 'overview',    label: 'Overview',       icon: GridI },
  { key: 'visitors',    label: 'Visitors',       icon: ChartI },
  { key: 'properties',  label: 'Properties',     icon: HomeI },
  { key: 'bookings',    label: 'Bookings',        icon: CalI },
  { key: 'reviews',     label: 'Guest Reviews',  icon: StarI },
  { key: 'cms',         label: 'Site content',  icon: EditI },
  { key: 'host',        label: 'Host & Airbnb',  icon: LinkI },
  { key: 'team',        label: 'Team',            icon: UsersI },
];

function formatZodLikeError(o: unknown): string {
  if (!o || typeof o !== 'object') return typeof o === 'string' ? o : 'Validation failed';
  const x = o as Record<string, unknown>;
  const lines: string[] = [];
  if (Array.isArray(x.formErrors)) {
    for (const e of x.formErrors) {
      if (typeof e === 'string') lines.push(e);
      else lines.push(formatZodLikeError(e));
    }
  }
  const fld = x.fieldErrors;
  if (fld && typeof fld === 'object' && !Array.isArray(fld)) {
    for (const [k, v] of Object.entries(fld as Record<string, unknown>)) {
      if (v == null) continue;
      if (Array.isArray(v)) {
        const msgs = v.map((item) => (typeof item === 'string' ? item : formatZodLikeError(item)));
        if (msgs.length) lines.push(`${k}: ${msgs.join(', ')}`);
      } else if (typeof v === 'object' && v !== null && ('formErrors' in v || 'fieldErrors' in v)) {
        lines.push(`${k}: ${formatZodLikeError(v)}`);
      } else {
        lines.push(`${k}: ${String(v)}`);
      }
    }
  }
  return lines.filter(Boolean).join('; ') || 'Validation failed';
}

function toToastMessage(input: unknown): string {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object' && ('formErrors' in input || 'fieldErrors' in input)) {
    return formatZodLikeError(input);
  }
  if (input && typeof input === 'object') {
    try {
      return JSON.stringify(input);
    } catch {
      return 'Something went wrong';
    }
  }
  return input == null ? 'Something went wrong' : String(input);
}

/** `useParams()['orgSlug']` can be string or string[] depending on routing. */
function segmentFromParams(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0];
  return '';
}

const ICAL_INGEST_PROVIDER = 'ical-ingest';

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

function localDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isoToLocalDateKey(iso: string): string {
  return localDateKey(new Date(iso));
}

/** Night is occupied when check-in <= night < check-out (checkout morning is free). */
function bookingOccupiesNight(b: Booking, day: Date): boolean {
  if (b.status === 'CANCELLED') return false;
  const night = localDateKey(day);
  const checkIn = isoToLocalDateKey(b.checkInUtc);
  const checkOut = isoToLocalDateKey(b.checkOutUtc);
  return night >= checkIn && night < checkOut;
}

/** First colon-delimited segment of `externalId`: `CHANNEL:linkId:eventUid`. */
function icalChannelPrefix(b: Pick<Booking, 'externalId'>): string | null {
  const id = b.externalId?.trim();
  if (!id?.includes(':')) return null;
  const head = id.split(':')[0]?.trim().toUpperCase();
  return head?.length ? head : null;
}

type BookingCalendarSourceMark =
  | 'airbnb'
  | 'booking'
  | 'vrbo'
  | 'ical'
  | 'website'
  | 'manual'
  | 'platform';

function bookingCalendarSourceMark(b: Booking): BookingCalendarSourceMark {
  if (b.externalProvider === ICAL_INGEST_PROVIDER) {
    const ch = icalChannelPrefix(b);
    if (ch === 'AIRBNB') return 'airbnb';
    if (ch === 'BOOKING_COM') return 'booking';
    if (ch === 'VRBO') return 'vrbo';
    return 'ical';
  }
  if (b.source === 'DIRECT_WEB') return 'website';
  if (b.source === 'MANUAL') return 'manual';
  return 'platform';
}

function prettifyListingChannel(seg: string): string {
  if (seg === 'BOOKING_COM') return 'Booking.com';
  if (seg === 'AIRBNB') return 'Airbnb';
  if (seg === 'VRBO') return 'Vrbo';
  if (seg === 'DIRECT') return 'Direct';
  return seg.replace(/_/g, ' ').replace(/\b\w/g, (x) => x.toUpperCase());
}

function bookingChannelLabel(b: Booking): string {
  const mark = bookingCalendarSourceMark(b);
  switch (mark) {
    case 'airbnb':
      return 'Airbnb (calendar import)';
    case 'booking':
      return 'Booking.com (calendar import)';
    case 'vrbo':
      return 'Vrbo (calendar import)';
    case 'ical': {
      const head = icalChannelPrefix(b);
      if (!head || head === 'OTHER') return 'Calendar import';
      return `${prettifyListingChannel(head)} (calendar import)`;
    }
    case 'website':
      return 'Mavu Days website';
    case 'manual':
      return 'Manual';
    default:
      return 'Platform';
  }
}

function bookingCalendarSourceAriaLabel(b: Booking): string {
  const mark = bookingCalendarSourceMark(b);
  switch (mark) {
    case 'airbnb':
      return 'Booking source: Airbnb';
    case 'booking':
      return 'Booking source: Booking.com';
    case 'vrbo':
      return 'Booking source: Vrbo';
    case 'ical': {
      const head = icalChannelPrefix(b);
      return head && head !== 'OTHER'
        ? `Booking source: ${prettifyListingChannel(head)} calendar`
        : 'Booking source: Calendar import';
    }
    case 'website':
      return 'Booking source: Mavu Days website';
    case 'manual':
      return 'Booking source: Manual';
    default:
      return 'Booking source: Platform';
  }
}

function BookingSourceGlyph({ b, size = 18 }: { b: Booking; size?: number }) {
  const mark = bookingCalendarSourceMark(b);
  const aria = bookingCalendarSourceAriaLabel(b);
  const wrap = (inner: ReactNode, extraClass?: string): ReactElement => (
    <span
      className={`adm-cal-src-svg${extraClass ? ` ${extraClass}` : ''}`}
      style={{ width: size, height: size }}
      role="img"
      aria-label={aria}
      title={aria.replace(/^Booking source:\s*/, '')}
    >
      {inner}
    </span>
  );

  if (mark === 'airbnb') {
    return wrap(
      <svg viewBox="0 0 24 24" role="presentation" xmlns="http://www.w3.org/2000/svg">
        <path
          fill="#FF385C"
          d="M12.001 18.275c-1.353-1.697-2.148-3.184-2.413-4.457-.263-1.027-.16-1.848.291-2.465.477-.71 1.188-1.056 2.121-1.056s1.643.345 2.12 1.063c.446.61.558 1.432.286 2.465-.291 1.298-1.085 2.785-2.412 4.458zm9.601 1.14c-.185 1.246-1.034 2.28-2.2 2.783-2.253.98-4.483-.583-6.392-2.704 3.157-3.951 3.74-7.028 2.385-9.018-.795-1.14-1.933-1.695-3.394-1.695-2.944 0-4.563 2.49-3.927 5.382.37 1.565 1.352 3.343 2.917 5.332-.98 1.085-1.91 1.856-2.732 2.333-.636.344-1.245.558-1.828.609-2.679.399-4.778-2.2-3.825-4.88.132-.345.395-.98.845-1.961l.025-.053c1.464-3.178 3.242-6.79 5.285-10.795l.053-.132.58-1.116c.45-.822.635-1.19 1.351-1.643.346-.21.77-.315 1.246-.315.954 0 1.698.558 2.016 1.007.158.239.345.557.582.953l.558 1.089.08.159c2.041 4.004 3.821 7.608 5.279 10.794l.026.025.533 1.22.318.764c.243.613.294 1.222.213 1.858zm1.22-2.39c-.186-.583-.505-1.271-.9-2.094v-.03c-1.889-4.006-3.642-7.608-5.307-10.844l-.111-.163C15.317 1.461 14.468 0 12.001 0c-2.44 0-3.476 1.695-4.535 3.898l-.081.16c-1.669 3.236-3.421 6.843-5.303 10.847v.053l-.559 1.22c-.21.504-.317.768-.345.847C-.172 20.74 2.611 24 5.98 24c.027 0 .132 0 .265-.027h.372c1.75-.213 3.554-1.325 5.384-3.317 1.829 1.989 3.635 3.104 5.382 3.317h.372c.133.027.239.027.265.027 3.37.003 6.152-3.261 4.802-6.975z"
        />
      </svg>,
    );
  }

  if (mark === 'booking') {
    /* Booking-inspired palette / block layout — not Booking.com® artwork. */
    return wrap(
      <svg viewBox="0 0 24 24" role="presentation" xmlns="http://www.w3.org/2000/svg">
        <rect width="24" height="24" rx="4.5" fill="#009fe3" />
        <rect x="3.5" y="3.5" width="13" height="17" rx="3" fill="#003580" />
      </svg>,
    );
  }

  if (mark === 'vrbo') {
    return wrap(
      <svg viewBox="0 0 24 24" role="presentation" xmlns="http://www.w3.org/2000/svg">
        <rect width="24" height="24" rx="4" fill="#642F6C" />
        <path fill="#fff" d="m12 5.5 8.75 13.5h-17.5L12 5.5z" />
      </svg>,
    );
  }

  if (mark === 'ical') {
    return wrap(
      <svg viewBox="0 0 24 24" role="presentation" xmlns="http://www.w3.org/2000/svg" fill="none">
        <path
          stroke="#4b5563"
          strokeWidth="1.5"
          d="M4.75 10.75h14.5M8 7.75V5.5m8 2.25V5.5M6.25 18.75h11.5a1.5 1.5 0 001.5-1.5v-9a1.5 1.5 0 00-1.5-1.5h-11.5a1.5 1.5 0 00-1.5 1.5v9a1.5 1.5 0 001.5 1.5z"
        />
        <circle cx="8.75" cy="14.75" r="1" fill="#6b7280" />
      </svg>,
    );
  }

  if (mark === 'website') {
    return wrap(
      /* eslint-disable-next-line @next/next/no-img-element */
      <img src="/logo.svg" alt="" width={size} height={size} className="adm-cal-src-img" />,
      'adm-cal-src-svg--img',
    );
  }

  if (mark === 'manual') {
    return wrap(
      <svg viewBox="0 0 24 24" role="presentation" xmlns="http://www.w3.org/2000/svg" fill="none">
        <path
          stroke="#4b5563"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M8.75 17.75h-.5a3 3 0 01-3-3v-8.5l5-4 10 10v8.5a3 3 0 01-3 3h-.5"
        />
        <path stroke="#4b5563" strokeWidth="1.5" strokeLinecap="round" d="M8.75 17.75v2.75M15.25 17.75v2.75" />
      </svg>,
    );
  }

  return wrap(
    <svg viewBox="0 0 24 24" role="presentation" xmlns="http://www.w3.org/2000/svg" fill="none">
      <circle cx="12" cy="12" r="8.75" stroke="#6b7280" strokeWidth="1.35" />
      <path stroke="#6b7280" strokeWidth="1.25" d="M2.85 11.95h18.35M11.93 20.72a10.82 10.82 0 006.92-17.94M12.06 20.72a10.82 10.82 0 00-6.92-17.94" />
    </svg>,
  );
}

type CalDayEntry =
  | { kind: 'booking'; key: string; booking: Booking }
  | { kind: 'compound'; key: string; block: CompoundBlock<Booking> };

/** Night is occupied when block start <= night < block end (checkout morning free). */
function compoundBlockOccupiesNight(block: CompoundBlock<Booking>, day: Date): boolean {
  return bookingOccupiesNight(block.booking, day);
}

function CompoundBlockGlyph({ size = 14 }: { size?: number }) {
  return (
    <span
      className="adm-cal-compound-lock"
      style={{ width: size, height: size }}
      role="img"
      aria-label="Blocked by compound listing rule"
      title="Blocked (another unit booked)"
    >
      🔒
    </span>
  );
}

type OverviewCalendarProps = {
  units: { id: string; name: string; slug: string; propertyName: string; matrixRole?: string }[];
  bookings: Booking[];
  compoundBlocks: CompoundBlock<Booking>[];
  selectedUnitIds: string[];
  onSelectedUnitIds: (ids: string[]) => void;
  viewMonth: Date;
  onViewMonth: (d: Date) => void;
  onPickBooking: (b: Booking) => void;
};

function OverviewBookingCalendar({
  units,
  bookings,
  compoundBlocks: apiCompoundBlocks,
  selectedUnitIds,
  onSelectedUnitIds,
  viewMonth,
  onViewMonth,
  onPickBooking,
}: OverviewCalendarProps) {
  const fmtDay = (iso: string) =>
    new Date(iso).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });

  const [pinnedDayKey, setPinnedDayKey] = useState<string | null>(null);

  useEffect(() => {
    setPinnedDayKey(null);
  }, [viewMonth]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPinnedDayKey(null);
    };
    globalThis.document?.addEventListener('keydown', onKey);
    return () => globalThis.document?.removeEventListener('keydown', onKey);
  }, []);

  useEffect(() => {
    if (!pinnedDayKey) return;
    const close = (e: MouseEvent) => {
      const t = e.target;
      if (!(t instanceof Node)) return;
      const anchor = globalThis.document?.querySelector(`[data-cal-day-anchor="${pinnedDayKey}"]`);
      if (anchor && !anchor.contains(t)) setPinnedDayKey(null);
    };
    globalThis.document?.addEventListener('mousedown', close);
    return () => globalThis.document?.removeEventListener('mousedown', close);
  }, [pinnedDayKey]);

  const selectedSet = new Set(selectedUnitIds);
  const showMultipleUnits = selectedUnitIds.length > 1;
  const compoundBlocks = useMemo(
    () => mergeCompoundBlocks(apiCompoundBlocks, bookings, units),
    [apiCompoundBlocks, bookings, units],
  );
  const unitBookings = bookings.filter(
    (b) => b.rentableUnit?.id && selectedSet.has(b.rentableUnit.id) && b.status !== 'CANCELLED',
  );
  const unitCompoundBlocks = compoundBlocks.filter(
    (cb) => cb.rentableUnit?.id && selectedSet.has(cb.rentableUnit.id),
  );

  const entriesForDay = (dayNum: number): CalDayEntry[] => {
    const day = new Date(year, month, dayNum);
    const bookingEntries: CalDayEntry[] = unitBookings
      .filter((b) => bookingOccupiesNight(b, day))
      .map((b) => ({ kind: 'booking' as const, key: `b-${b.id}`, booking: b }));
    const compoundEntries: CalDayEntry[] = unitCompoundBlocks
      .filter((cb) => {
        if (!compoundBlockOccupiesNight(cb, day)) return false;
        /** Skip only when this mirror unit already has the same booking row (not sibling units). */
        return !bookingEntries.some(
          (e) =>
            e.kind === 'booking' &&
            e.booking.id === cb.booking.id &&
            e.booking.rentableUnit?.id === cb.rentableUnit.id,
        );
      })
      .map((cb) => ({ kind: 'compound' as const, key: `c-${cb.id}`, block: cb }));
    const merged = [...bookingEntries, ...compoundEntries];
    if (!showMultipleUnits || merged.length < 2) return merged;
    return [...merged].sort((a, b) => {
      const unitA =
        a.kind === 'booking' ? a.booking.rentableUnit?.name ?? '' : a.block.rentableUnit?.name ?? '';
      const unitB =
        b.kind === 'booking' ? b.booking.rentableUnit?.name ?? '' : b.block.rentableUnit?.name ?? '';
      return unitA.localeCompare(unitB);
    });
  };

  const pickEntry = (entry: CalDayEntry) => {
    onPickBooking(entry.kind === 'booking' ? entry.booking : entry.block.booking);
  };

  const entryLabel = (entry: CalDayEntry): string => {
    if (entry.kind === 'booking') return formatBookingGuestDisplay(entry.booking);
    const src = entry.block.booking.rentableUnit?.name ?? 'another unit';
    return `Blocked — ${src} booked`;
  };

  const toggleUnit = (id: string, checked: boolean) => {
    if (checked) {
      if (selectedUnitIds.includes(id)) return;
      onSelectedUnitIds([...selectedUnitIds, id]);
      return;
    }
    onSelectedUnitIds(selectedUnitIds.filter((x) => x !== id));
  };

  const year = viewMonth.getFullYear();
  const month = viewMonth.getMonth();
  const firstDow = new Date(year, month, 1).getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const cells: { dayNum: number | null }[] = [];
  for (let i = 0; i < firstDow; i++) cells.push({ dayNum: null });
  for (let d = 1; d <= daysInMonth; d++) cells.push({ dayNum: d });

  const dowLabels = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

  const bookingsForDay = (dayNum: number) => entriesForDay(dayNum);

  const monthTitle = viewMonth.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });

  return (
    <div className="adm-card adm-cal-card">
      <div className="adm-card-header adm-cal-card-header">
        <div>
          <h2 className="adm-card-title">Units calendar</h2>
          <p className="adm-cal-sub">
            Compact source icons per day — hover for a booking list; click a row for full details.{' '}
            <span className="adm-cal-compound-hint">🔒</span> = blocked because another compound unit is booked (Full Farm ↔ villa).
          </p>
        </div>
      </div>
      <div className="adm-card-body">
        <div className="adm-cal-toolbar">
          <div className="adm-cal-unit-picker">
            <div className="adm-cal-unit-picker-head">
              <span id="adm-cal-units-label" className="adm-label" style={{ marginBottom: 0 }}>
                Stays / units ({selectedUnitIds.length}/{units.length})
              </span>
              <div className="adm-cal-unit-picker-actions">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost adm-btn-sm"
                  disabled={units.length === 0}
                  onClick={() => onSelectedUnitIds(units.map((u) => u.id))}
                >
                  All
                </button>
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost adm-btn-sm"
                  disabled={units.length === 0}
                  onClick={() => onSelectedUnitIds([])}
                >
                  None
                </button>
              </div>
            </div>
            <div
              className="adm-cal-unit-checkboxes"
              role="group"
              aria-labelledby="adm-cal-units-label"
            >
              {units.length === 0 ? (
                <p style={{ margin: 0, fontSize: '0.82rem', color: '#9CA3AF' }}>No units yet.</p>
              ) : (
                units.map((u) => (
                  <label key={u.id} className="adm-cal-unit-row">
                    <input
                      type="checkbox"
                      checked={selectedSet.has(u.id)}
                      onChange={(e) => toggleUnit(u.id, e.target.checked)}
                    />
                    <span className="adm-cal-unit-row-text">
                      <span className="adm-cal-unit-name">{u.name}</span>
                      <span className="adm-cal-unit-meta">
                        {u.propertyName} · {u.slug}
                      </span>
                    </span>
                  </label>
                ))
              )}
            </div>
          </div>
          <div className="adm-cal-nav">
            <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" onClick={() => onViewMonth(new Date(year, month - 1, 1))}>
              ← Prev
            </button>
            <span className="adm-cal-month-label">{monthTitle}</span>
            <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" onClick={() => onViewMonth(new Date(year, month + 1, 1))}>
              Next →
            </button>
          </div>
        </div>

        {units.length === 0 ? (
          <div className="adm-empty" style={{ padding: '1.5rem' }}>
            Add properties and units first.
          </div>
        ) : selectedUnitIds.length === 0 ? (
          <div className="adm-empty" style={{ padding: '1.5rem' }}>
            Select one or more units above to show bookings on the calendar.
          </div>
        ) : (
          <div className="adm-cal-grid-wrap">
            <div className="adm-cal-dow">
              {dowLabels.map((l) => (
                <div key={l} className="adm-cal-dow-cell">
                  {l}
                </div>
              ))}
            </div>
            <div className="adm-cal-grid">
              {cells.map((c, idx) =>
                c.dayNum == null ? (
                  <div key={`pad-${idx}`} className="adm-cal-cell adm-cal-cell-empty" />
                ) : (
                  <div
                    key={c.dayNum}
                    className={`adm-cal-cell ${pinnedDayKey === `${year}-${month}-${c.dayNum}` ? 'adm-cal-cell--panel-open' : ''}`}
                    data-cal-day-anchor={`${year}-${month}-${c.dayNum}`}
                  >
                    <span className="adm-cal-day-num">{c.dayNum}</span>
                    <div className="adm-cal-day-slot">
                      {(() => {
                        const list = bookingsForDay(c.dayNum);
                        const dk = `${year}-${month}-${c.dayNum}`;
                        const pinned = pinnedDayKey === dk;
                        const ariaDay = `${monthTitle} ${c.dayNum}`;
                        return (
                          <>
                            <button
                              type="button"
                              className={`adm-cal-day-trigger${list.length === 0 ? ' adm-cal-day-trigger--empty' : list.every((e) => e.kind === 'compound') ? ' adm-cal-day-trigger--compound' : ''}`}
                              disabled={list.length === 0}
                              aria-haspopup={list.length > 1 ? 'menu' : undefined}
                              aria-expanded={list.length > 1 ? pinned : undefined}
                              aria-controls={list.length > 0 ? `adm-cal-panel-${dk}` : undefined}
                              aria-label={
                                list.length === 0
                                  ? `${ariaDay}: no bookings`
                                  : list.length === 1
                                    ? `${ariaDay}: ${entryLabel(list[0])}, open details`
                                    : `${ariaDay}: ${list.length} items — hover or tap for list; tap again to close`
                              }
                              onClick={(e) => {
                                e.stopPropagation();
                                if (list.length === 0) return;
                                if (list.length === 1) {
                                  pickEntry(list[0]);
                                  setPinnedDayKey(null);
                                  return;
                                }
                                setPinnedDayKey((k) => (k === dk ? null : dk));
                              }}
                            >
                              {list.length === 0 ? (
                                <span className="adm-cal-day-trigger-placeholder" aria-hidden>
                                  —
                                </span>
                              ) : (
                                <>
                                  <span className="adm-cal-day-trigger-icons" aria-hidden>
                                    {list.slice(0, 3).map((entry, i) => (
                                      <span key={entry.key} className="adm-cal-day-trigger-icon" style={{ zIndex: 3 - i }}>
                                        {entry.kind === 'booking' ? (
                                          <BookingSourceGlyph b={entry.booking} size={14} />
                                        ) : (
                                          <CompoundBlockGlyph size={14} />
                                        )}
                                      </span>
                                    ))}
                                  </span>
                                  {list.length > 3 ? (
                                    <span className="adm-cal-day-trigger-more">+{list.length - 3}</span>
                                  ) : null}
                                </>
                              )}
                            </button>
                            {list.length > 0 ? (
                              <div
                                className={`adm-cal-day-panel ${pinned ? 'adm-cal-day-panel--pinned' : ''}`}
                                id={`adm-cal-panel-${dk}`}
                                role={list.length > 1 ? 'menu' : undefined}
                              >
                                <div className="adm-cal-day-panel-head">
                                  {viewMonth.toLocaleDateString('en-IN', { month: 'short' })} {c.dayNum}
                                </div>
                                {list.map((entry) => {
                                  if (entry.kind === 'booking') {
                                    const b = entry.booking;
                                    const unitLabel = b.rentableUnit?.name ?? '';
                                    return (
                                      <button
                                        key={entry.key}
                                        type="button"
                                        role={list.length > 1 ? 'menuitem' : undefined}
                                        className="adm-cal-day-panel-row"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          pickEntry(entry);
                                          setPinnedDayKey(null);
                                        }}
                                      >
                                        <span className="adm-cal-day-panel-row-icon">
                                          <BookingSourceGlyph b={b} size={16} />
                                        </span>
                                        <span className="adm-cal-day-panel-row-text">
                                          <span className="adm-cal-day-panel-guest">{formatBookingGuestDisplay(b)}</span>
                                          {showMultipleUnits && unitLabel ? (
                                            <span className="adm-cal-day-panel-unit">{unitLabel}</span>
                                          ) : null}
                                          <span className="adm-cal-day-panel-dates">
                                            {fmtDay(b.checkInUtc)} → {fmtDay(b.checkOutUtc)}
                                          </span>
                                        </span>
                                        {b.status === 'PENDING' ? (
                                          <span className="adm-cal-day-panel-pending">Pending</span>
                                        ) : null}
                                      </button>
                                    );
                                  }
                                  const cb = entry.block;
                                  const srcUnit = cb.booking.rentableUnit?.name ?? 'Another unit';
                                  const unitLabel = cb.rentableUnit?.name ?? '';
                                  return (
                                    <button
                                      key={entry.key}
                                      type="button"
                                      role={list.length > 1 ? 'menuitem' : undefined}
                                      className="adm-cal-day-panel-row adm-cal-day-panel-row--compound"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        pickEntry(entry);
                                        setPinnedDayKey(null);
                                      }}
                                    >
                                      <span className="adm-cal-day-panel-row-icon">
                                        <CompoundBlockGlyph size={16} />
                                      </span>
                                      <span className="adm-cal-day-panel-row-text">
                                        <span className="adm-cal-day-panel-guest adm-cal-day-panel-compound-label">
                                          Blocked — {srcUnit} booked
                                        </span>
                                        {showMultipleUnits && unitLabel ? (
                                          <span className="adm-cal-day-panel-unit">{unitLabel}</span>
                                        ) : null}
                                        <span className="adm-cal-day-panel-dates">
                                          {formatBookingGuestDisplay(cb.booking)} · {fmtDay(cb.startsAtUtc)} → {fmtDay(cb.endsAtUtc)}
                                        </span>
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            ) : null}
                          </>
                        );
                      })()}
                    </div>
                  </div>
                ),
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function alertDisplayText(a: Alert): string {
  const t = (a.message ?? a.summary ?? '').trim();
  if (t.length > 0) {
    return `${t} — Usually from an old calendar import overlapping another unit (Full Farm ↔ villa). Safe to dismiss if your bookings look correct.`;
  }
  return 'Calendar or booking conflict — review Bookings and Host & Airbnb.';
}

function fmtDate(d: string) {
  return new Date(d).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
}

function fmtReviewSyncAt(iso: string | null | undefined): string {
  if (!iso) return 'Never';
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  } catch {
    return '—';
  }
}

/** When `useParams()` is briefly empty on the client, the path still yields `/admin/<slug>`. */
function orgSlugFromPathname(pathname: string | null): string {
  if (!pathname?.startsWith('/admin/')) return '';
  const rest = pathname.slice('/admin/'.length);
  const raw = rest.split('/').find((s) => s.length > 0) ?? '';
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw.trim();
  }
}

/* ─────────────────────────────── Page ─────────────────────────────── */
export default function OrgAdminPage() {
  const params = useParams();
  const pathname = usePathname();
  const router = useRouter();
  const slug =
    segmentFromParams(params?.orgSlug) ||
    orgSlugFromPathname(pathname);
  /** Drops stale `/properties` responses if slug changes or a newer fetch supersedes this one */
  const propsFetchGenRef = useRef(0);
  const bulkImportedLandingRef = useRef<HTMLInputElement>(null);
  const api = (process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3001').replace(/\/+$/, '');

  const [tab, setTab]             = useState('overview');
  const [dash, setDash]           = useState<DashStats | null>(null);
  const [properties, setProps]    = useState<Property[]>([]);
  const [bookings, setBookings]   = useState<Booking[]>([]);
  const [compoundBlocks, setCompoundBlocks] = useState<CompoundBlock<Booking>[]>([]);
  const [reviews, setReviews]     = useState<GuestReview[]>([]);
  const [reviewsMeta, setReviewsMeta] = useState<{ lastExternalReviewsSyncAt: string | null }>({
    lastExternalReviewsSyncAt: null,
  });
  const [sections, setSections]   = useState<SiteSection[]>([]);
  const [offers, setOffers]       = useState<LandingOfferRow[]>([]);
  const [media, setMedia]         = useState<MediaAsset[]>([]);
  const [toast, setToast]         = useState<{ msg: string; ok: boolean } | null>(null);
  const [busy, setBusy]           = useState(false);
  const [homepageKind, setHomepageKind] = useState<'LISTING_GRID' | 'MATRIX_THREE_SKU'>('LISTING_GRID');
  const [reviewSyncBusy, setReviewSyncBusy] = useState(false);
  const [propertyGooglePlaces, setPropertyGooglePlaces] = useState<Record<string, string>>({});
  const [unitBundles, setUnitBundles] = useState<UnitListingBundle[]>([]);
  const [siteVisits, setSiteVisits] = useState<SiteVisitRow[]>([]);
  const [siteVisitsTotal, setSiteVisitsTotal] = useState(0);
  const [siteVisitsUnique, setSiteVisitsUnique] = useState(0);
  const [siteVisitsDays, setSiteVisitsDays] = useState(7);
  const [siteVisitsLoading, setSiteVisitsLoading] = useState(false);
  const [listingEditUnitId, setListingEditUnitId] = useState<string | null>(null);
  const [listingDraft, setListingDraft] = useState<ListingDraftState | null>(null);
  const [airbnbPickSession, setAirbnbPickSession] = useState<{
    unitId: string;
    urls: string[];
    picked: Record<string, boolean>;
  } | null>(null);
  const [hostDrafts, setHostDrafts] = useState<Record<string, HostDraftRow>>({});
  const [airbnbAccounts, setAirbnbAccounts] = useState<AirbnbHostAccountRow[]>([]);
  const [overviewCalMonth, setOverviewCalMonth] = useState(() => {
    const d = new Date();
    d.setDate(1);
    d.setHours(0, 0, 0, 0);
    return d;
  });
  const [overviewCalUnitIds, setOverviewCalUnitIds] = useState<string[]>([]);
  const overviewCalInitRef = useRef(false);
  const [overviewBookingDetail, setOverviewBookingDetail] = useState<Booking | null>(null);
  const [bookingGuestEdit, setBookingGuestEdit] = useState({
    guestName: '',
    guestPhone: '',
    guestEmail: '',
  });
  const [bookingGuestSaving, setBookingGuestSaving] = useState(false);
  const [bookingGuestSaveNote, setBookingGuestSaveNote] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  useEffect(() => {
    if (!overviewBookingDetail) return;
    setBookingGuestSaveNote(null);
    setBookingGuestEdit({
      guestName: overviewBookingDetail.guestName ?? '',
      guestPhone: overviewBookingDetail.guestPhone ?? '',
      guestEmail: overviewBookingDetail.guestEmail ?? '',
    });
  }, [overviewBookingDetail?.id, overviewBookingDetail?.guestName, overviewBookingDetail?.guestPhone, overviewBookingDetail?.guestEmail]);

  const tok = useCallback(() => localStorage.getItem('mavu_token') ?? '', []);
  const ah = useCallback(
    (extra?: Record<string, string>, opts?: { jsonBody?: boolean }) => ({
      Authorization: `Bearer ${tok()}`,
      ...(opts?.jsonBody ? { 'Content-Type': 'application/json' } : {}),
      ...extra,
    }),
    [tok],
  );

  const notify = useCallback((msg: unknown, ok = true) => {
    setToast({ msg: toToastMessage(msg), ok });
    setTimeout(() => setToast(null), 4000);
  }, []);

  const apiFetch = useCallback(
    async <T,>(
      path: string,
      opts?: RequestInit,
      meta?: { silentNetwork?: boolean },
    ): Promise<T | null> => {
      let res: Response;
      try {
        const hasJsonBody = opts?.body != null && opts.body !== '';
        res = await fetch(`${api}${path}`, {
          ...opts,
          headers: {
            ...ah(undefined, { jsonBody: hasJsonBody }),
            ...(opts?.headers as Record<string, string> ?? {}),
          },
        });
      } catch (err) {
        const raw = err instanceof Error ? err.message : 'Network error';
        const msgLc = raw.toLowerCase();
        const isHttpsSite =
          typeof window !== 'undefined' && window.location.protocol === 'https:';
        const apiLooksLocal =
          /\b(localhost|127\.0\.0\.1)\b/i.test(api) || /^http:\/\//i.test(api);
        let msg = raw;
        if (isHttpsSite && apiLooksLocal) {
          msg =
            'This admin app cannot reach your booking server. Check the server address configured for the web app, redeploy if you changed it, then try again.';
        } else if (msgLc === 'failed to fetch' || msgLc.includes('networkerror')) {
          msg =
            `${raw} — Check your connection, try another browser or window without extensions, and confirm your booking server is reachable.`;
        }
        if (!meta?.silentNetwork) {
          notify(`${msg} (API base: ${api})`, false);
        }
        return null;
      }
      if (res.status === 401) { router.push('/login'); return null; }
      const j = await res.json().catch(() => ({})) as Record<string, unknown>;
      if (!res.ok) {
        let errMsg: string;
        if (res.status === 409 && j.conflict === true) {
          errMsg = 'These dates overlap an existing booking or hold. Check Bookings for this unit and Full Farm.';
        } else if (typeof j.error === 'string') {
          errMsg = j.error;
        } else if (j.error != null && typeof j.error === 'object') {
          errMsg = toToastMessage(j.error);
        } else if (j.formErrors != null || j.fieldErrors != null) {
          errMsg = toToastMessage(j);
        } else {
          errMsg = typeof j.message === 'string' ? j.message : `HTTP ${res.status}`;
        }
        if (
          res.status === 404 &&
          path.startsWith('/orgs/') &&
          (/not\s*found/i.test(errMsg) || errMsg === `HTTP ${res.status}`)
        ) {
          if (path.includes('/airbnb-host-accounts')) {
            errMsg = `${errMsg} — This list comes from your booking server. Deploy or restart that service if you recently added routes.`;
          } else {
            errMsg = `${errMsg} — Confirm this admin app uses your booking server’s address (not the public marketing site) and that the server is running the latest version.`;
          }
        }
        if (res.status === 403 && errMsg.toLowerCase() === 'forbidden') {
          errMsg =
            'Forbidden — your membership role cannot do this (for example Staff Block). Ask an Owner or Admin.';
        }
        notify(errMsg, false); return null;
      }
      return j as T;
    },
    [api, ah, notify, router],
  );

  const base = `/orgs/${encodeURIComponent(slug)}`;

  const loadVisits = useCallback(
    async (days: number, silentNetwork?: boolean) => {
      setSiteVisitsLoading(true);
      try {
        const d = await apiFetch<{ visits: SiteVisitRow[]; total: number; uniqueVisitors?: number; days: number }>(
          `${base}/analytics/visits?days=${String(days)}&limit=100`,
          undefined,
          { silentNetwork: !!silentNetwork },
        );
        if (d) {
          setSiteVisits(d.visits);
          setSiteVisitsTotal(d.total);
          setSiteVisitsUnique(d.uniqueVisitors ?? 0);
          setSiteVisitsDays(d.days);
        }
        return d != null;
      } finally {
        setSiteVisitsLoading(false);
      }
    },
    [apiFetch, base],
  );

  const loadDash = useCallback(
    async (silentNetwork?: boolean): Promise<boolean> => {
      const d = await apiFetch<DashStats>(`${base}/dashboard`, undefined, { silentNetwork: !!silentNetwork });
      if (d) setDash(d);
      return d != null;
    },
    [apiFetch, base],
  );
  const loadProps = useCallback(
    async (silentNetwork?: boolean): Promise<boolean> => {
      const generation = ++propsFetchGenRef.current;
      const d = await apiFetch<{ properties?: Property[] | null }>(
        `${base}/properties`,
        undefined,
        { silentNetwork: !!silentNetwork },
      );
      if (generation !== propsFetchGenRef.current) return false;
      if (!d) return false;
      if (!Array.isArray(d.properties)) return false;
      setProps(d.properties);
      return true;
    },
    [apiFetch, base],
  );
  const loadBk = useCallback(
    async (silentNetwork?: boolean): Promise<boolean> => {
      const d = await apiFetch<{ bookings: Booking[]; compoundBlocks?: CompoundBlock<Booking>[] }>(
        `${base}/bookings`,
        undefined,
        { silentNetwork: !!silentNetwork },
      );
      if (d) {
        setBookings(d.bookings);
        setCompoundBlocks(Array.isArray(d.compoundBlocks) ? d.compoundBlocks : []);
      }
      return d != null;
    },
    [apiFetch, base],
  );
  const loadRev = useCallback(
    async (silentNetwork?: boolean): Promise<boolean> => {
      const d = await apiFetch<{ reviews: GuestReview[]; lastExternalReviewsSyncAt?: string | null }>(
        `${base}/cms/reviews`,
        undefined,
        { silentNetwork: !!silentNetwork },
      );
      if (!d) return false;
      setReviews(Array.isArray(d.reviews) ? d.reviews : []);
      setReviewsMeta({ lastExternalReviewsSyncAt: d.lastExternalReviewsSyncAt ?? null });
      return true;
    },
    [apiFetch, base],
  );
  const loadCms   = useCallback(async () => {
    const [s, m, o] = await Promise.all([
      apiFetch<{ sections: SiteSection[] }>(`${base}/cms/sections`),
      apiFetch<{ media: MediaAsset[] }>(`${base}/cms/media`),
      apiFetch<{ offers: LandingOfferRow[] }>(`${base}/cms/offers`),
    ]);
    if (s) setSections(s.sections);
    if (m) setMedia(m.media);
    if (o) setOffers(o.offers);
  }, [apiFetch, base]);

  const loadUnitListings = useCallback(async () => {
    const d = await apiFetch<{ units: UnitListingBundle[] }>(`${base}/cms/unit-listings`);
    if (d) setUnitBundles(d.units);
  }, [apiFetch, base]);

  const loadSiteSettings = useCallback(async () => {
    const d = await apiFetch<{
      homepageKind: 'LISTING_GRID' | 'MATRIX_THREE_SKU';
    }>(`${base}/cms/site-settings`);
    if (!d) return;
    if (d.homepageKind) setHomepageKind(d.homepageKind);
  }, [apiFetch, base]);

  const syncLandingReviewsExternal = useCallback(async () => {
    setReviewSyncBusy(true);
    try {
      const res = await fetch(`${api}${base}/cms/reviews/sync-external`, {
        method: 'POST',
        headers: ah(),
        /** Empty POST + JSON Content-Type breaks some parsers; server accepts empty object */
        body: '{}',
      });
      const raw = await res.text();
      let j: Partial<{
        ok: boolean;
        warnings: string[];
        errors: unknown;
        error?: unknown;
        message?: unknown;
        landingVisibleCount: number;
        createdCount: number;
        googleFetched: number;
        airbnbFetched: number;
      }>;
      try {
        j = raw.trim() ? (JSON.parse(raw) as typeof j) : {};
      } catch {
        j = {};
      }
      const warningsLine =
        Array.isArray(j.warnings) && j.warnings.length ? ` Warnings: ${j.warnings.join(' · ')}` : '';
      let errTxt = Array.isArray(j.errors)
        ? j.errors.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join(' · ')
        : typeof j.errors === 'string'
          ? j.errors
          : '';
      if (!errTxt) {
        const e = j.error;
        if (typeof e === 'string' && e.trim()) errTxt = e.trim();
        else if (e && typeof e === 'object' && 'message' in e && typeof (e as { message?: unknown }).message === 'string') {
          errTxt = String((e as { message: string }).message).trim();
        }
      }
      if (!errTxt && typeof j.message === 'string' && j.message.trim()) errTxt = j.message.trim();

      if (!res.ok || j.ok !== true) {
        const tail =
          !errTxt && raw.trim() && !raw.trim().startsWith('{')
            ? ` ${raw.trim().slice(0, 220)}`
            : '';
        notify(`${errTxt || `Sync failed (${res.status})`}${tail}${warningsLine}`.trim(), false);
        return;
      }

      notify(`Imported ${String(j.createdCount ?? 0)} reviews for your homepage (4★+ excerpts).${warningsLine}`, true);
    } catch (e) {
      notify(e instanceof Error ? e.message : 'Review sync failed', false);
    } finally {
      setReviewSyncBusy(false);
      await loadRev();
    }
  }, [api, base, ah, loadRev, notify]);

  const loadAirbnb = useCallback(async () => {
    const d = await apiFetch<{ accounts: AirbnbHostAccountRow[] }>(`${base}/airbnb-host-accounts`);
    if (d?.accounts) setAirbnbAccounts(d.accounts);
  }, [apiFetch, base]);

  // Overview + sidebar need only dash / properties / reviews. Other tabs load their own routes
  // when opened so one missing or older API endpoint does not toast on every page load.
  useEffect(() => {
    if (!tok()) {
      router.push('/login');
      return;
    }
    if (!slug) return;
    let cancelled = false;
    void (async () => {
      const [okDash, okProps, okRev, okBk] = await Promise.all([
        loadDash(true),
        loadProps(true),
        loadRev(true),
        loadBk(true),
      ]);
      if (cancelled || !tok()) return;
      if (!okDash && !okProps && !okRev && !okBk) {
        const isHttpsSite = typeof window !== 'undefined' && window.location.protocol === 'https:';
        const apiLooksLocal = /\b(localhost|127\.0\.0\.1)\b/i.test(api) || /^http:\/\//i.test(api);
        if (isHttpsSite && apiLooksLocal) {
          notify(
            `This admin page (HTTPS) cannot call your configured API at ${api}. Set NEXT_PUBLIC_API_URL on your web host to your public booking API (https://…), redeploy, and ensure the API is running with CORS enabled.`,
            false,
          );
        } else {
          notify(
            `Could not reach the booking API (${api}). Confirm the API is up, DNS/HTTPS is correct, and NEXT_PUBLIC_API_URL on the web host matches that host (not the marketing site URL).`,
            false,
          );
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [slug, router, tok, loadDash, loadProps, loadRev, loadBk, api, notify]);

  useEffect(() => {
    if (!slug) return;
    overviewCalInitRef.current = false;
    setOverviewCalUnitIds([]);
  }, [slug]);

  useEffect(() => {
    if (!slug) return;
    if (tab !== 'visitors') return;
    void loadVisits(siteVisitsDays);
  }, [slug, tab, siteVisitsDays, loadVisits]);

  useEffect(() => {
    if (!slug) return;
    if (tab !== 'bookings') return;
    void loadBk();
  }, [slug, tab, loadBk]);

  useEffect(() => {
    if (!slug) return;
    if (tab === 'overview') {
      void loadUnitListings();
      return;
    }
    if (tab === 'cms') {
      void loadCms();
      void loadSiteSettings();
      void loadUnitListings();
      return;
    }
    if (tab === 'host') {
      void loadAirbnb();
      void loadUnitListings();
    }
  }, [slug, tab, loadCms, loadSiteSettings, loadUnitListings, loadAirbnb]);

  useEffect(() => {
    const next: Record<string, HostDraftRow> = {};
    for (const row of unitBundles) {
      const link = row.unit.listingLinks?.find((l) => l.channel === 'AIRBNB');
      next[row.unit.id] = {
        listingUrl: row.listingProfile?.airbnbListingUrl ?? '',
        inboundIcal: link?.inboundIcalUrl ?? '',
        profileLabel: row.listingProfile?.airbnbProfileLabel ?? '',
        tagAccountId: link?.airbnbHostAccount?.id ?? '',
      };
    }
    setHostDrafts(next);
  }, [unitBundles]);

  useEffect(() => {
    if (tab !== 'host') setAirbnbPickSession(null);
  }, [tab]);

  // Flat list of all units across all properties (for dropdowns)
  const allUnits = properties.flatMap(p => p.units.map(u => ({ ...u, propertyName: p.name, propertySlug: p.slug })));

  /** Most recent successful calendar import for any feed in this org. */
  const lastInboundIcalFetchedAtMs = useMemo(() => {
    let max: number | null = null;
    for (const p of properties) {
      for (const u of p.units) {
        for (const l of u.listingLinks ?? []) {
          const raw = l.lastIcalFetchedAt;
          if (!raw) continue;
          const t = new Date(raw).getTime();
          if (!Number.isNaN(t) && (max === null || t > max)) max = t;
        }
      }
    }
    return max;
  }, [properties]);

  const lastInboundIcalFetchedLine = useMemo(() => {
    if (lastInboundIcalFetchedAtMs === null) return 'Last calendar pull: —';
    return `Last calendar pull: ${new Date(lastInboundIcalFetchedAtMs).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    })}`;
  }, [lastInboundIcalFetchedAtMs]);

  const lastInboundIcalFetchedTitle =
    lastInboundIcalFetchedAtMs === null
      ? 'No calendar import has succeeded yet. Add inbound links for your units, then use Sync calendars now.'
      : 'When any linked calendar was last read successfully. Use Sync calendars now to refresh.';

  const icalFeedLinkCount = useMemo(
    () =>
      properties.reduce(
        (n, p) => n + p.units.reduce((m, u) => m + (u.listingLinks?.length ?? 0), 0),
        0,
      ),
    [properties],
  );

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const p of properties) next[p.id] = p.googlePlaceId ?? '';
    setPropertyGooglePlaces(next);
  }, [properties]);

  useEffect(() => {
    if (allUnits.length === 0) {
      setOverviewCalUnitIds([]);
      overviewCalInitRef.current = false;
      return;
    }
    setOverviewCalUnitIds((prev) => {
      const valid = new Set(allUnits.map((u) => u.id));
      const pruned = prev.filter((id) => valid.has(id));
      if (!overviewCalInitRef.current) {
        overviewCalInitRef.current = true;
        return allUnits.map((u) => u.id);
      }
      return pruned;
    });
  }, [allUnits]);

  const syncCalendarsNow = useCallback(async () => {
    setBusy(true);
    const r = await apiFetch<{
      processed: number;
      updated: number;
      removed: number;
      links: number;
      errors: number;
      sharedInboundFeeds?: { unitNames: string[] }[];
      staleAlertsDismissed?: number;
    }>(`${base}/channels/sync-ical`, { method: 'POST', body: '{}' });
    setBusy(false);
    if (!r) return;
    await loadProps();
    if (r.sharedInboundFeeds?.length) {
      notify(
        `Same Airbnb/Booking import URL is attached to more than one unit — every reservation is copied to each unit. Remove the URL from any unit that should not show those stays (e.g. only the listing that owns the calendar). Affected units: ${r.sharedInboundFeeds.map((g) => g.unitNames.join(', ')).join(' | ')}.`,
        false,
      );
    }
    if (r.links === 0) {
      notify(
        'No calendar feeds yet — save an Airbnb connection under Host & Airbnb (or add a feed under Connect channel), then sync again.',
        false,
      );
      return;
    }
    if (r.errors > 0) {
      notify(
        `Calendar sync finished with ${String(r.errors)} problem(s). ${String(r.updated)} updated, ${String(r.removed)} removed. See Last error—often a copied link expired or needs to be pasted again from Airbnb.`,
        false,
      );
      return;
    }
    const cleared =
      'staleAlertsDismissed' in r && typeof r.staleAlertsDismissed === 'number' && r.staleAlertsDismissed > 0
        ? ` Cleared ${String(r.staleAlertsDismissed)} old clash alert(s).`
        : '';
    notify(`Sync complete: ${r.links} feed(s), ${r.updated} updated, ${r.removed} removed.${cleared}`);
  }, [base, apiFetch, loadProps, notify]);

  /* ─── Overview ─── */
  const TabOverview = (
    <>
      <div className="adm-stats">
        {[
          { label: 'Properties',       value: properties.length,                       sub: 'configured',       cls: '' },
          { label: 'Upcoming (14d)',    value: dash?.upcoming?.length ?? '—',           sub: 'bookings',         cls: 'adm-stat-accent' },
          { label: 'Published Reviews', value: reviews.filter(r=>r.showOnLanding).length, sub: 'on landing',    cls: 'adm-stat-accent-green' },
          { label: 'Open Alerts',       value: dash?.alerts?.length ?? '—',             sub: 'need attention',  cls: 'adm-stat-accent-blue' },
        ].map(s => (
          <div key={s.label} className={`adm-stat-card ${s.cls}`}>
            <span className="adm-stat-label">{s.label}</span>
            <span className="adm-stat-value">{s.value}</span>
            <span className="adm-stat-sub">{s.sub}</span>
          </div>
        ))}
      </div>

      <SiteInsightsOverview analytics={dash?.analytics} onViewAll={() => setTab('visitors')} />

      <div className="adm-card" style={{ marginBottom: '1.25rem' }}>
        <div className="adm-card-header">
          <h2 className="adm-card-title">Calendars (Airbnb / Booking)</h2>
        </div>
        <div
          className="adm-card-body"
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: '0.75rem 1rem',
            justifyContent: 'space-between',
          }}
        >
          <p style={{ margin: 0, fontSize: '0.84rem', color: '#6B7280', flex: '1 1 240px', lineHeight: 1.55 }}>
            Pull the latest blocked dates from your saved <strong>import</strong> links. Import URLs are configured under{' '}
            <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" style={{ padding: '0.1rem 0.35rem', verticalAlign: 'baseline' }} onClick={() => setTab('host')}>
              Host &amp; Airbnb
            </button>
            .
          </p>
          <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
            <button type="button" className="adm-btn adm-btn-primary adm-btn-sm" disabled={busy} onClick={() => void syncCalendarsNow()}>
              Sync calendars now
            </button>
            <span style={{ fontSize: '0.78rem', color: '#9CA3AF', maxWidth: 'min(42ch, 100%)' }} title={lastInboundIcalFetchedTitle}>
              {lastInboundIcalFetchedLine}
            </span>
          </div>
        </div>
      </div>

      {dash?.alerts?.filter((a) => a).length ? (
        <div style={{ marginBottom: '0.75rem', display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="adm-btn adm-btn-ghost adm-btn-sm"
            onClick={async () => {
              const r = await apiFetch<{ dismissed?: number }>(`${base}/conflict-alerts/dismiss-all`, {
                method: 'POST',
              });
              if (!r) return;
              setDash((prev) => (prev ? { ...prev, alerts: [] } : prev));
              await loadDash();
              notify(
                r.dismissed != null && r.dismissed > 0
                  ? `Dismissed ${String(r.dismissed)} alert(s).`
                  : 'All alerts dismissed.',
              );
            }}
          >
            Dismiss all alerts
          </button>
        </div>
      ) : null}

      {dash?.alerts?.filter((a) => a).map((a) => (
        <div key={a.id} className="adm-alert adm-alert-error" style={{ display:'flex', justifyContent:'space-between', alignItems:'center' }}>
          <span>⚠️ {alertDisplayText(a)}</span>
          <button className="adm-btn adm-btn-ghost adm-btn-sm" onClick={async () => {
            const r = await apiFetch<{ ok?: boolean }>(`${base}/conflict-alerts/${a.id}/dismiss`, { method:'POST' });
            if (!r?.ok) return;
            setDash((prev) =>
              prev ? { ...prev, alerts: prev.alerts?.filter((x) => x.id !== a.id) ?? [] } : prev,
            );
            await loadDash();
            notify('Alert dismissed.');
          }} type="button">Dismiss</button>
        </div>
      ))}

      <div className="adm-card">
        <div className="adm-card-header">
          <h2 className="adm-card-title">Upcoming Bookings (next 14 days)</h2>
          <button className="adm-btn adm-btn-ghost adm-btn-sm" onClick={()=>setTab('bookings')} type="button">All bookings →</button>
        </div>
        {dash?.upcoming?.length ? (
          <table className="adm-table">
            <thead><tr><th>Guest</th><th>Check-in</th><th>Check-out</th><th>Unit</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {dash.upcoming.map(b => (
                <tr key={b.id}>
                  <td><strong>{formatBookingGuestDisplay(b)}</strong>{b.guestCount ? ` · ${b.guestCount} pax` : ''}</td>
                  <td>{fmtDate(b.checkInUtc)}</td>
                  <td>{fmtDate(b.checkOutUtc)}</td>
                  <td><span className="adm-badge adm-badge-gray">{b.rentableUnit?.name ?? '—'}</span></td>
                  <td><StatusBadge s={b.status}/></td>
                  <td>{b.status==='PENDING' && <PendingBookingActions booking={b} base={base} apiFetch={apiFetch} reload={async()=>{ await loadDash(); await loadBk(); }} notify={notify}/>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <div className="adm-empty"><CalI size={28}/>No upcoming bookings.</div>}
      </div>

      <OverviewBookingCalendar
        units={allUnits.map((u) => ({
          id: u.id,
          name: u.name,
          slug: u.slug,
          propertyName: u.propertyName,
          matrixRole:
            unitBundles.find((b) => b.unit.id === u.id)?.listingProfile?.matrixRole ?? undefined,
        }))}
        bookings={bookings}
        compoundBlocks={compoundBlocks}
        selectedUnitIds={overviewCalUnitIds}
        onSelectedUnitIds={setOverviewCalUnitIds}
        viewMonth={overviewCalMonth}
        onViewMonth={setOverviewCalMonth}
        onPickBooking={setOverviewBookingDetail}
      />
    </>
  );

  const TabVisitors = (
    <SiteVisitorsTab
      visits={siteVisits}
      total={siteVisitsTotal}
      uniqueVisitors={siteVisitsUnique}
      days={siteVisitsDays}
      loading={siteVisitsLoading}
      onDaysChange={(d) => {
        setSiteVisitsDays(d);
        void loadVisits(d);
      }}
      onRefresh={() => {
        void loadVisits(siteVisitsDays);
        void loadDash();
      }}
      onOpenOverview={() => setTab('overview')}
    />
  );

  /* ─── Properties ─── */
  const [propForm, setPropForm] = useState({ name: '', slug: '' });
  const [unitForms, setUnitForms] = useState<Record<string, typeof EMPTY_UNIT_FORM>>({});

  const TabProperties = (
    <>
      {/* Add property */}
      <div className="adm-alert adm-alert-info" style={{ marginBottom: '1.25rem', fontSize: '0.84rem', lineHeight: 1.55 }}>
        <strong>Tip:</strong> Edit stay copy and photos under <strong>Site content</strong>. Airbnb links and calendar URLs live under{' '}
        <strong>Host &amp; Airbnb</strong> and on each unit below.
      </div>
      <div className="adm-card" style={{marginBottom:'1.5rem'}}>
        <div className="adm-card-header"><h2 className="adm-card-title">Add Property</h2></div>
        <div className="adm-card-body">
          <form onSubmit={async e => {
            e.preventDefault(); setBusy(true);
            const r = await apiFetch<{property:Property}>(`${base}/properties`, { method:'POST', body: JSON.stringify(propForm) });
            setBusy(false); if (!r) return;
            setPropForm({name:'',slug:''}); await loadProps(); notify('Property added.');
          }}>
            <div className="adm-form-grid">
              <div className="adm-field">
                <label className="adm-label">Property Name</label>
                <input className="adm-input" placeholder="e.g. Mavu Days Farm" value={propForm.name} required
                  onChange={e=>setPropForm(s=>({...s, name:e.target.value, slug: s.slug || e.target.value.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')}))} />
              </div>
              <div className="adm-field">
                <label className="adm-label">Slug (URL-safe)</label>
                <input className="adm-input" placeholder="e.g. mavu-farm" value={propForm.slug} required pattern="[a-z0-9-]+"
                  onChange={e=>setPropForm(s=>({...s, slug:e.target.value}))} />
              </div>
            </div>
            <button className="adm-btn adm-btn-primary" style={{marginTop:'1rem'}} disabled={busy} type="submit">Add Property</button>
          </form>
        </div>
      </div>

      {/* Properties list */}
      {properties.length === 0 && <div className="adm-empty"><HomeI size={28}/>No properties yet. Add one above.</div>}
      {properties.map(p => (
        <div key={p.id} className="adm-card" style={{marginBottom:'1.5rem'}}>
          <div className="adm-card-header">
            <div>
              <h2 className="adm-card-title">{p.name}</h2>
              <span className="adm-badge adm-badge-gray" style={{marginTop:'0.25rem',display:'inline-block'}}>/{p.slug}</span>
            </div>
            <button className="adm-btn adm-btn-danger adm-btn-sm" type="button" onClick={async()=>{
              if(!confirm(`Delete property "${p.name}" and all its units?`)) return;
              await apiFetch(`${base}/properties/${p.slug}`,{method:'DELETE'});
              await loadProps(); notify('Property deleted.');
            }}>Delete</button>
          </div>

          <div className="adm-card-body">
            {/* Google Maps reviews (property scope) */}
            <div style={{ padding: '1rem', background: '#FAFAF9', borderRadius: 12, marginBottom: '1rem', border: '1px solid #E7E5E4' }}>
              <h3 style={{ fontSize: '0.82rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.08em', color: '#57534e', marginTop: 0, marginBottom: '0.5rem' }}>
                Google Maps (optional)
              </h3>
              <p style={{ fontSize: '0.8rem', color: '#78716c', margin: '0 0 0.65rem', lineHeight: 1.55 }}>
                Add your Google Business map listing ID so guest quotes can include Maps reviews for this property. Run{' '}
                <strong>Sync reviews now</strong> under Guest Reviews when you change it.
              </p>
              <div className="adm-form-grid">
                <div className="adm-field adm-field-full">
                  <label className="adm-label">Google Place ID</label>
                  <input
                    className="adm-input"
                    placeholder="ChIJ..."
                    autoComplete="off"
                    value={propertyGooglePlaces[p.id] ?? ''}
                    onChange={(e) => setPropertyGooglePlaces((s) => ({ ...s, [p.id]: e.target.value }))}
                  />
                </div>
              </div>
              <button
                className="adm-btn adm-btn-primary adm-btn-sm"
                type="button"
                disabled={busy}
                style={{ marginTop: '0.35rem' }}
                onClick={async () => {
                  setBusy(true);
                  const r = await apiFetch<{ ok?: boolean }>(`${base}/properties/${encodeURIComponent(p.slug)}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ googlePlaceId: propertyGooglePlaces[p.id]?.trim() ?? '' }),
                  });
                  setBusy(false);
                  if (!r) return;
                  await loadProps();
                  notify('Google Place ID saved for property.');
                }}
              >
                Save Place ID
              </button>
            </div>

            {/* Units list */}
            <h3 style={{fontSize:'0.82rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'0.08em',color:'#6B7280',marginTop:0,marginBottom:'0.75rem'}}>Rentable Units</h3>
            {p.units.length === 0
              ? <p style={{fontSize:'0.875rem',color:'#9CA3AF',margin:'0 0 1rem'}}>No units yet.</p>
              : (
                <table className="adm-table" style={{marginBottom:'1rem'}}>
                  <thead><tr><th>Name</th><th>Slug</th><th>Kind</th><th>Feeds</th></tr></thead>
                  <tbody>
                    {p.units.map(u=>(
                      <tr key={u.id}>
                        <td><strong>{u.name}</strong></td>
                        <td><code style={{fontSize:'0.8rem'}}>{u.slug}</code></td>
                        <td><span className="adm-badge adm-badge-blue">{u.kind}</span></td>
                        <td>{(u.listingLinks ?? []).length} feed{(u.listingLinks ?? []).length !== 1 ? 's' : ''}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}

            {/* Add unit form per property */}
            <div className="adm-divider"/>
            <h3 style={{fontSize:'0.82rem',fontWeight:700,textTransform:'uppercase',letterSpacing:'0.08em',color:'#6B7280',margin:'0 0 0.75rem'}}>Add Unit to {p.name}</h3>
            <form onSubmit={async e => {
              e.preventDefault();
              const f = unitForms[p.id] ?? EMPTY_UNIT_FORM;
              const nu = f.airbnbListingUrl.trim();
              const ic = f.inboundIcalUrl.trim();
              if (nu) {
                try {
                  const u = new URL(nu);
                  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad');
                } catch {
                  notify('Airbnb listing URL must be a valid http(s) URL.', false);
                  return;
                }
              }
              if (ic) {
                try {
                  void new URL(ic);
                } catch {
                  notify('Calendar import link must be a valid URL.', false);
                  return;
                }
              }
              setBusy(true);
              const r = await apiFetch<{ unit: { id: string } }>(`${base}/properties/${p.slug}/units`,{method:'POST',body:JSON.stringify({name:f.name,slug:f.slug,kind:f.kind})});
              setBusy(false); if(!r?.unit) return;
              const patch: Record<string, unknown> = {};
              if (nu) patch.airbnbListingUrl = nu;
              if (ic) patch.inboundIcalUrl = ic;
              if (Object.keys(patch).length) {
                setBusy(true);
                await apiFetch(`${base}/rentable-units/${r.unit.id}/host-channel`, { method: 'PATCH', body: JSON.stringify(patch) });
                setBusy(false);
              }
              setUnitForms(s=>({...s,[p.id]:{ ...EMPTY_UNIT_FORM }}));
              await loadProps();
              await loadUnitListings();
              notify('Unit added.');
            }}>
              <div className="adm-form-grid">
                <div className="adm-field">
                  <label className="adm-label">Unit Name</label>
                  <input className="adm-input" placeholder="e.g. 1BHK Villa" required
                    value={(unitForms[p.id]?.name??'')}
                    onChange={e=>setUnitForms(s=>({...s,[p.id]:{...(s[p.id]??EMPTY_UNIT_FORM),name:e.target.value,slug:(s[p.id]?.slug||e.target.value.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,''))}}))} />
                </div>
                <div className="adm-field">
                  <label className="adm-label">Slug</label>
                  <input className="adm-input" placeholder="e.g. 1bhk-villa" required pattern="[a-z0-9-]+"
                    value={(unitForms[p.id]?.slug??'')}
                    onChange={e=>setUnitForms(s=>({...s,[p.id]:{...(s[p.id]??EMPTY_UNIT_FORM),slug:e.target.value}}))} />
                </div>
                <div className="adm-field">
                  <label className="adm-label">Kind</label>
                  <select className="adm-select" value={(unitForms[p.id]?.kind??'WHOLE_HOME')}
                    onChange={e=>setUnitForms(s=>({...s,[p.id]:{...(s[p.id]??EMPTY_UNIT_FORM),kind:e.target.value}}))}>
                    <option value="WHOLE_HOME">Whole Home</option>
                    <option value="PRIVATE_ROOM">Private Room</option>
                    <option value="SHARED_ROOM">Shared Room</option>
                  </select>
                </div>
                <div className="adm-field adm-field-full">
                  <label className="adm-label">Airbnb listing URL <span style={{fontWeight:400,color:'#9CA3AF'}}>(optional)</span></label>
                  <input className="adm-input" type="url" placeholder="https://www.airbnb.com/rooms/…"
                    value={(unitForms[p.id]?.airbnbListingUrl??'')}
                    onChange={e=>setUnitForms(s=>({...s,[p.id]:{...(s[p.id]??EMPTY_UNIT_FORM),airbnbListingUrl:e.target.value}}))} />
                </div>
                <div className="adm-field adm-field-full">
                  <label className="adm-label">Calendar import URL <span style={{fontWeight:400,color:'#9CA3AF'}}>(optional)</span></label>
                  <input className="adm-input" type="url" placeholder="Airbnb → Export calendar (.ics)"
                    value={(unitForms[p.id]?.inboundIcalUrl??'')}
                    onChange={e=>setUnitForms(s=>({...s,[p.id]:{...(s[p.id]??EMPTY_UNIT_FORM),inboundIcalUrl:e.target.value}}))} />
                </div>
              </div>
              <button className="adm-btn adm-btn-primary adm-btn-sm" style={{marginTop:'0.75rem'}} disabled={busy} type="submit">Add Unit</button>
            </form>
          </div>
        </div>
      ))}
    </>
  );

  /* ─── Bookings ─── */
  const [bkForm, setBkForm] = useState({ unitId:'', checkIn:'', checkOut:'', guestName:'', guestEmail:'', guestPhone:'', note:'' });
  const [bkOfferIds, setBkOfferIds] = useState<string[]>([]);
  const [blkForm, setBlkForm] = useState({ unitId:'', start:'', end:'', reason:'PERSONAL_HOLD', note:'' });
  const [bkSubTab, setBkSubTab] = useState<'list'|'add'|'block'>('list');

  const openManualBlockForBooking = useCallback((b: Booking) => {
    const start = b.checkInUtc.slice(0, 10);
    const end = b.checkOutUtc.slice(0, 10);
    const unitLabel = b.rentableUnit?.name ?? 'another unit';
    setBlkForm({
      unitId: '',
      start,
      end,
      reason: 'PERSONAL_HOLD',
      note: `Manual block while ${unitLabel} is booked`,
    });
    setBkSubTab('block');
    setTab('bookings');
    setOverviewBookingDetail(null);
  }, []);

  useEffect(() => {
    setBkOfferIds([]);
  }, [bkForm.unitId]);

  const TabBookings = (
    <>
      <div style={{display:'flex',gap:'0.5rem',marginBottom:'1.5rem'}}>
        {([['list','All Bookings'],['add','Add Manual Booking'],['block','Block Dates']] as const).map(([k,l])=>(
          <button key={k} className={`adm-btn ${bkSubTab===k?'adm-btn-primary':'adm-btn-ghost'}`} onClick={()=>setBkSubTab(k)} type="button">{l}</button>
        ))}
      </div>

      {bkSubTab==='list' && (
        <div className="adm-card">
          <div className="adm-card-header"><h2 className="adm-card-title">All Bookings ({bookings.length})</h2></div>
          {bookings.length ? (
            <div style={{overflowX:'auto'}}>
              <table className="adm-table">
                <thead><tr><th>Guest</th><th>Unit</th><th>Check-in</th><th>Check-out</th><th>Source</th><th>Status</th><th></th></tr></thead>
                <tbody>
                  {bookings.map(b=>(
                    <tr key={b.id} onClick={() => setOverviewBookingDetail(b)} style={{ cursor: 'pointer' }}>
                      <td>
                        <strong>{formatBookingGuestDisplay(b)}</strong>
                        {b.guestEmail ? <><br/><span style={{fontSize:'0.78rem',color:'#6B7280'}}>{b.guestEmail}</span></> : null}
                        {b.offerSelections?.length ? (
                          <><br/><span style={{fontSize:'0.75rem',color:'#059669'}}>
                            Offers: {b.offerSelections.map((s) => s.landingOffer.label).join(' · ')}
                          </span></>
                        ) : null}
                      </td>
                      <td><span className="adm-badge adm-badge-gray">{b.rentableUnit?.name??'—'}</span></td>
                      <td>{fmtDate(b.checkInUtc)}</td>
                      <td>{fmtDate(b.checkOutUtc)}</td>
                      <td><span className="adm-badge adm-badge-blue">{b.source}</span></td>
                      <td><StatusBadge s={b.status}/></td>
                      <td>{b.status==='PENDING'&&<span onClick={(e) => e.stopPropagation()}><PendingBookingActions booking={b} base={base} apiFetch={apiFetch} reload={async()=>{await loadDash();await loadBk();}} notify={notify}/></span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : <div className="adm-empty"><CalI size={28}/>No bookings found.</div>}
        </div>
      )}

      {bkSubTab==='add' && (
        <div className="adm-card">
          <div className="adm-card-header"><h2 className="adm-card-title">Add Manual Booking</h2></div>
          <div className="adm-card-body">
            {allUnits.length===0 && <div className="adm-alert adm-alert-error">Set up at least one property and unit first.</div>}
            <form onSubmit={async e=>{
              e.preventDefault(); if(!bkForm.unitId){notify('Select a unit.',false);return;} setBusy(true);
              const r = await apiFetch(`${base}/bookings`,{method:'POST',body:JSON.stringify({
                rentableUnitId:bkForm.unitId, checkInUtc:new Date(bkForm.checkIn).toISOString(),
                checkOutUtc:new Date(bkForm.checkOut).toISOString(),
                guestName:bkForm.guestName||undefined, guestEmail:bkForm.guestEmail||undefined,
                guestPhone:bkForm.guestPhone||undefined, note:bkForm.note||undefined,
                offerIds: bkOfferIds.length ? bkOfferIds : undefined,
              })});
              setBusy(false);
              if(!r) return;
              setBkForm({unitId:'',checkIn:'',checkOut:'',guestName:'',guestEmail:'',guestPhone:'',note:''});
              setBkOfferIds([]);
              await loadBk(); await loadDash(); notify('Booking created!'); setBkSubTab('list');
            }}>
              <div className="adm-form-grid">
                <div className="adm-field adm-field-full">
                  <label className="adm-label">Property / Unit</label>
                  <select className="adm-select" value={bkForm.unitId} required onChange={e=>setBkForm(s=>({...s,unitId:e.target.value}))}>
                    <option value="">— select unit —</option>
                    {properties.map(p=>(
                      <optgroup key={p.id} label={p.name}>
                        {p.units.map(u=><option key={u.id} value={u.id}>{u.name}</option>)}
                      </optgroup>
                    ))}
                  </select>
                </div>
                <div className="adm-field">
                  <label className="adm-label">Check-in Date</label>
                  <input className="adm-input" type="date" required value={bkForm.checkIn} onChange={e=>setBkForm(s=>({...s,checkIn:e.target.value}))}/>
                </div>
                <div className="adm-field">
                  <label className="adm-label">Check-out Date</label>
                  <input className="adm-input" type="date" required value={bkForm.checkOut} onChange={e=>setBkForm(s=>({...s,checkOut:e.target.value}))}/>
                </div>
                <div className="adm-field">
                  <label className="adm-label">Guest Name</label>
                  <input className="adm-input" placeholder="Full name" value={bkForm.guestName} onChange={e=>setBkForm(s=>({...s,guestName:e.target.value}))}/>
                </div>
                <div className="adm-field">
                  <label className="adm-label">Guest Email</label>
                  <input className="adm-input" type="email" placeholder="guest@example.com" value={bkForm.guestEmail} onChange={e=>setBkForm(s=>({...s,guestEmail:e.target.value}))}/>
                </div>
                <div className="adm-field">
                  <label className="adm-label">Guest Phone</label>
                  <input className="adm-input" placeholder="+91 9XXXXXXX" value={bkForm.guestPhone} onChange={e=>setBkForm(s=>({...s,guestPhone:e.target.value}))}/>
                </div>
                <div className="adm-field adm-field-full">
                  <label className="adm-label">Internal Note (optional)</label>
                  <textarea className="adm-textarea" rows={2} value={bkForm.note} onChange={e=>setBkForm(s=>({...s,note:e.target.value}))}/>
                </div>
                {bkForm.unitId ? (
                  offers.filter(o=>o.published && (!o.rentableUnitId || o.rentableUnitId===bkForm.unitId)).length > 0 ? (
                    <div className="adm-field adm-field-full">
                      <label className="adm-label">Offers guest asked for (optional)</label>
                      <div style={{display:'flex',flexDirection:'column',gap:'0.35rem'}}>
                        {offers.filter(o=>o.published && (!o.rentableUnitId || o.rentableUnitId===bkForm.unitId)).map(o=>(
                          <label key={o.id} className="adm-toggle-row">
                            <input type="checkbox" checked={bkOfferIds.includes(o.id)} onChange={()=>{
                              setBkOfferIds(ids=>ids.includes(o.id)?ids.filter(x=>x!==o.id):[...ids,o.id]);
                            }}/>
                            <span style={{ fontWeight: 600 }}>{o.code}</span>
                            {' — '}
                            {o.label}
                          </label>
                        ))}
                      </div>
                    </div>
                  ) : null
                ) : null}
              </div>
              <button className="adm-btn adm-btn-primary" style={{marginTop:'1rem'}} disabled={busy||!allUnits.length} type="submit">Create Booking</button>
            </form>
          </div>
        </div>
      )}

      {bkSubTab==='block' && (
        <div className="adm-card">
          <div className="adm-card-header"><h2 className="adm-card-title">Block Dates</h2></div>
          <div className="adm-card-body">
            <p style={{fontSize:'0.84rem',color:'#6B7280',marginTop:0}}>
              Extra holds for maintenance or personal use. Full Farm ↔ 1BHK/2BHK blocking is applied automatically when a booking is created or synced — 1BHK and 2BHK do not block each other.
            </p>
            {allUnits.length===0 && <div className="adm-alert adm-alert-error">Set up at least one property and unit first.</div>}
            <form onSubmit={async e=>{
              e.preventDefault(); if(!blkForm.unitId){notify('Select a unit.',false);return;} setBusy(true);
              const r = await apiFetch(`${base}/availability-blocks`,{method:'POST',body:JSON.stringify({
                rentableUnitId:blkForm.unitId, startsAtUtc:new Date(blkForm.start).toISOString(),
                endsAtUtc:new Date(blkForm.end).toISOString(), reason:blkForm.reason, note:blkForm.note||undefined,
              })});
              setBusy(false); if(!r) return;
              setBlkForm({unitId:'',start:'',end:'',reason:'PERSONAL_HOLD',note:''});
              notify('Dates blocked.'); await loadDash();
            }}>
              <div className="adm-form-grid">
                <div className="adm-field adm-field-full">
                  <label className="adm-label">Unit</label>
                  <select className="adm-select" value={blkForm.unitId} required onChange={e=>setBlkForm(s=>({...s,unitId:e.target.value}))}>
                    <option value="">— select unit —</option>
                    {properties.map(p=>(
                      <optgroup key={p.id} label={p.name}>
                        {p.units.map(u=><option key={u.id} value={u.id}>{u.name}</option>)}
                      </optgroup>
                    ))}
                  </select>
                </div>
                <div className="adm-field">
                  <label className="adm-label">From Date</label>
                  <input className="adm-input" type="date" required value={blkForm.start} onChange={e=>setBlkForm(s=>({...s,start:e.target.value}))}/>
                </div>
                <div className="adm-field">
                  <label className="adm-label">To Date</label>
                  <input className="adm-input" type="date" required value={blkForm.end} onChange={e=>setBlkForm(s=>({...s,end:e.target.value}))}/>
                </div>
                <div className="adm-field">
                  <label className="adm-label">Reason</label>
                  <select className="adm-select" value={blkForm.reason} onChange={e=>setBlkForm(s=>({...s,reason:e.target.value}))}>
                    <option value="PERSONAL_HOLD">Personal Hold / linked listing block</option>
                    <option value="MAINTENANCE">Maintenance</option>
                  </select>
                </div>
                <div className="adm-field adm-field-full">
                  <label className="adm-label">Note (optional)</label>
                  <input className="adm-input" value={blkForm.note} placeholder="e.g. Family visit" onChange={e=>setBlkForm(s=>({...s,note:e.target.value}))}/>
                </div>
              </div>
              <button className="adm-btn adm-btn-yellow" style={{marginTop:'1rem'}} disabled={busy||!allUnits.length} type="submit">Block Dates</button>
            </form>
          </div>
        </div>
      )}
    </>
  );

  const importedReviews = useMemo(() => reviews.filter((r) => r.autoSynced), [reviews]);
  const allImportedOnLanding =
    importedReviews.length > 0 && importedReviews.every((r) => r.showOnLanding);
  const someImportedOnLanding = importedReviews.some((r) => r.showOnLanding);

  useEffect(() => {
    const el = bulkImportedLandingRef.current;
    if (!el) return;
    el.indeterminate = someImportedOnLanding && !allImportedOnLanding;
  }, [someImportedOnLanding, allImportedOnLanding]);

  /* ─── Reviews ─── */
  const [revForm, setRevForm] = useState({ platform:'AIRBNB', rating:5, guestDisplayName:'', title:'', body:'', pinnedOrder:'6', showOnLanding:true, externalId:'' });
  const [editRev, setEditRev] = useState<string|null>(null);
  const [editPatch, setEditPatch] = useState<{showOnLanding:boolean;pinnedOrder:string}>({showOnLanding:true,pinnedOrder:'6'});

  const TabReviews = (
    <>
      <div className="adm-card" style={{ marginBottom: '1.25rem', borderLeft: '4px solid #b8983c' }}>
        <div className="adm-card-header">
          <h2 className="adm-card-title">How guest reviews get here</h2>
        </div>
        <div className="adm-card-body" style={{ fontSize: '0.875rem', lineHeight: 1.58, color: '#374151' }}>
          <p style={{ marginTop: 0, color: '#4B5563' }}>
            Use <strong>Sync reviews now</strong> to refresh short, high-scoring snippets from Google Maps and Airbnb on your public site.
            Reviews you add by hand below are never removed by that sync.
          </p>
          <ul style={{ margin: '0 0 0.75rem 1rem', padding: 0, color: '#4B5563' }}>
            <li style={{ marginBottom: '0.45rem' }}>
              <strong>Google Maps</strong> — Save each property&apos;s Google map listing ID under{' '}
              <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" style={{ verticalAlign: 'baseline' }} onClick={() => setTab('properties')}>
                Properties &amp; Units
              </button>
              . If quotes stay empty, confirm Google access is enabled on your booking server.
            </li>
            <li>
              <strong>Airbnb</strong> — Add each stay&apos;s public listing link under{' '}
              <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" style={{ verticalAlign: 'baseline' }} onClick={() => { setTab('cms'); setCmsSubTab('listings'); }}>Stay listings</button>{' '}
              (draft or published). Airbnb text imports best when your booking server is set up for Airbnb review import.
            </li>
          </ul>
          <p style={{ margin: '0.75rem 0 0', fontSize: '0.8rem', color: '#6B7280', lineHeight: 1.55 }}>
            If imports still fail, whoever runs your booking server should check Google and Airbnb import settings there.
          </p>
        </div>
      </div>

      <div className="adm-card" style={{ marginBottom: '1.25rem' }}>
        <div className="adm-card-header"><h2 className="adm-card-title">Pull Google &amp; Airbnb reviews</h2></div>
        <div className="adm-card-body" style={{ fontSize: '0.84rem', lineHeight: 1.55, color: '#4B5563' }}>
          <p style={{ marginTop: 0 }}>
            Only about <strong>4★+</strong> excerpts are shown on the public homepage (up to roughly 96). Each sync replaces earlier imported quotes; your own reviews below stay as you wrote them.
          </p>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: '0.75rem 1.25rem',
              marginTop: '0.75rem',
            }}
          >
            <button type="button" className="adm-btn adm-btn-primary" disabled={reviewSyncBusy || busy} onClick={() => void syncLandingReviewsExternal()}>
              {reviewSyncBusy ? 'Pulling reviews…' : 'Sync reviews now'}
            </button>
            <span style={{ fontSize: '0.84rem', color: '#6B7280' }}>
              Last import: <strong style={{ color: '#374151' }}>{fmtReviewSyncAt(reviewsMeta.lastExternalReviewsSyncAt)}</strong>
            </span>
            <label className="adm-toggle-row" style={{ margin: 0, gap: '0.5rem' }}>
              <input
                ref={bulkImportedLandingRef}
                type="checkbox"
                checked={allImportedOnLanding}
                disabled={busy || reviewSyncBusy || importedReviews.length === 0}
                onChange={async (e) => {
                  const on = e.target.checked;
                  setBusy(true);
                  const r = await apiFetch<{ updated?: number }>(`${base}/cms/reviews/auto-synced-landing`, {
                    method: 'PATCH',
                    body: JSON.stringify({ showOnLanding: on }),
                  });
                  setBusy(false);
                  if (!r) return;
                  await loadRev();
                  notify(
                    on ? 'Imported reviews will show on the homepage.' : 'Imported reviews are hidden from the homepage.',
                    true,
                  );
                }}
              />
              Show imported reviews on homepage
            </label>
          </div>
          {importedReviews.length === 0 ? (
            <p style={{ margin: '0.75rem 0 0', fontSize: '0.8rem', color: '#9CA3AF' }}>
              Run <strong>Sync reviews now</strong> first to turn on the homepage toggle for imported quotes.
            </p>
          ) : null}
        </div>
      </div>
      <div className="adm-card" style={{marginBottom:'1.5rem'}}>
        <div className="adm-card-header">
          <h2 className="adm-card-title">Reviews ({reviews.filter(r=>r.showOnLanding).length} on public site)</h2>
        </div>
        <div className="adm-card-body" style={{display:'flex',flexDirection:'column',gap:'0.75rem'}}>
          {reviews.length===0 && <div className="adm-empty"><StarI size={28}/>No reviews yet.</div>}
          {reviews.map(r=>(
            <div key={r.id} className="adm-review-item">
              {editRev===r.id ? (
                <div style={{display:'flex',flexDirection:'column',gap:'0.5rem'}}>
                  <div className="adm-form-grid">
                    <div className="adm-field">
                      <label className="adm-label">Pinned Order</label>
                      <input className="adm-input" type="number" value={editPatch.pinnedOrder} onChange={e=>setEditPatch(s=>({...s,pinnedOrder:e.target.value}))}/>
                    </div>
                    <div className="adm-field" style={{justifyContent:'flex-end'}}>
                      <label className="adm-toggle-row" style={{marginTop:'1.5rem'}}>
                        <input type="checkbox" checked={editPatch.showOnLanding} onChange={e=>setEditPatch(s=>({...s,showOnLanding:e.target.checked}))}/>
                        Show on landing page
                      </label>
                    </div>
                  </div>
                  <div style={{display:'flex',gap:'0.5rem'}}>
                    <button className="adm-btn adm-btn-primary adm-btn-sm" type="button" onClick={async()=>{
                      await apiFetch(`${base}/cms/reviews/${r.id}`,{method:'PATCH',body:JSON.stringify({showOnLanding:editPatch.showOnLanding,pinnedOrder:parseInt(editPatch.pinnedOrder,10)||1000})});
                      setEditRev(null); await loadRev(); notify('Review updated.');
                    }}>Save</button>
                    <button className="adm-btn adm-btn-ghost adm-btn-sm" type="button" onClick={()=>setEditRev(null)}>Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="adm-review-row">
                  <div className="adm-review-meta">
                    <GuestReviewPlatformBadge platform={r.platform} size="sm" />
                    <span className="adm-review-stars">{'★'.repeat(r.rating)}{'☆'.repeat(Math.max(0,r.ratingMax-r.rating))}</span>
                    {r.guestDisplayName&&<strong style={{fontSize:'0.875rem'}}>{r.guestDisplayName}</strong>}
                    {!r.showOnLanding && <span className="adm-badge adm-badge-yellow">Hidden</span>}
                    {r.autoSynced ? (
                      <span className="adm-badge adm-badge-gray">Imported</span>
                    ) : null}
                    <span className="adm-badge adm-badge-gray">pin {r.pinnedOrder}</span>
                  </div>
                  <div style={{display:'flex',gap:'0.5rem'}}>
                    <button className="adm-btn adm-btn-ghost adm-btn-sm" type="button" onClick={()=>{setEditRev(r.id);setEditPatch({showOnLanding:r.showOnLanding,pinnedOrder:String(r.pinnedOrder)});}}>Edit</button>
                    <button className="adm-btn adm-btn-danger adm-btn-sm" type="button" onClick={async()=>{
                      if(!confirm('Remove review?')) return;
                      await apiFetch(`${base}/cms/reviews/${r.id}`,{method:'DELETE'});
                      await loadRev(); notify('Removed.');
                    }}>Remove</button>
                  </div>
                </div>
              )}
              {editRev!==r.id&&<>{r.title&&<p style={{margin:0,fontWeight:600,fontSize:'0.875rem'}}>{r.title}</p>}<p className="adm-review-body">{r.body.slice(0,280)}{r.body.length>280?'…':''}</p></>}
            </div>
          ))}
        </div>
      </div>
      <div className="adm-card">
        <div className="adm-card-header"><h2 className="adm-card-title">Add Review</h2></div>
        <div className="adm-card-body">
          <form onSubmit={async e=>{
            e.preventDefault(); setBusy(true);
            const r = await apiFetch(`${base}/cms/reviews`,{method:'POST',body:JSON.stringify({...revForm,rating:Number(revForm.rating),ratingMax:5,pinnedOrder:parseInt(revForm.pinnedOrder,10)||1000,guestDisplayName:revForm.guestDisplayName||undefined,title:revForm.title||undefined,externalId:revForm.externalId||undefined})});
            setBusy(false); if(!r) return;
            setRevForm(s=>({...s,body:'',title:'',guestDisplayName:'',externalId:''}));
            await loadRev(); notify('Review saved.');
          }}>
            <div className="adm-form-grid">
              <div className="adm-field"><label className="adm-label">Platform</label><select className="adm-select" value={revForm.platform} onChange={e=>setRevForm(s=>({...s,platform:e.target.value}))}>{PLATFORMS.map(p=><option key={p} value={p}>{PLT_LABEL[p]}</option>)}</select></div>
              <div className="adm-field"><label className="adm-label">Rating (/ 5)</label><input className="adm-input" type="number" min={1} max={5} value={revForm.rating} onChange={e=>setRevForm(s=>({...s,rating:Number(e.target.value)}))}/></div>
              <div className="adm-field"><label className="adm-label">Guest Name</label><input className="adm-input" value={revForm.guestDisplayName} placeholder="Guest display name" onChange={e=>setRevForm(s=>({...s,guestDisplayName:e.target.value}))}/></div>
              <div className="adm-field"><label className="adm-label">Title (optional)</label><input className="adm-input" value={revForm.title} onChange={e=>setRevForm(s=>({...s,title:e.target.value}))}/></div>
              <div className="adm-field adm-field-full"><label className="adm-label">Review Text</label><textarea className="adm-textarea" required minLength={10} rows={3} value={revForm.body} onChange={e=>setRevForm(s=>({...s,body:e.target.value}))}/></div>
              <div className="adm-field"><label className="adm-label">Pinned Order (1=top)</label><input className="adm-input" type="number" min={0} value={revForm.pinnedOrder} onChange={e=>setRevForm(s=>({...s,pinnedOrder:e.target.value}))}/></div>
              <div className="adm-field"><label className="adm-label">External ID (optional)</label><input className="adm-input" value={revForm.externalId} placeholder="Airbnb review ID…" onChange={e=>setRevForm(s=>({...s,externalId:e.target.value}))}/></div>
              <div className="adm-field adm-field-full"><label className="adm-toggle-row"><input type="checkbox" checked={revForm.showOnLanding} onChange={e=>setRevForm(s=>({...s,showOnLanding:e.target.checked}))}/>Show on landing page</label></div>
            </div>
            <button className="adm-btn adm-btn-primary" style={{marginTop:'1rem'}} disabled={busy} type="submit">Save Review</button>
          </form>
        </div>
      </div>
    </>
  );

  /* ─── CMS ─── */
  const [cmsSubTab, setCmsSubTab] = useState<'sections' | 'gallery' | 'offers' | 'listings' | 'site'>(
    'sections',
  );
  const [secForm, setSecForm] = useState({key:'',title:'',bodyMarkdown:'',published:true});
  const [editSec, setEditSec] = useState<string|null>(null);
  const [editSecPatch, setEditSecPatch] = useState({title:'',bodyMarkdown:'',published:true});
  const [mediaForm, setMediaForm] = useState({
    key: '',
    publicUrl: '',
    alt: '',
    galleryCategory: 'room' as GalleryCategoryId,
    linkedRentableUnitIds: [] as string[],
  });
  const [editMediaId, setEditMediaId] = useState<string | null>(null);
  const [editMediaDraft, setEditMediaDraft] = useState({
    publicUrl: '',
    alt: '',
    galleryCategory: '' as GalleryCategoryId | '',
    linkedRentableUnitIds: [] as string[],
  });
  const [galleryLayout, setGalleryLayout] = useState<'tiles' | 'list'>('tiles');
  const [galleryBulkSelected, setGalleryBulkSelected] = useState<string[]>([]);
  const [bulkGalleryCategory, setBulkGalleryCategory] = useState<GalleryCategoryId>('room');
  const [bulkGalleryAlt, setBulkGalleryAlt] = useState('');
  const [editOffer, setEditOffer] = useState<string|null>(null);
  const [editOfferPatch, setEditOfferPatch] = useState({
    code: '',
    label: '',
    detailMarkdown: '',
    validFrom: '',
    validTo: '',
    showOnHomeTicker: true,
    sortOrder: '0',
    published: true,
    rentableUnitId: '',
  });
  const [offerForm, setOfferForm] = useState({
    code: '',
    label: '',
    detailMarkdown: '',
    validFrom: '',
    validTo: '',
    showOnHomeTicker: true,
    sortOrder: '0',
    published: true,
    rentableUnitId: '',
  });

  const optionalInt = (s: string) => {
    const t = s.trim();
    if (!t) return null;
    const n = parseInt(t, 10);
    return Number.isFinite(n) ? n : null;
  };

  const TabCms = (
    <>
      <div style={{display:'flex',gap:'0.5rem',marginBottom:'1.25rem',flexWrap:'wrap'}}>
        {([
          ['sections','Text sections'],
          ['gallery','Gallery'],
          ['listings','Stay listings'],
          ['site','Homepage layout'],
          ['offers','Offers'],
        ] as const).map(([k,l])=>(
          <button key={k} className={`adm-btn ${cmsSubTab===k?'adm-btn-primary':'adm-btn-ghost'}`} onClick={()=>setCmsSubTab(k)} type="button">{l}</button>
        ))}
      </div>

      {cmsSubTab==='site' && (
        <div className="adm-card" style={{marginBottom:'1.25rem'}}>
          <div className="adm-card-header"><h2 className="adm-card-title">Public homepage layout</h2></div>
          <div className="adm-card-body">
            <p style={{fontSize:'0.84rem',color:'#6B7280',marginTop:0,lineHeight:1.55}}>
              <strong>Listing grid</strong> suits several properties, each stay as its own card.{' '}
              <strong>Three-SKU layout</strong> suits one compound with Full Farm, 1BHK, and 2BHK availability.
            </p>
            <div className="adm-field adm-field-full">
              <label className="adm-label">Layout</label>
              <select className="adm-select" value={homepageKind} onChange={(e)=>setHomepageKind(e.target.value as 'LISTING_GRID'|'MATRIX_THREE_SKU')}>
                <option value="LISTING_GRID">Listing grid (multi-property)</option>
                <option value="MATRIX_THREE_SKU">Three-SKU (single compound)</option>
              </select>
            </div>
            <div className="adm-alert adm-alert-info" style={{ fontSize: '0.84rem', lineHeight: 1.55 }}>
              Homepage quotes use the Google map ID saved on each property and the Airbnb links on your stays. Open{' '}
              <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" style={{ verticalAlign: 'baseline' }} onClick={() => setTab('reviews')}>
                Guest Reviews
              </button>{' '}
              and run <strong>Sync reviews now</strong>.
            </div>
            <button className="adm-btn adm-btn-primary" type="button" disabled={busy} onClick={async () => {
              setBusy(true);
              const r = await apiFetch<{ ok?: boolean }>(`${base}/cms/site-settings`, {
                method: 'PATCH',
                body: JSON.stringify({ homepageKind }),
              });
              setBusy(false);
              if (!r) return;
              notify('Homepage layout saved.');
            }}>Save layout</button>
          </div>
        </div>
      )}

      {cmsSubTab==='listings' && (
        <>
          <div className="adm-alert adm-alert-info" style={{ marginBottom: '1.25rem', fontSize: '0.84rem', lineHeight: 1.55 }}>
            Published listings go live on your public site when you save. Keep Airbnb links current for “View on Airbnb” and for guest quotes. Calendar links stay under <strong>Host &amp; Airbnb</strong>.
          </div>
          {unitBundles.length===0 ? <div className="adm-empty"><HomeI size={28}/>No units found. Add properties &amp; units first.</div> : null}
          {unitBundles.map((row)=>{
            const isOpen = listingEditUnitId===row.unit.id && listingDraft;
            return (
              <div key={row.unit.id} className="adm-card" style={{marginBottom:'1.25rem'}}>
                <div className="adm-card-header" style={{alignItems:'center'}}>
                  <div>
                    <h2 className="adm-card-title" style={{margin:0}}>{row.unit.name}</h2>
                    <span className="adm-badge adm-badge-gray" style={{marginTop:'0.35rem'}}>{row.propertyName} · {row.unit.slug}</span>
                    {row.listingProfile?.published ? (
                      <span className="adm-badge adm-badge-green" style={{marginLeft:'0.35rem'}}>Published</span>
                    ) : (
                      <span className="adm-badge adm-badge-yellow" style={{marginLeft:'0.35rem'}}>Draft / hidden</span>
                    )}
                  </div>
                  <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" onClick={()=>{
                    if (isOpen) {
                      setListingEditUnitId(null);
                      setListingDraft(null);
                    } else {
                      setListingEditUnitId(row.unit.id);
                      setListingDraft(listingDraftFromRow(row));
                    }
                  }}>{isOpen ? 'Close' : 'Edit'}</button>
                </div>
                {!isOpen ? (
                  <div style={{ padding: '0 1.5rem 1rem' }}>
                    {(() => {
                      const gal = stayGalleryUrlsFromUnknown(row.listingProfile?.galleryImageUrls);
                      return gal.length ? (
                        <div>
                          <p style={{ fontSize: '0.78rem', fontWeight: 600, color: '#374151', margin: '0 0 0.4rem' }}>
                            Stay gallery <span style={{ fontWeight: 500, color: '#6B7280' }}>({gal.length}/24)</span>
                          </p>
                          <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap', alignItems: 'center' }}>
                            {gal.slice(0, 10).map((url) => (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img
                                key={url}
                                src={url}
                                alt=""
                                style={{
                                  width: 52,
                                  height: 40,
                                  objectFit: 'cover',
                                  borderRadius: 6,
                                  border: '1px solid #E5E7EB',
                                }}
                              />
                            ))}
                            {gal.length > 10 ? (
                              <span style={{ fontSize: '0.75rem', color: '#6B7280' }}>+{gal.length - 10} more</span>
                            ) : null}
                          </div>
                          <button
                            type="button"
                            className="adm-btn adm-btn-ghost adm-btn-sm"
                            style={{ marginTop: '0.45rem' }}
                            onClick={() => {
                              setListingEditUnitId(row.unit.id);
                              setListingDraft(listingDraftFromRow(row));
                            }}
                          >
                            Edit listing &amp; gallery
                          </button>
                        </div>
                      ) : (
                        <p style={{ fontSize: '0.78rem', color: '#9CA3AF', margin: 0, lineHeight: 1.45 }}>
                          No stay-detail photos yet. Use <strong>Edit</strong> to paste URLs, or <strong>Host &amp; Airbnb → Pull photos</strong>{' '}
                          to import from Airbnb.
                        </p>
                      );
                    })()}
                  </div>
                ) : null}
                {isOpen && listingDraft ? (
                  <div className="adm-card-body" style={{display:'flex',flexDirection:'column',gap:'0.85rem'}}>
                    <label className="adm-toggle-row">
                      <input type="checkbox" checked={listingDraft.published} onChange={(e)=>setListingDraft((d)=>d ? {...d,published:e.target.checked}: d)}/>
                      Published on marketing site
                    </label>
                    <div className="adm-form-grid">
                      <div className="adm-field"><label className="adm-label">Sort order</label><input className="adm-input" value={listingDraft.sortOrder} onChange={(e)=>setListingDraft((d)=>d?{...d,sortOrder:e.target.value}:d)}/></div>
                      <div className="adm-field adm-field-full">
                        <label className="adm-label">Matrix role (three-SKU mode)</label>
                        <select className="adm-select" value={listingDraft.matrixRole} onChange={(e)=>setListingDraft((d)=>d?{...d,matrixRole:e.target.value}:d)}>
                          {MATRIX_ROLE_OPTS.map((r)=><option key={r} value={r}>{r}</option>)}
                        </select>
                      </div>
                      <div className="adm-field adm-field-full"><label className="adm-label">Card title</label><input className="adm-input" value={listingDraft.cardTitle} onChange={(e)=>setListingDraft((d)=>d?{...d,cardTitle:e.target.value}:d)}/></div>
                      <div className="adm-field adm-field-full"><label className="adm-label">Card subtitle</label><textarea className="adm-textarea" rows={2} value={listingDraft.cardShort} onChange={(e)=>setListingDraft((d)=>d?{...d,cardShort:e.target.value}:d)}/></div>
                      <div className="adm-field adm-field-full"><label className="adm-label">Best for (one per line)</label><textarea className="adm-textarea" rows={3} value={listingDraft.bestForText} onChange={(e)=>setListingDraft((d)=>d?{...d,bestForText:e.target.value}:d)}/></div>
                      <div className="adm-field adm-field-full"><label className="adm-label">Detail page copy (markdown)</label><textarea className="adm-textarea" rows={8} value={listingDraft.descriptionMarkdown} onChange={(e)=>setListingDraft((d)=>d?{...d,descriptionMarkdown:e.target.value}:d)}/></div>
                      <div className="adm-field adm-field-full"><label className="adm-label">Highlights (one per line)</label><textarea className="adm-textarea" rows={4} value={listingDraft.highlightsText} onChange={(e)=>setListingDraft((d)=>d?{...d,highlightsText:e.target.value}:d)}/></div>
                      <div className="adm-field adm-field-full"><label className="adm-label">Amenities (one per line)</label><textarea className="adm-textarea" rows={4} value={listingDraft.amenitiesText} onChange={(e)=>setListingDraft((d)=>d?{...d,amenitiesText:e.target.value}:d)}/></div>
                      <div className="adm-field adm-field-full"><label className="adm-label">CTA button label</label><input className="adm-input" value={listingDraft.ctaLabel} onChange={(e)=>setListingDraft((d)=>d?{...d,ctaLabel:e.target.value}:d)} placeholder="e.g. Book 1BHK Villa"/></div>
                    </div>
                    <div className="adm-form-grid">
                      {(['weekday','friday','saturday','sunday','longWeekend'] as const).map((k)=>(
                        <div key={k} className="adm-field"><label className="adm-label">{k} (INR / night)</label><input className="adm-input" value={listingDraft[k]} onChange={(e)=>setListingDraft((d)=>d?{...d,[k]:e.target.value}:d)} placeholder="optional"/></div>
                      ))}
                    </div>
                    <div className="adm-form-grid">
                      <div className="adm-field"><label className="adm-label">Guests hint</label><input className="adm-input" value={listingDraft.guestsHint} onChange={(e)=>setListingDraft((d)=>d?{...d,guestsHint:e.target.value}:d)} placeholder="e.g. 6"/></div>
                      <div className="adm-field"><label className="adm-label">Bedrooms hint</label><input className="adm-input" value={listingDraft.bedroomsHint} onChange={(e)=>setListingDraft((d)=>d?{...d,bedroomsHint:e.target.value}:d)} placeholder="e.g. 2"/></div>
                      <div className="adm-field adm-field-full"><label className="adm-label">Extra guest (₹ per person / night)</label><input className="adm-input" value={listingDraft.extraGuest} onChange={(e)=>setListingDraft((d)=>d?{...d,extraGuest:e.target.value}:d)} placeholder="Optional · shown on Check Your Dates"/></div>
                    </div>
                    <div className="adm-form-grid">
                      <div className="adm-field adm-field-full"><label className="adm-label">SEO title</label><input className="adm-input" value={listingDraft.seoTitle} onChange={(e)=>setListingDraft((d)=>d?{...d,seoTitle:e.target.value}:d)}/></div>
                      <div className="adm-field adm-field-full"><label className="adm-label">SEO description</label><textarea className="adm-textarea" rows={2} value={listingDraft.seoDescription} onChange={(e)=>setListingDraft((d)=>d?{...d,seoDescription:e.target.value}:d)}/></div>
                      <div className="adm-field adm-field-full">
                        <label className="adm-label">Detail hero image URL</label>
                        <input className="adm-input" value={listingDraft.detailHeroUrl} onChange={(e)=>setListingDraft((d)=>d?{...d,detailHeroUrl:e.target.value}:d)} placeholder="https://… or /photo.jpg"/>
                        {listingDraft.detailHeroUrl.trim() ? (
                          <div style={{marginTop:'0.5rem',maxWidth:280,borderRadius:8,overflow:'hidden',border:'1px solid #E5E7EB'}}>
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img
                              src={resolveMarketingImageSrcForPreview(listingDraft.detailHeroUrl.trim())}
                              alt=""
                              style={{ width: '100%', display: 'block', maxHeight: 140, objectFit: 'cover' }}
                            />
                          </div>
                        ):null}
                      </div>
                    </div>
                    <StayGalleryCollapsible
                      rows={listingDraft.galleryRows}
                      onRowsChange={(next) => setListingDraft((d) => (d ? { ...d, galleryRows: next } : d))}
                    />

                    <div style={{display:'flex',gap:'0.5rem',flexWrap:'wrap'}}>
                      <button type="button" className="adm-btn adm-btn-primary" disabled={busy} onClick={async()=>{
                        if(!listingDraft) return;
                        const bf = listingDraft.bestForText.split('\n').map((l)=>l.trim()).filter(Boolean);
                        const hi = listingDraft.highlightsText.split('\n').map((l)=>l.trim()).filter(Boolean);
                        const am = listingDraft.amenitiesText.split('\n').map((l)=>l.trim()).filter(Boolean);
                        const sortOrder = parseInt(listingDraft.sortOrder,10);
                        setBusy(true);
                        const r = await apiFetch(`${base}/rentable-units/${row.unit.id}/listing-profile`,{method:'PUT',body:JSON.stringify({
                          published:listingDraft.published,
                          sortOrder:Number.isFinite(sortOrder)?sortOrder:0,
                          matrixRole:listingDraft.matrixRole,
                          cardTitle:listingDraft.cardTitle.trim(),
                          cardShort:listingDraft.cardShort.trim(),
                          bestFor:bf,
                          descriptionMarkdown:listingDraft.descriptionMarkdown.trim(),
                          highlights:hi,
                          amenities:am,
                          ctaLabel:listingDraft.ctaLabel.trim()||null,
                          weekdayPriceMinor:optionalInt(listingDraft.weekday),
                          fridayPriceMinor:optionalInt(listingDraft.friday),
                          saturdayPriceMinor:optionalInt(listingDraft.saturday),
                          sundayPriceMinor:optionalInt(listingDraft.sunday),
                          longWeekendPriceMinor:optionalInt(listingDraft.longWeekend),
                          extraGuestPriceMinor:optionalInt(listingDraft.extraGuest),
                          guestsHint:optionalInt(listingDraft.guestsHint),
                          bedroomsHint:optionalInt(listingDraft.bedroomsHint),
                          seoTitle:listingDraft.seoTitle.trim()||null,
                          seoDescription:listingDraft.seoDescription.trim()||null,
                          detailHeroUrl:listingDraft.detailHeroUrl.trim()||null,
                          airbnbProfileLabel:listingDraft.airbnbProfileLabel.trim()||null,
                          airbnbListingUrl:listingDraft.airbnbListingUrl.trim()||null,
                          galleryImageUrls:listingDraft.galleryRows
                            .map((r)=>{
                              const url = r.url.trim();
                              if (!url) return null;
                              if (r.categoryId){
                                const cat = galleryCategoryToPrisma(r.categoryId);
                                return cat ? { url, category: cat } : url;
                              }
                              return url;
                            })
                            .filter((x)=>x!==null).slice(0,MAX_STAY_GALLERY_URLS),
                        })});
                        setBusy(false);
                        if(!r) return;
                        notify('Stay listing saved.');
                        setListingEditUnitId(null);
                        setListingDraft(null);
                        await loadUnitListings();
                      }}>Save stay listing</button>
                      <button type="button" className="adm-btn adm-btn-ghost" onClick={()=>{setListingEditUnitId(null);setListingDraft(null);}}>Cancel</button>
                    </div>
                  </div>
                ):null}
              </div>
            );
          })}
        </>
      )}

      {cmsSubTab==='sections' && (
        <>
          <details className="adm-card" style={{marginBottom:'1.25rem'}}>
            <summary style={{cursor:'pointer',padding:'1rem 1.5rem',fontWeight:600,color:'#1a1a2e'}}>Section keys (public site)</summary>
            <div className="adm-card-body" style={{paddingTop:0}}>
              <p style={{fontSize:'0.84rem',color:'#6B7280',lineHeight:1.55,marginTop:0}}>
                Published text replaces built-in defaults. Use Markdown for long prose. Some sections expect JSON arrays in the body—follow the shape your template uses (titles, FAQs, and similar blocks).
              </p>
              <p style={{fontSize:'0.78rem',color:'#6B7280',wordBreak:'break-all',marginBottom:'0.35rem'}}>
                Keys: {[...new Set(Object.values(SECTION_KEY) as string[])].sort().join(', ')}
              </p>
              <p style={{fontSize:'0.78rem',color:'#6B7280',margin:0}}>
                The home hero image uses the media key <code>{MEDIA_KEY.heroCover}</code>. The main photo gallery on the public site comes from each published stay&apos;s gallery URLs in Stay listings—not from this media list alone.
              </p>
            </div>
          </details>
          <div className="adm-card" style={{marginBottom:'1.5rem'}}>
            <div className="adm-card-header"><h2 className="adm-card-title">Site Text Sections ({sections.length})</h2></div>
            {sections.length===0
              ? <div className="adm-empty"><EditI size={28}/>No custom sections yet.</div>
              : sections.map(s=>(
                  <div key={s.id} style={{borderBottom:'1px solid #F3F4F6',padding:'1rem 1.5rem'}}>
                    {editSec===s.key ? (
                      <div style={{display:'flex',flexDirection:'column',gap:'0.75rem'}}>
                        <input className="adm-input" value={editSecPatch.title} onChange={e=>setEditSecPatch(x=>({...x,title:e.target.value}))} placeholder="Title"/>
                        <textarea className="adm-textarea" rows={5} value={editSecPatch.bodyMarkdown} onChange={e=>setEditSecPatch(x=>({...x,bodyMarkdown:e.target.value}))}/>
                        <label className="adm-toggle-row"><input type="checkbox" checked={editSecPatch.published} onChange={e=>setEditSecPatch(x=>({...x,published:e.target.checked}))}/>Published</label>
                        <div style={{display:'flex',gap:'0.5rem'}}>
                          <button className="adm-btn adm-btn-primary adm-btn-sm" type="button" onClick={async()=>{
                            await apiFetch(`${base}/cms/sections/${encodeURIComponent(s.key)}`,{method:'PATCH',body:JSON.stringify(editSecPatch)});
                            setEditSec(null); await loadCms(); notify('Section saved.');
                          }}>Save</button>
                          <button className="adm-btn adm-btn-ghost adm-btn-sm" type="button" onClick={()=>setEditSec(null)}>Cancel</button>
                        </div>
                      </div>
                    ) : (
                      <div style={{display:'flex',flexWrap:'wrap',alignItems:'flex-start',gap:'0.65rem'}}>
                        <div style={{flex:'1 1 240px',minWidth:0}}>
                          <strong>{s.title}</strong>
                          <span className="adm-badge adm-badge-gray" style={{marginLeft:'0.5rem'}}>{s.key}</span>
                          {!s.published&&<span className="adm-badge adm-badge-yellow" style={{marginLeft:'0.35rem'}}>Draft</span>}
                          <p style={{margin:'0.35rem 0 0',fontSize:'0.84rem',color:'#6B7280'}}>{s.bodyMarkdown.slice(0,120)}{s.bodyMarkdown.length>120?'…':''}</p>
                        </div>
                        <button className="adm-btn adm-btn-ghost adm-btn-sm" type="button" onClick={()=>{setEditSec(s.key);setEditSecPatch({title:s.title,bodyMarkdown:s.bodyMarkdown,published:s.published});}}>Edit</button>
                      </div>
                    )}
                  </div>
                ))}
          </div>
          <div className="adm-card">
            <div className="adm-card-header"><h2 className="adm-card-title">Add Section</h2></div>
            <div className="adm-card-body">
              <form onSubmit={async e=>{
                e.preventDefault(); setBusy(true);
                const r = await apiFetch(`${base}/cms/sections`,{method:'POST',body:JSON.stringify({...secForm,sortOrder:sections.length})});
                setBusy(false); if(!r) return;
                setSecForm({key:'',title:'',bodyMarkdown:'',published:true}); await loadCms(); notify('Section created.');
              }}>
                <div className="adm-form-grid">
                  <div className="adm-field"><label className="adm-label">Key (slug)</label><input className="adm-input" required pattern="[a-z0-9-]+" placeholder="e.g. landing-about" value={secForm.key} onChange={e=>setSecForm(s=>({...s,key:e.target.value}))}/></div>
                  <div className="adm-field"><label className="adm-label">Title</label><input className="adm-input" required placeholder="Section title" value={secForm.title} onChange={e=>setSecForm(s=>({...s,title:e.target.value}))}/></div>
                  <div className="adm-field adm-field-full"><label className="adm-label">Body (Markdown)</label><textarea className="adm-textarea" required rows={5} value={secForm.bodyMarkdown} onChange={e=>setSecForm(s=>({...s,bodyMarkdown:e.target.value}))}/></div>
                  <div className="adm-field adm-field-full"><label className="adm-toggle-row"><input type="checkbox" checked={secForm.published} onChange={e=>setSecForm(s=>({...s,published:e.target.checked}))}/>Publish immediately</label></div>
                </div>
                <button className="adm-btn adm-btn-primary" style={{marginTop:'1rem'}} disabled={busy} type="submit">Add Section</button>
              </form>
            </div>
          </div>
        </>
      )}

      {cmsSubTab==='gallery' && (
        <>
          <div className="adm-card" style={{ marginBottom: '1rem' }}>
            <div className="adm-card-body" style={{ display: 'flex', flexWrap: 'wrap', gap: '0.85rem', alignItems: 'center' }}>
              <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap', alignItems: 'center' }}>
                <span style={{ fontSize: '0.78rem', fontWeight: 700, letterSpacing: '0.06em', color: '#57534e' }}>VIEW</span>
                <button
                  type="button"
                  className={`adm-btn adm-btn-sm ${galleryLayout === 'tiles' ? 'adm-btn-primary' : 'adm-btn-ghost'}`}
                  onClick={() => setGalleryLayout('tiles')}
                >
                  Tiles
                </button>
                <button
                  type="button"
                  className={`adm-btn adm-btn-sm ${galleryLayout === 'list' ? 'adm-btn-primary' : 'adm-btn-ghost'}`}
                  onClick={() => setGalleryLayout('list')}
                >
                  List
                </button>
              </div>
              <div style={{ width: '1px', height: 28, background: '#E7E5E4' }} aria-hidden />
              <span style={{ fontSize: '0.84rem', color: '#44403c' }}>
                Selected:{' '}
                <strong>{galleryBulkSelected.length}</strong> / {media.length}
              </span>
              <button
                type="button"
                className="adm-btn adm-btn-ghost adm-btn-sm"
                disabled={!media.length}
                onClick={() => setGalleryBulkSelected(media.map((x) => x.id))}
              >
                Select all
              </button>
              <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" disabled={!galleryBulkSelected.length} onClick={() => setGalleryBulkSelected([])}>
                Clear selection
              </button>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
                <select
                  className="adm-select"
                  style={{ minWidth: 140 }}
                  value={bulkGalleryCategory}
                  onChange={(e) => setBulkGalleryCategory(e.target.value as GalleryCategoryId)}
                >
                  {GALLERY_CATEGORY_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="adm-btn adm-btn-primary adm-btn-sm"
                  disabled={busy || galleryBulkSelected.length === 0}
                  onClick={async () => {
                    if (!galleryBulkSelected.length) return;
                    setBusy(true);
                    try {
                      for (const id of galleryBulkSelected) {
                        const row = media.find((x) => x.id === id);
                        if (!row) continue;
                        const r = await apiFetch(`${base}/cms/media/${encodeURIComponent(id)}`, {
                          method: 'PATCH',
                          body: JSON.stringify({
                            galleryCategory: galleryCategoryToPrisma(bulkGalleryCategory),
                          }),
                        });
                        if (!r) break;
                      }
                      await loadCms();
                      notify(`Category applied to ${galleryBulkSelected.length} asset(s).`, true);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Apply category to selected
                </button>
              </div>
              <input
                className="adm-input"
                style={{ minWidth: 180 }}
                placeholder="Bulk alt text (optional)"
                value={bulkGalleryAlt}
                onChange={(e) => setBulkGalleryAlt(e.target.value)}
              />
              <button
                type="button"
                className="adm-btn adm-btn-ghost adm-btn-sm"
                disabled={busy || galleryBulkSelected.length === 0}
                onClick={async () => {
                  if (!galleryBulkSelected.length) return;
                  const t = bulkGalleryAlt.trim();
                  if (!t) {
                    notify('Type alt text to apply, or use Apply category without alt.', false);
                    return;
                  }
                  setBusy(true);
                  try {
                    for (const id of galleryBulkSelected) {
                      const row = media.find((x) => x.id === id);
                      if (!row) continue;
                      const r = await apiFetch(`${base}/cms/media/${encodeURIComponent(id)}`, {
                        method: 'PATCH',
                        body: JSON.stringify({
                          alt: t,
                        }),
                      });
                      if (!r) break;
                    }
                    await loadCms();
                    notify(`Alt text applied to ${galleryBulkSelected.length} asset(s).`, true);
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Apply alt to selected
              </button>
            </div>
          </div>

          {editMediaId
            ? (() => {
                const m = media.find((row) => row.id === editMediaId);
                if (!m) return null;
                return (
                  <div key={m.id} className="adm-card" style={{ marginBottom: '1.25rem' }}>
                    <div className="adm-card-header" style={{ alignItems: 'center' }}>
                      <h2 className="adm-card-title">
                        Editing <code style={{ fontSize: '0.92rem' }}>{m.key}</code>
                      </h2>
                      <button type="button" className="adm-btn adm-btn-ghost adm-btn-sm" disabled={busy} onClick={() => setEditMediaId(null)}>
                        Close
                      </button>
                    </div>
                    <div className="adm-card-body">
                      <div className="adm-form-grid">
                        <div className="adm-field">
                          <label className="adm-label">Gallery category</label>
                          <select
                            className="adm-input"
                            value={editMediaDraft.galleryCategory}
                            onChange={(e) =>
                              setEditMediaDraft((d) => ({
                                ...d,
                                galleryCategory: e.target.value as GalleryCategoryId,
                              }))
                            }
                          >
                            {GALLERY_CATEGORY_OPTIONS.map((o) => (
                              <option key={o.value} value={o.value}>
                                {o.label}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="adm-field adm-field-full">
                          <label className="adm-label">Alt text</label>
                          <input
                            className="adm-input"
                            value={editMediaDraft.alt}
                            onChange={(e) => setEditMediaDraft((d) => ({ ...d, alt: e.target.value }))}
                            placeholder="Describe the image"
                          />
                        </div>
                        <div className="adm-field adm-field-full">
                          <label className="adm-label">Public URL or path</label>
                          <input
                            className="adm-input"
                            required
                            value={editMediaDraft.publicUrl}
                            onChange={(e) => setEditMediaDraft((d) => ({ ...d, publicUrl: e.target.value }))}
                            placeholder="https://… or /marketing/hero.jpg"
                          />
                          {editMediaDraft.publicUrl.trim().match(/^(\/|https?:\/\/)/) ? (
                            <div style={{ marginTop: '0.65rem', maxWidth: 320, borderRadius: 10, overflow: 'hidden', border: '1px solid #E7E5E4' }}>
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={resolveMarketingImageSrcForPreview(editMediaDraft.publicUrl.trim())}
                                alt=""
                                style={{ width: '100%', height: 'auto', display: 'block', maxHeight: 200, objectFit: 'cover' }}
                              />
                            </div>
                          ) : null}
                        </div>
                        <div className="adm-field adm-field-full">
                          <span className="adm-label">Show on stay galleries</span>
                          <p style={{ fontSize: '0.82rem', color: '#57534e', margin: '0 0 0.5rem' }}>
                            One asset can attach to multiple stays alongside URLs saved on each stay listing.
                          </p>
                          {allUnits.length === 0 ? (
                            <span style={{ fontSize: '0.84rem', color: '#92400e' }}>Create units first.</span>
                          ) : (
                            properties.map((prop) => (
                              <div key={prop.id} style={{ marginBottom: '0.55rem' }}>
                                <div style={{ fontSize: '0.74rem', fontWeight: 600, color: '#44403c', marginBottom: '0.2rem' }}>
                                  {prop.name}
                                </div>
                                <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.35rem 1rem' }}>
                                  {prop.units.map((u) => (
                                    <label key={u.id} className="adm-toggle-row" style={{ margin: 0 }}>
                                      <input
                                        type="checkbox"
                                        checked={editMediaDraft.linkedRentableUnitIds.includes(u.id)}
                                        onChange={() =>
                                          setEditMediaDraft((d) => ({
                                            ...d,
                                            linkedRentableUnitIds: toggleRentableUnitInList(d.linkedRentableUnitIds, u.id),
                                          }))
                                        }
                                      />
                                      <span>{u.name}</span>
                                    </label>
                                  ))}
                                </div>
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                      <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.75rem' }}>
                        <button
                          className="adm-btn adm-btn-primary adm-btn-sm"
                          type="button"
                          disabled={busy}
                          onClick={async () => {
                            const publicUrl = editMediaDraft.publicUrl.trim();
                            if (!publicUrl) {
                              notify('URL or path is required.', false);
                              return;
                            }
                            setBusy(true);
                            const r = await apiFetch(`${base}/cms/media/${encodeURIComponent(m.id)}`, {
                              method: 'PATCH',
                              body: JSON.stringify({
                                publicUrl,
                                alt: editMediaDraft.alt.trim() === '' ? null : editMediaDraft.alt.trim(),
                                galleryCategory: galleryCategoryToPrisma(editMediaDraft.galleryCategory as GalleryCategoryId),
                                linkedRentableUnitIds: editMediaDraft.linkedRentableUnitIds,
                              }),
                            });
                            setBusy(false);
                            if (!r) return;
                            setEditMediaId(null);
                            await loadCms();
                            notify('Gallery asset updated.', true);
                          }}
                        >
                          Save
                        </button>
                        <button className="adm-btn adm-btn-ghost adm-btn-sm" type="button" disabled={busy} onClick={() => setEditMediaId(null)}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })()
            : null}

          <div className="adm-card" style={{ marginBottom: '1.25rem' }}>
            <div className="adm-card-header">
              <h2 className="adm-card-title">Gallery ({media.length})</h2>
            </div>
            {media.length === 0 ? (
              <div className="adm-empty" style={{ padding: '1.5rem' }}>
                <EditI size={28} />
                No images registered yet.
              </div>
            ) : galleryLayout === 'tiles' ? (
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fill,minmax(min(158px,100%), 1fr))',
                  gap: '0.75rem',
                  padding: '1rem 1.25rem',
                }}
              >
                {media.map((m) => {
                  const stays =
                    (m.linkedRentableUnitIds?.length ?? 0) === 0
                      ? '—'
                      : (m.linkedRentableUnitIds ?? []).map((id) => allUnits.find((u) => u.id === id)?.name ?? 'Unit').join(', ');
                  return (
                    <div
                      key={m.id}
                      style={{
                        border: '1px solid #e7e5e4',
                        borderRadius: 12,
                        padding: '0.5rem',
                        background: '#fff',
                      }}
                    >
                      <label className="adm-toggle-row" style={{ marginBottom: '0.35rem', fontSize: '0.75rem', color: '#57534e' }}>
                        <input
                          type="checkbox"
                          checked={galleryBulkSelected.includes(m.id)}
                          onChange={() =>
                            setGalleryBulkSelected((s) =>
                              s.includes(m.id) ? s.filter((x) => x !== m.id) : [...s, m.id],
                            )
                          }
                        />
                        Include in bulk edits
                      </label>
                      <div style={{ aspectRatio: '4/3', borderRadius: 8, overflow: 'hidden', background: '#f5f5f4', marginBottom: '0.45rem' }}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={resolveMarketingImageSrcForPreview(m.publicUrl)}
                          alt={m.alt ?? ''}
                          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                        />
                      </div>
                      <code style={{ fontSize: '0.72rem', display: 'block', wordBreak: 'break-all', marginBottom: '0.35rem', color: '#44403c' }}>
                        {m.key}
                      </code>
                      <p style={{ fontSize: '0.72rem', color: '#78716c', margin: '0 0 0.35rem', lineHeight: 1.45 }}>
                        {GALLERY_CATEGORY_OPTIONS.find((o) => o.value === galleryCategoryFromPrisma(m.galleryCategory ?? undefined))?.label ?? '—'}{' '}
                        · {m.alt ? `${m.alt.slice(0, 36)}${m.alt.length > 36 ? '…' : ''}` : 'No alt'}
                      </p>
                      <p style={{ fontSize: '0.68rem', color: '#a8a29e', margin: '0 0 0.5rem', lineHeight: 1.35 }}>
                        Stays: {stays}
                      </p>
                      <button
                        type="button"
                        className="adm-btn adm-btn-primary adm-btn-sm"
                        style={{ width: '100%' }}
                        onClick={() => {
                          setEditMediaId(m.id);
                          setEditMediaDraft({
                            publicUrl: m.publicUrl,
                            alt: m.alt ?? '',
                            galleryCategory:
                              galleryCategoryFromPrisma(m.galleryCategory ?? undefined) ?? 'other',
                            linkedRentableUnitIds: [...(m.linkedRentableUnitIds ?? [])],
                          });
                        }}
                      >
                        Edit
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <table className="adm-table">
                <thead>
                  <tr>
                    <th style={{ width: '2rem' }} />
                    <th>Thumb</th>
                    <th>Key</th>
                    <th>Category</th>
                    <th>Alt</th>
                    <th>URL</th>
                    <th>Stays</th>
                    <th style={{ width: '7rem' }}>Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {media.map((m) => (
                    <tr key={m.id}>
                      <td style={{ verticalAlign: 'middle' }}>
                        <input
                          type="checkbox"
                          checked={galleryBulkSelected.includes(m.id)}
                          onChange={() =>
                            setGalleryBulkSelected((s) => (s.includes(m.id) ? s.filter((x) => x !== m.id) : [...s, m.id]))
                          }
                          aria-label={`Select ${m.key}`}
                        />
                      </td>
                      <td style={{ width: '4.5rem' }}>
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={resolveMarketingImageSrcForPreview(m.publicUrl)}
                          alt=""
                          style={{ width: 52, height: 40, objectFit: 'cover', borderRadius: 6, border: '1px solid #E5E7EB', display: 'block' }}
                        />
                      </td>
                      <td>
                        <code style={{ fontSize: '0.8rem' }}>{m.key}</code>
                      </td>
                      <td style={{ fontSize: '0.84rem' }}>
                        {GALLERY_CATEGORY_OPTIONS.find((o) => o.value === galleryCategoryFromPrisma(m.galleryCategory ?? undefined))
                          ?.label ?? '—'}
                      </td>
                      <td style={{ fontSize: '0.84rem', maxWidth: '10rem', lineHeight: 1.35 }}>{m.alt ?? '—'}</td>
                      <td style={{ verticalAlign: 'middle' }}>
                        <a href={m.publicUrl} target="_blank" rel="noreferrer" style={{ fontSize: '0.78rem', color: 'var(--sage)', wordBreak: 'break-all' }}>
                          {m.publicUrl.slice(0, 54)}
                          {m.publicUrl.length > 54 ? '…' : ''}
                        </a>
                      </td>
                      <td style={{ fontSize: '0.78rem', color: '#44403c', maxWidth: '10rem', lineHeight: 1.35 }}>
                        {(m.linkedRentableUnitIds?.length ?? 0) === 0
                          ? '—'
                          : (m.linkedRentableUnitIds ?? []).map((id) => allUnits.find((u) => u.id === id)?.name ?? 'Unit').join(', ')}
                      </td>
                      <td style={{ verticalAlign: 'middle' }}>
                        <button
                          type="button"
                          className="adm-btn adm-btn-ghost adm-btn-sm"
                          onClick={() => {
                            setEditMediaId(m.id);
                            setEditMediaDraft({
                              publicUrl: m.publicUrl,
                              alt: m.alt ?? '',
                              galleryCategory:
                                galleryCategoryFromPrisma(m.galleryCategory ?? undefined) ?? 'other',
                              linkedRentableUnitIds: [...(m.linkedRentableUnitIds ?? [])],
                            });
                          }}
                        >
                          Edit
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="adm-card">
            <div className="adm-card-header"><h2 className="adm-card-title">Register image URL</h2></div>
            <div className="adm-card-body">
              <p style={{fontSize:'0.84rem',color:'#6B7280',marginTop:0}}>
                Use a full web address or a path starting with <code>/</code>. Choose a <strong>gallery category</strong> for home-page groupings (Room, Outdoor, Porch, View, Others). The key <code>{MEDIA_KEY.heroCover}</code> is reserved for the large home banner (no category). You can attach an image to one or more stays below so it also appears on those stay pages.
              </p>
              <form onSubmit={async e=>{
                e.preventDefault(); setBusy(true);
                const payload: Record<string, unknown> = {
                    key: mediaForm.key,
                    publicUrl: mediaForm.publicUrl.trim(),
                    alt: mediaForm.alt || undefined,
                    galleryCategory: galleryCategoryToPrisma(mediaForm.galleryCategory),
                  };
                  if (mediaForm.linkedRentableUnitIds.length > 0) {
                    payload.linkedRentableUnitIds = mediaForm.linkedRentableUnitIds;
                  }
                  const r = await apiFetch(`${base}/cms/media`, {
                  method: 'POST',
                  body: JSON.stringify(payload),
                });
                setBusy(false); if(!r) return;
                setMediaForm({ key: '', publicUrl: '', alt: '', galleryCategory: 'room', linkedRentableUnitIds: [] }); await loadCms(); notify('Media registered.');
              }}>
                <div className="adm-form-grid">
                  <div className="adm-field"><label className="adm-label">Key</label><input className="adm-input" required pattern="[a-z0-9-]+" placeholder="e.g. gallery-room-01" value={mediaForm.key} onChange={e=>setMediaForm(s=>({...s,key:e.target.value}))}/></div>
                  <div className="adm-field"><label className="adm-label">Gallery category</label><select className="adm-input" value={mediaForm.galleryCategory} onChange={e=>setMediaForm(s=>({...s,galleryCategory:e.target.value as GalleryCategoryId}))}>{GALLERY_CATEGORY_OPTIONS.map((o)=><option key={o.value} value={o.value}>{o.label}</option>)}</select></div>
                  <div className="adm-field"><label className="adm-label">Alt Text</label><input className="adm-input" placeholder="Describe the image" value={mediaForm.alt} onChange={e=>setMediaForm(s=>({...s,alt:e.target.value}))}/></div>
                  <div className="adm-field adm-field-full"><label className="adm-label">Public URL or path</label><input className="adm-input" required placeholder="https://cdn…/photo.jpg or /marketing/hero.jpg" value={mediaForm.publicUrl} onChange={e=>setMediaForm(s=>({...s,publicUrl:e.target.value}))}/></div>
                  <div className="adm-field adm-field-full">
                    <span className="adm-label">Attach to stay galleries (optional)</span>
                    {allUnits.length === 0 ? (
                      <p style={{fontSize:'0.84rem',color:'#92400E',margin:0}}>Add properties and units to enable stay links.</p>
                    ) : (
                      properties.map((prop)=>(
                        <div key={prop.id} style={{marginTop:'0.45rem'}}>
                          <div style={{fontSize:'0.74rem',fontWeight:600,color:'#44403c',marginBottom:'0.25rem'}}>{prop.name}</div>
                          <div style={{display:'flex',flexWrap:'wrap',gap:'0.35rem 1rem'}}>
                            {prop.units.map((u)=>(
                              <label key={u.id} className="adm-toggle-row" style={{margin:0}}>
                                <input
                                  type="checkbox"
                                  checked={mediaForm.linkedRentableUnitIds.includes(u.id)}
                                  onChange={()=>setMediaForm(s=>({...s,linkedRentableUnitIds:toggleRentableUnitInList(s.linkedRentableUnitIds,u.id)}))}
                                />
                                <span>{u.name}</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
                <button className="adm-btn adm-btn-primary" style={{marginTop:'1rem'}} disabled={busy} type="submit">Register</button>
              </form>
            </div>
          </div>
        </>
      )}

      {cmsSubTab==='offers' && (
        <>
          <div className="adm-card" style={{marginBottom:'1.5rem'}}>
            <div className="adm-card-header"><h2 className="adm-card-title">Offers ({offers.length})</h2></div>
            <p style={{fontSize:'0.84rem',color:'#6B7280',margin:'0 1.5rem 1rem',lineHeight:1.55}}>
              Each offer has a unique <strong>code</strong> (shown on the site). The marquee under the hero lists every published offer that is
              in its date window and has <strong>Show on home ticker</strong> on—including unit-specific lines (prefixed with the unit name).
              Unit-scoped offers also appear in the availability table and when creating a booking for that unit.
            </p>
            {offers.length===0
              ? <div className="adm-empty"><EditI size={28}/>No offers yet — add one below.</div>
              : offers.map(o=>(
                  <div key={o.id} style={{borderBottom:'1px solid #F3F4F6',padding:'1rem 1.5rem'}}>
                    {editOffer===o.id ? (
                      <div style={{display:'flex',flexDirection:'column',gap:'0.75rem'}}>
                        <div className="adm-form-grid">
                          <div className="adm-field"><label className="adm-label">Code</label><input className="adm-input" value={editOfferPatch.code} onChange={e=>setEditOfferPatch(x=>({...x,code:e.target.value}))} placeholder="e.g. MONTHU15" maxLength={48}/></div>
                          <div className="adm-field"><label className="adm-label">Sort order</label><input className="adm-input" type="number" value={editOfferPatch.sortOrder} onChange={e=>setEditOfferPatch(x=>({...x,sortOrder:e.target.value}))}/></div>
                        </div>
                        <div className="adm-field adm-field-full"><label className="adm-label">Ticker line</label><input className="adm-input" value={editOfferPatch.label} onChange={e=>setEditOfferPatch(x=>({...x,label:e.target.value}))} placeholder="Short guest-facing message" maxLength={500}/></div>
                        <div className="adm-field adm-field-full"><label className="adm-label">Details / terms (optional)</label><textarea className="adm-textarea" rows={3} value={editOfferPatch.detailMarkdown} onChange={e=>setEditOfferPatch(x=>({...x,detailMarkdown:e.target.value}))} placeholder="How to redeem, blackout notes, or internal reference"/></div>
                        <div className="adm-form-grid">
                          <div className="adm-field"><label className="adm-label">Valid from (optional)</label><input className="adm-input" type="date" value={editOfferPatch.validFrom} onChange={e=>setEditOfferPatch(x=>({...x,validFrom:e.target.value}))}/></div>
                          <div className="adm-field"><label className="adm-label">Valid through (optional)</label><input className="adm-input" type="date" value={editOfferPatch.validTo} onChange={e=>setEditOfferPatch(x=>({...x,validTo:e.target.value}))}/></div>
                        </div>
                        <label className="adm-toggle-row"><input type="checkbox" checked={editOfferPatch.published} onChange={e=>setEditOfferPatch(x=>({...x,published:e.target.checked}))}/>Published</label>
                        <label className="adm-toggle-row"><input type="checkbox" checked={editOfferPatch.showOnHomeTicker} onChange={e=>setEditOfferPatch(x=>({...x,showOnHomeTicker:e.target.checked}))}/>Show on home ticker (when in date range)</label>
                        <div className="adm-field adm-field-full">
                          <label className="adm-label">Applies to</label>
                          <select className="adm-select" value={editOfferPatch.rentableUnitId} onChange={e=>setEditOfferPatch(x=>({...x,rentableUnitId:e.target.value}))}>
                            <option value="">All units</option>
                            {allUnits.map(u=>(
                              <option key={u.id} value={u.id}>{u.propertyName} — {u.name}</option>
                            ))}
                          </select>
                        </div>
                        <div style={{display:'flex',gap:'0.5rem',flexWrap:'wrap'}}>
                          <button className="adm-btn adm-btn-primary adm-btn-sm" type="button" onClick={async()=>{
                            const sortOrder = parseInt(editOfferPatch.sortOrder,10);
                            if (Number.isNaN(sortOrder)) { notify('Sort order must be a number.',false); return; }
                            await apiFetch(`${base}/cms/offers/${encodeURIComponent(o.id)}`,{method:'PATCH',body:JSON.stringify({
                              code: editOfferPatch.code.trim(),
                              label:editOfferPatch.label.trim(),
                              detailMarkdown: editOfferPatch.detailMarkdown.trim() || null,
                              validFrom: editOfferPatch.validFrom || null,
                              validTo: editOfferPatch.validTo || null,
                              sortOrder,
                              published:editOfferPatch.published,
                              showOnHomeTicker: editOfferPatch.showOnHomeTicker,
                              rentableUnitId: editOfferPatch.rentableUnitId === '' ? null : editOfferPatch.rentableUnitId,
                            })});
                            setEditOffer(null); await loadCms(); notify('Offer saved.');
                          }}>Save</button>
                          <button className="adm-btn adm-btn-ghost adm-btn-sm" type="button" onClick={()=>setEditOffer(null)}>Cancel</button>
                          <button className="adm-btn adm-btn-ghost adm-btn-sm" style={{color:'#B91C1C'}} type="button" onClick={async()=>{
                            if (!confirm('Delete this offer?')) return;
                            await apiFetch(`${base}/cms/offers/${encodeURIComponent(o.id)}`,{method:'DELETE'});
                            setEditOffer(null); await loadCms(); notify('Offer deleted.');
                          }}>Delete</button>
                        </div>
                      </div>
                    ) : (
                      <div style={{display:'flex',justifyContent:'space-between',alignItems:'flex-start',gap:'1rem'}}>
                        <div>
                          <strong style={{fontSize:'0.95rem'}}><span style={{fontFamily:'ui-monospace,monospace'}}>{o.code}</span>{' — '}{o.label}</strong>
                          {!o.published&&<span className="adm-badge adm-badge-yellow" style={{marginLeft:'0.5rem'}}>Hidden</span>}
                          {!o.showOnHomeTicker&&<span className="adm-badge adm-badge-gray" style={{marginLeft:'0.5rem'}}>Ticker off</span>}
                          <p style={{margin:'0.35rem 0 0',fontSize:'0.84rem',color:'#6B7280'}}>
                            Sort: {o.sortOrder}
                            {' · '}
                            <span style={{color:o.rentableUnitId?'#4B5563':'#059669'}}>
                              {o.rentableUnitId ? (allUnits.find(u=>u.id===o.rentableUnitId)?.name ?? 'Unit') : 'All units'}
                            </span>
                            {(o.validFrom || o.validTo) ? (
                              <span>{' · '}{o.validFrom ? String(o.validFrom).slice(0,10) : '…'} → {o.validTo ? String(o.validTo).slice(0,10) : '…'}</span>
                            ) : null}
                          </p>
                        </div>
                        <button className="adm-btn adm-btn-ghost adm-btn-sm" type="button" onClick={()=>{setEditOffer(o.id);setEditOfferPatch({
                          code:o.code,
                          label:o.label,
                          detailMarkdown:o.detailMarkdown ?? '',
                          validFrom:o.validFrom ? String(o.validFrom).slice(0,10) : '',
                          validTo:o.validTo ? String(o.validTo).slice(0,10) : '',
                          showOnHomeTicker:o.showOnHomeTicker,
                          sortOrder:String(o.sortOrder),
                          published:o.published,
                          rentableUnitId:o.rentableUnitId??'',
                        });}}>Edit</button>
                      </div>
                    )}
                  </div>
                ))}
          </div>
          <div className="adm-card">
            <div className="adm-card-header"><h2 className="adm-card-title">Add offer</h2></div>
            <div className="adm-card-body">
              <form onSubmit={async e=>{
                e.preventDefault(); setBusy(true);
                const sortOrder = parseInt(offerForm.sortOrder,10);
                if (Number.isNaN(sortOrder)) { setBusy(false); notify('Sort order must be a number.',false); return; }
                const r = await apiFetch(`${base}/cms/offers`,{method:'POST',body:JSON.stringify({
                  code: offerForm.code.trim(),
                  label:offerForm.label.trim(),
                  detailMarkdown: offerForm.detailMarkdown.trim() || null,
                  validFrom: offerForm.validFrom || null,
                  validTo: offerForm.validTo || null,
                  sortOrder,
                  published:offerForm.published,
                  showOnHomeTicker: offerForm.showOnHomeTicker,
                  rentableUnitId: offerForm.rentableUnitId === '' ? null : offerForm.rentableUnitId,
                })});
                setBusy(false); if(!r) return;
                setOfferForm({code:'',label:'',detailMarkdown:'',validFrom:'',validTo:'',showOnHomeTicker:true,sortOrder:String(offers.length+1),published:true,rentableUnitId:''}); await loadCms(); notify('Offer added.');
              }}>
                <div className="adm-form-grid">
                  <div className="adm-field"><label className="adm-label">Coupon code</label><input className="adm-input" required maxLength={48} placeholder="e.g. WEEKDAY15 (shown on site and at checkout)" value={offerForm.code} onChange={e=>setOfferForm(s=>({...s,code:e.target.value}))}/></div>
                  <div className="adm-field"><label className="adm-label">Sort order</label><input className="adm-input" type="number" required value={offerForm.sortOrder} onChange={e=>setOfferForm(s=>({...s,sortOrder:e.target.value}))}/></div>
                  <div className="adm-field adm-field-full"><label className="adm-label">Ticker line</label><input className="adm-input" required maxLength={500} placeholder="e.g. 15% off Mon–Thu on direct bookings" value={offerForm.label} onChange={e=>setOfferForm(s=>({...s,label:e.target.value}))}/></div>
                  <div className="adm-field adm-field-full"><label className="adm-label">Details / terms (optional)</label><textarea className="adm-textarea" rows={3} value={offerForm.detailMarkdown} onChange={e=>setOfferForm(s=>({...s,detailMarkdown:e.target.value}))} placeholder="Redemption rules, blackouts, or staff notes"/></div>
                  <div className="adm-field"><label className="adm-label">Valid from (optional)</label><input className="adm-input" type="date" value={offerForm.validFrom} onChange={e=>setOfferForm(s=>({...s,validFrom:e.target.value}))}/></div>
                  <div className="adm-field"><label className="adm-label">Valid through (optional)</label><input className="adm-input" type="date" value={offerForm.validTo} onChange={e=>setOfferForm(s=>({...s,validTo:e.target.value}))}/></div>
                  <div className="adm-field adm-field-full">
                    <label className="adm-label">Applies to</label>
                    <select className="adm-select" value={offerForm.rentableUnitId} onChange={e=>setOfferForm(s=>({...s,rentableUnitId:e.target.value}))}>
                      <option value="">All units</option>
                      {allUnits.map(u=>(
                        <option key={u.id} value={u.id}>{u.propertyName} — {u.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="adm-field adm-field-full"><label className="adm-toggle-row"><input type="checkbox" checked={offerForm.published} onChange={e=>setOfferForm(s=>({...s,published:e.target.checked}))}/>Published</label></div>
                  <div className="adm-field adm-field-full"><label className="adm-toggle-row"><input type="checkbox" checked={offerForm.showOnHomeTicker} onChange={e=>setOfferForm(s=>({...s,showOnHomeTicker:e.target.checked}))}/>Show on home ticker (when in date range)</label></div>
                </div>
                <button className="adm-btn adm-btn-primary" style={{marginTop:'1rem'}} disabled={busy} type="submit">Add offer</button>
              </form>
            </div>
          </div>
        </>
      )}
    </>
  );

  /* ─── Channels ─── */
  const [chUnit, setChUnit] = useState('');
  const [chForm, setChForm] = useState({
    channel: 'AIRBNB',
    inboundIcalUrl: '',
    externalLabel: '',
    airbnbHostAccountId: '',
  });
  const [abForm, setAbForm] = useState({ label: '' });
  const [abEditing, setAbEditing] = useState<{ id: string; label: string } | null>(null);

  const TabHost = (
    <>
      <div className="adm-alert adm-alert-info" style={{ marginBottom: '1.25rem', fontSize: '0.84rem', lineHeight: 1.55 }}>
        Add each unit&apos;s <strong>Airbnb listing link</strong> and <strong>calendar import link</strong> under <strong>Listing Airbnb connections</strong> below (or when you add a unit under Properties).
        Other sites (Booking.com, etc.) use <a href="#connect-ical-feed" style={{ fontWeight: 700, color: 'inherit' }}>Connect channel</a>.
      </div>

      <div className="adm-card" style={{ marginBottom: '1.5rem' }}>
        <div className="adm-card-header">
          <h2 className="adm-card-title">Airbnb profiles (optional grouping)</h2>
        </div>
        <div className="adm-card-body">
          <p style={{ fontSize: '0.84rem', color: '#6B7280', marginTop: 0 }}>
            Profiles are <strong>optional labels</strong> when you manage several Airbnb sign-ins—they are not where you paste calendar links.
            Calendar import links belong under{' '}
            <a href="#connect-ical-feed" style={{ fontWeight: 600, color: 'var(--sage)' }}>
              Connect channel / add calendar feed
            </a>{' '}
            for each unit. Inbound links update availability here; outbound links let Airbnb or Booking read your Mavu calendar.
          </p>
          {!abEditing ? (
            <form
              style={{ marginTop: '1rem' }}
              onSubmit={async (e) => {
                e.preventDefault();
                const label = abForm.label.trim();
                if (!label) {
                  notify('Enter a profile name.', false);
                  return;
                }
                setBusy(true);
                try {
                  const r = await apiFetch(`${base}/airbnb-host-accounts`, {
                    method: 'POST',
                    body: JSON.stringify({ label, notes: null }),
                  });
                  if (!r) return;
                  setAbForm({ label: '' });
                  await loadAirbnb();
                  notify('Airbnb profile created.');
                } finally {
                  setBusy(false);
                }
              }}
            >
              <div className="adm-form-grid">
                <div className="adm-field adm-field-full">
                  <label className="adm-label">Profile name</label>
                  <input
                    className="adm-input"
                    required
                    maxLength={120}
                    placeholder='e.g. "Personal Airbnb" or "Oak Villa LLC"'
                    value={abForm.label}
                    onChange={(e) => setAbForm((s) => ({ ...s, label: e.target.value }))}
                  />
                </div>
              </div>
              <button className="adm-btn adm-btn-primary" style={{ marginTop: '0.75rem' }} disabled={busy} type="submit">
                Add Airbnb profile
              </button>
            </form>
          ) : (
            <form
              style={{ marginTop: '1rem' }}
              onSubmit={async (e) => {
                e.preventDefault();
                const label = abEditing.label.trim();
                if (!label) {
                  notify('Profile name required.', false);
                  return;
                }
                setBusy(true);
                try {
                  const r = await apiFetch(`${base}/airbnb-host-accounts/${abEditing.id}`, {
                    method: 'PATCH',
                    body: JSON.stringify({ label, notes: null }),
                  });
                  if (!r) return;
                  setAbEditing(null);
                  await loadAirbnb();
                  notify('Profile updated.');
                } finally {
                  setBusy(false);
                }
              }}
            >
              <div className="adm-form-grid">
                <div className="adm-field adm-field-full">
                  <label className="adm-label">Profile name</label>
                  <input
                    className="adm-input"
                    required
                    maxLength={120}
                    value={abEditing.label}
                    onChange={(e) => setAbEditing((s) => (s ? { ...s, label: e.target.value } : s))}
                  />
                </div>
              </div>
              <div style={{ marginTop: '0.75rem', display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
                <button className="adm-btn adm-btn-primary" disabled={busy} type="submit">
                  Save profile
                </button>
                <button className="adm-btn adm-btn-ghost" disabled={busy} type="button" onClick={() => setAbEditing(null)}>
                  Cancel
                </button>
              </div>
            </form>
          )}
          <div className="adm-divider" />
          {airbnbAccounts.length === 0 ? (
            <p style={{ fontSize: '0.84rem', color: '#9CA3AF', marginBottom: 0 }}>
              No profiles yet—optional. Create one if you want feeds tagged under a label in the table below.
            </p>
          ) : (
            <ul style={{ listStyle: 'none', padding: 0, margin: 0, display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
              {airbnbAccounts.map((a) => (
                <li
                  key={a.id}
                  style={{
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'flex-start',
                    justifyContent: 'space-between',
                    gap: '0.5rem',
                    padding: '0.65rem 0',
                    borderBottom: '1px solid rgba(0,0,0,0.06)',
                  }}
                >
                  <div style={{ flex: '1', minWidth: '200px' }}>
                    <div style={{ fontWeight: 600, color: '#111827' }}>{a.label}</div>
                    <p style={{ fontSize: '0.75rem', color: '#9CA3AF', margin: '0.35rem 0 0' }}>
                      {a.listingLinkCount} calendar feed{a.listingLinkCount === 1 ? '' : 's'} tagged
                    </p>
                  </div>
                  <div style={{ display: 'flex', gap: '0.35rem', flexShrink: 0 }}>
                    <button
                      type="button"
                      className="adm-btn adm-btn-ghost adm-btn-sm"
                      onClick={() => setAbEditing({ id: a.id, label: a.label })}
                      disabled={busy || !!abEditing}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="adm-btn adm-btn-ghost adm-btn-sm"
                      style={{ color: '#B91C1C' }}
                      disabled={busy}
                      onClick={async () => {
                        if (!globalThis.confirm(`Remove profile “${a.label}”? Calendar feeds stay connected; they are no longer grouped under this profile.`)) return;
                        setBusy(true);
                        await apiFetch(`${base}/airbnb-host-accounts/${a.id}`, { method: 'DELETE' });
                        setBusy(false);
                        await loadAirbnb();
                        await loadProps();
                        notify('Profile removed.');
                      }}
                    >
                      Remove
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <div className="adm-card" style={{ marginBottom: '1.5rem' }}>
        <div className="adm-card-header">
          <h2 className="adm-card-title">Listing Airbnb connections</h2>
        </div>
        <div className="adm-card-body">
          <p style={{ fontSize: '0.84rem', color: '#6B7280', marginTop: 0, lineHeight: 1.55 }}>
            Public Airbnb <strong>listing URL</strong> (required here to save), optional marketing label, <strong>calendar import link</strong> from Airbnb, and optional profile tag.
          </p>
          {unitBundles.length === 0 ? (
            <div className="adm-empty">
              <HomeI size={28} /> Add properties &amp; units first.
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '1.25rem' }}>
              {unitBundles.map((row) => {
                const link = row.unit.listingLinks?.find((l) => l.channel === 'AIRBNB');
                const fromServer: HostDraftRow = {
                  listingUrl: row.listingProfile?.airbnbListingUrl ?? '',
                  inboundIcal: link?.inboundIcalUrl ?? '',
                  profileLabel: row.listingProfile?.airbnbProfileLabel ?? '',
                  tagAccountId: link?.airbnbHostAccount?.id ?? '',
                };
                const draft = hostDrafts[row.unit.id] ?? fromServer;
                const mergeDraft = (patch: Partial<HostDraftRow>) =>
                  setHostDrafts((s) => ({
                    ...s,
                    [row.unit.id]: { ...(s[row.unit.id] ?? fromServer), ...patch },
                  }));
                return (
                  <div key={row.unit.id} style={{ border: '1px solid #E5E7EB', borderRadius: 12, padding: '1rem' }}>
                    <div style={{ marginBottom: '0.75rem' }}>
                      <strong style={{ fontSize: '1rem' }}>{row.unit.name}</strong>
                      <span className="adm-badge adm-badge-gray" style={{ marginLeft: '0.5rem' }}>
                        {row.propertyName} · {row.unit.slug}
                      </span>
                    </div>
                    <div className="adm-form-grid">
                      <div className="adm-field adm-field-full">
                        <label className="adm-label">Airbnb listing URL *</label>
                        <input
                          className="adm-input"
                          type="url"
                          value={draft.listingUrl}
                          onChange={(e) => mergeDraft({ listingUrl: e.target.value })}
                          placeholder="https://www.airbnb.com/rooms/…"
                        />
                      </div>
                      <div className="adm-field adm-field-full">
                        <label className="adm-label">Display label on site (optional)</label>
                        <input
                          className="adm-input"
                          value={draft.profileLabel}
                          onChange={(e) => mergeDraft({ profileLabel: e.target.value })}
                          placeholder="Shown next to this stay on the marketing site"
                        />
                      </div>
                      <div className="adm-field adm-field-full">
                        <label className="adm-label">Calendar import URL</label>
                        <input
                          className="adm-input"
                          type="url"
                          value={draft.inboundIcal}
                          onChange={(e) => mergeDraft({ inboundIcal: e.target.value })}
                          placeholder="Airbnb → Export calendar (.ics)"
                        />
                      </div>
                      <div className="adm-field adm-field-full">
                        <label className="adm-label">Airbnb profile tag (optional)</label>
                        <select
                          className="adm-select"
                          value={draft.tagAccountId}
                          onChange={(e) => mergeDraft({ tagAccountId: e.target.value })}
                        >
                          <option value="">— none —</option>
                          {airbnbAccounts.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', marginTop: '0.65rem', alignItems: 'center' }}>
                      <button
                        type="button"
                        className="adm-btn adm-btn-primary adm-btn-sm"
                        disabled={busy}
                        onClick={async () => {
                          const listingUrl = draft.listingUrl.trim();
                          if (!listingUrl) {
                            notify('Airbnb listing URL is required.', false);
                            return;
                          }
                          try {
                            const u = new URL(listingUrl);
                            if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('bad');
                          } catch {
                            notify('Enter a valid http(s) listing URL.', false);
                            return;
                          }
                          setBusy(true);
                          const r = await apiFetch(`${base}/rentable-units/${row.unit.id}/host-channel`, {
                            method: 'PATCH',
                            body: JSON.stringify({
                              airbnbListingUrl: listingUrl,
                              airbnbProfileLabel: draft.profileLabel.trim() || null,
                              inboundIcalUrl: draft.inboundIcal.trim() || null,
                              airbnbHostAccountId: draft.tagAccountId || null,
                            }),
                          });
                          setBusy(false);
                          if (!r) return;
                          await loadProps();
                          await loadUnitListings();
                          notify('Saved Airbnb connection.');
                        }}
                      >
                        Save connection
                      </button>
                      <button
                        type="button"
                        className="adm-btn adm-btn-ghost adm-btn-sm"
                        disabled={busy || !draft.listingUrl.trim()}
                        onClick={async () => {
                          const listingUrl = draft.listingUrl.trim();
                          if (!listingUrl) return;
                          setBusy(true);
                          const res = await apiFetch<{ urls: string[] }>(`${base}/tools/airbnb-listing-images`, {
                            method: 'POST',
                            body: JSON.stringify({ listingUrl }),
                          });
                          if (!res) {
                            setBusy(false);
                            return;
                          }
                          if (!res.urls.length) {
                            setBusy(false);
                            notify('No listing photos found — Airbnb may block server fetches or changed their HTML.', false);
                            return;
                          }
                          const patchRes = await apiFetch<{
                            ok?: boolean;
                            galleryAppend?: { addedCount: number; galleryTotal: number };
                          }>(`${base}/rentable-units/${row.unit.id}/host-channel`, {
                            method: 'PATCH',
                            body: JSON.stringify({ appendGalleryUrls: res.urls }),
                          });
                          setBusy(false);
                          if (!patchRes) {
                            setAirbnbPickSession({
                              unitId: row.unit.id,
                              urls: res.urls,
                              picked: Object.fromEntries(res.urls.map((u) => [u, true])),
                            });
                            notify(
                              'Photos fetched but saving the gallery failed — use “Add selected to gallery” below, or try again.',
                              false,
                            );
                            return;
                          }
                          await loadUnitListings();
                          setAirbnbPickSession(null);
                          const ga = patchRes.galleryAppend;
                          if (ga) {
                            if (ga.addedCount === 0) {
                              notify(
                                `No new photos added (${ga.galleryTotal}/24 in gallery) — fetched URLs were duplicates or the gallery is full.`,
                              );
                            } else {
                              notify(
                                `Added ${ga.addedCount} new photo(s) to this stay's gallery (${ga.galleryTotal}/24). Open Site content → Stay listings to reorder or remove.`,
                              );
                            }
                          } else {
                            notify(`Fetched ${res.urls.length} listing photo URL(s).`);
                          }
                        }}
                      >
                        Pull photos from Airbnb
                      </button>
                    </div>
                    {link ? (
                      <div
                        className="adm-field adm-field-full"
                        style={{
                          marginTop: '1rem',
                          padding: '0.9rem 1rem',
                          background: 'linear-gradient(135deg, #F0FDF4 0%, #ECFDF5 100%)',
                          borderRadius: 10,
                          border: '1px solid #BBF7D0',
                        }}
                      >
                        <label className="adm-label" style={{ color: '#14532D' }}>
                          Outbound calendar link for Airbnb (Step 2 — “Other website link”)
                        </label>
                        <p style={{ fontSize: '0.78rem', color: '#166534', margin: '0 0 0.65rem', lineHeight: 1.5 }}>
                          In Airbnb <strong>Sync calendars</strong>, paste this <strong>entire URL</strong> (it ends with{' '}
                          <code style={{ fontSize: '0.72rem' }}>.ics</code>) into <strong>Other website link</strong>. In{' '}
                          <strong>Calendar name</strong>, enter a short label only — e.g. <em>Mavu Days</em> — not the URL.
                        </p>
                        <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
                          <button
                            type="button"
                            className="adm-btn adm-btn-primary adm-btn-sm"
                            onClick={() => {
                              void navigator.clipboard.writeText(`${api}/feeds/${link.outboundFeedSlug}.ics`);
                              notify('Copied outbound calendar URL.');
                            }}
                          >
                            Copy full URL
                          </button>
                          <code
                            style={{
                              fontSize: '0.75rem',
                              wordBreak: 'break-all',
                              flex: '1',
                              minWidth: '200px',
                              display: 'block',
                              padding: '0.45rem 0.6rem',
                              background: '#fff',
                              borderRadius: 6,
                              border: '1px solid #D1FAE5',
                              color: '#1a1a2e',
                            }}
                          >
                            {api}/feeds/{link.outboundFeedSlug}.ics
                          </code>
                        </div>
                      </div>
                    ) : (
                      <p style={{ fontSize: '0.8rem', color: '#9CA3AF', margin: '0.75rem 0 0', lineHeight: 1.45 }}>
                        After you <strong>Save connection</strong>, your outbound link appears here — paste it into Airbnb’s{' '}
                        <strong>Other website link</strong> field (must include <code style={{ fontSize: '0.75rem' }}>.ics</code>).
                      </p>
                    )}
                    {airbnbPickSession?.unitId === row.unit.id && airbnbPickSession.urls.length ? (
                      <div style={{ marginTop: '0.85rem' }}>
                        <p style={{ fontSize: '0.82rem', color: '#6B7280', margin: '0 0 0.5rem', lineHeight: 1.45 }}>
                          Gallery save failed after fetch — select photos below and tap <strong>Add selected to gallery</strong>, or retry the pull.
                        </p>
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(auto-fill,minmax(88px,1fr))',
                            gap: '0.45rem',
                            maxHeight: 220,
                            overflowY: 'auto',
                          }}
                        >
                          {airbnbPickSession.urls.map((u) => (
                            <label key={u} style={{ cursor: 'pointer', display: 'block', position: 'relative' }}>
                              <input
                                type="checkbox"
                                checked={!!airbnbPickSession.picked[u]}
                                onChange={(e) =>
                                  setAirbnbPickSession((s) =>
                                    s && s.unitId === row.unit.id
                                      ? { ...s, picked: { ...s.picked, [u]: e.target.checked } }
                                      : s,
                                  )
                                }
                                style={{
                                  position: 'absolute',
                                  top: 6,
                                  left: 6,
                                  zIndex: 1,
                                  width: 16,
                                  height: 16,
                                }}
                              />
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img
                                src={u}
                                alt=""
                                style={{
                                  width: '100%',
                                  aspectRatio: '4/3',
                                  objectFit: 'cover',
                                  borderRadius: 8,
                                  border: '1px solid #E5E7EB',
                                }}
                              />
                            </label>
                          ))}
                        </div>
                        <button
                          type="button"
                          className="adm-btn adm-btn-primary adm-btn-sm"
                          style={{ marginTop: '0.55rem' }}
                          disabled={busy}
                          onClick={async () => {
                            if (!airbnbPickSession || airbnbPickSession.unitId !== row.unit.id) return;
                            const sel = airbnbPickSession.urls.filter((u) => airbnbPickSession.picked[u]);
                            if (!sel.length) {
                              notify('Select one or more photos.', false);
                              return;
                            }
                            setBusy(true);
                            const ok = await apiFetch(`${base}/rentable-units/${row.unit.id}/host-channel`, {
                              method: 'PATCH',
                              body: JSON.stringify({ appendGalleryUrls: sel }),
                            });
                            setBusy(false);
                            if (!ok) return;
                            setAirbnbPickSession(null);
                            await loadUnitListings();
                            notify(`Added ${sel.length} image URL(s) to gallery.`);
                          }}
                        >
                          Add selected to gallery
                        </button>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <div className="adm-card" style={{ marginBottom: '1.5rem' }}>
        <div className="adm-card-header">
          <h2 className="adm-card-title">All calendar feeds</h2>
        </div>
        <div className="adm-card-body" style={{ paddingBottom: '0.75rem' }}>
          <p style={{ fontSize: '0.84rem', color: '#6B7280', marginTop: 0 }}>
            <strong>Inbound</strong> links read your Airbnb or Booking calendar into Mavu. <strong>Outbound</strong> links let those sites read Mavu. After you change a link, use <strong>Sync calendars now</strong> below. Scheduled refreshes also run in the background when enabled on your server.
          </p>
          <div
            style={{
              marginTop: '0.5rem',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: '0.5rem 1rem',
            }}
          >
            <button
              type="button"
              className="adm-btn adm-btn-primary adm-btn-sm"
              disabled={busy}
              onClick={() => void syncCalendarsNow()}
            >
              Sync calendars now
            </button>
            <span
              style={{ fontSize: '0.8rem', color: '#6B7280', lineHeight: 1.45 }}
              title={lastInboundIcalFetchedTitle}
            >
              {lastInboundIcalFetchedLine}
            </span>
          </div>
        </div>
        {allUnits.length === 0 ? (
          <div className="adm-empty">
            <LinkI size={28} />Set up a property and unit first.
          </div>
        ) : (
          <table className="adm-table">
            <thead>
              <tr>
                <th>Property</th>
                <th>Unit</th>
                <th>Airbnb profile</th>
                <th>Channel</th>
                <th>Calendar import</th>
                <th>Last pulled</th>
                <th>Last error</th>
                <th>Outbound feed URL</th>
              </tr>
            </thead>
            <tbody>
              {icalFeedLinkCount === 0 ? (
                <tr>
                  <td colSpan={8} style={{ padding: '1rem', color: '#6B7280', fontSize: '0.84rem', lineHeight: 1.5 }}>
                    <strong>No feeds yet.</strong> They appear after you save a unit&apos;s Airbnb (or other) connection above, or add one under{' '}
                    <strong>Connect channel / add calendar feed</strong>. Each row needs a calendar <strong>import</strong> link to sync.
                  </td>
                </tr>
              ) : (
                properties.flatMap((p) =>
                  p.units.flatMap((u) =>
                    (u.listingLinks ?? []).map((l) => {
                      const err = l.lastIcalFetchError?.trim();
                      const errShort = err && err.length > 140 ? `${err.slice(0, 137)}\u2026` : err ?? '';
                      return (
                        <tr key={l.id}>
                          <td>{p.name}</td>
                          <td>
                            <span className="adm-badge adm-badge-gray">{u.name}</span>
                          </td>
                          <td style={{ fontSize: '0.82rem' }}>
                            {l.airbnbHostAccount ? (
                              <span className="adm-badge adm-badge-green">{l.airbnbHostAccount.label}</span>
                            ) : (
                              <span style={{ color: '#9CA3AF' }}>—</span>
                            )}
                          </td>
                          <td>
                            <span className="adm-badge adm-badge-blue">{l.channel}</span>
                          </td>
                          <td style={{ fontSize: '0.78rem' }}>
                            {l.inboundIcalUrl ? (
                              <a href={l.inboundIcalUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--sage)' }}>
                                Linked ↗
                              </a>
                            ) : (
                              <span style={{ color: '#9CA3AF' }}>—</span>
                            )}
                          </td>
                          <td style={{ fontSize: '0.78rem', whiteSpace: 'nowrap' }}>
                            {l.lastIcalFetchedAt
                              ? new Date(l.lastIcalFetchedAt).toLocaleString(undefined, {
                                  dateStyle: 'short',
                                  timeStyle: 'short',
                                })
                              : '—'}
                          </td>
                          <td
                            style={{
                              fontSize: '0.75rem',
                              color: err ? '#B91C1C' : '#9CA3AF',
                              maxWidth: 220,
                              lineHeight: 1.35,
                            }}
                            title={err || undefined}
                          >
                            {errShort || '—'}
                          </td>
                          <td>
                            <code style={{ fontSize: '0.75rem', wordBreak: 'break-all' }}>
                              {api}/feeds/{l.outboundFeedSlug}.ics
                            </code>
                          </td>
                        </tr>
                      );
                    }),
                  ),
                )
              )}
            </tbody>
          </table>
        )}
      </div>

      <div className="adm-card" id="connect-ical-feed" style={{ marginBottom: '1.5rem', scrollMarginTop: '6rem' }}>
        <div className="adm-card-header">
          <h2 className="adm-card-title">Connect channel / add calendar feed</h2>
        </div>
        <div className="adm-card-body">
          <p style={{ fontSize: '0.84rem', color: '#6B7280', marginTop: 0 }}>
            Paste the <strong>import</strong> calendar link from Airbnb (Availability → Availability settings → Airbnb calendar sync → Export calendar). Paste the{' '}
            <strong>Mavu outbound URL</strong> back into Airbnb as the import link under “Guests who can&apos;t book can still see dates” → Linked calendars, when you&apos;re
            ready for two-way calendar visibility.
          </p>
          {allUnits.length === 0 && <div className="adm-alert adm-alert-error">Create a property and unit first.</div>}
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!chUnit) {
                notify('Select a unit.', false);
                return;
              }
              if (chForm.channel === 'AIRBNB' && !chForm.inboundIcalUrl.trim()) {
                notify('Add Airbnb’s calendar import link (the “Export calendar” URL from Airbnb).', false);
                return;
              }
              const payload: Record<string, unknown> = {
                channel: chForm.channel,
                inboundIcalUrl: chForm.inboundIcalUrl || undefined,
                externalLabel: chForm.externalLabel || undefined,
              };
              if (chForm.airbnbHostAccountId) payload.airbnbHostAccountId = chForm.airbnbHostAccountId;
              setBusy(true);
              const r = await apiFetch(`${base}/rentable-units/${chUnit}/listing-links`, {
                method: 'POST',
                body: JSON.stringify(payload),
              });
              setBusy(false);
              if (!r) return;
              setChUnit('');
              setChForm({ channel: 'AIRBNB', inboundIcalUrl: '', externalLabel: '', airbnbHostAccountId: '' });
              await loadProps();
              await loadUnitListings();
              await loadAirbnb();
              notify('Channel linked!');
            }}
          >
            <div className="adm-form-grid">
              <div className="adm-field adm-field-full">
                <label className="adm-label">Unit</label>
                <select className="adm-select" value={chUnit} required onChange={(e) => setChUnit(e.target.value)}>
                  <option value="">— select unit —</option>
                  {properties.map((p) => (
                    <optgroup key={p.id} label={p.name}>
                      {p.units.map((u) => (
                        <option key={u.id} value={u.id}>
                          {u.name}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </select>
              </div>
              <div className="adm-field adm-field-full">
                <label className="adm-label">Airbnb profile (optional)</label>
                <select
                  className="adm-select"
                  value={chForm.airbnbHostAccountId}
                  onChange={(e) => setChForm((s) => ({ ...s, airbnbHostAccountId: e.target.value }))}
                >
                  <option value="">— none —</option>
                  {airbnbAccounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.label} ({a.listingLinkCount} feeds)
                    </option>
                  ))}
                </select>
              </div>
              <div className="adm-field">
                <label className="adm-label">Channel</label>
                <select className="adm-select" value={chForm.channel} onChange={(e) => setChForm((s) => ({ ...s, channel: e.target.value }))}>
                  {['AIRBNB', 'BOOKING_COM', 'VRBO', 'DIRECT', 'OTHER'].map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
              </div>
              <div className="adm-field">
                <label className="adm-label">Label (optional)</label>
                <input
                  className="adm-input"
                  value={chForm.externalLabel}
                  placeholder="e.g. 1BHK listing"
                  onChange={(e) => setChForm((s) => ({ ...s, externalLabel: e.target.value }))}
                />
              </div>
              <div className="adm-field adm-field-full">
                <label className="adm-label">Calendar import URL</label>
                <input
                  className="adm-input"
                  type="url"
                  value={chForm.inboundIcalUrl}
                  placeholder="https://www.airbnb.com/calendar/ical/…"
                  onChange={(e) => setChForm((s) => ({ ...s, inboundIcalUrl: e.target.value }))}
                />
              </div>
            </div>
            <button className="adm-btn adm-btn-primary" style={{ marginTop: '1rem' }} disabled={busy || !allUnits.length} type="submit">
              Connect channel
            </button>
          </form>
        </div>
      </div>
    </>
  );

  /* ─── Team ─── */
  const [invForm, setInvForm] = useState({email:'',role:'CARETAKER'});

  const TabTeam = (
    <div className="adm-card">
      <div className="adm-card-header"><h2 className="adm-card-title">Invite Team Member</h2></div>
      <div className="adm-card-body">
        <p style={{fontSize:'0.84rem',color:'#6B7280',marginTop:0}}>Send an invite link to a caretaker, staff member, or admin. They&apos;ll receive a link to set up their account.</p>
        <form onSubmit={async e=>{
          e.preventDefault(); setBusy(true);
          const r = await apiFetch<{invite:{token:string;expiresAt:string}}>(`${base}/invites`,{method:'POST',body:JSON.stringify({email:invForm.email,role:invForm.role})});
          setBusy(false); if(!r) return;
          const link = `${window.location.origin}/invites/${r.invite.token}/accept`;
          notify(`Invite created! Share this link: ${link}`);
          setInvForm({email:'',role:'CARETAKER'});
        }}>
          <div className="adm-form-grid">
            <div className="adm-field">
              <label className="adm-label">Email Address</label>
              <input className="adm-input" type="email" required placeholder="caretaker@example.com" value={invForm.email} onChange={e=>setInvForm(s=>({...s,email:e.target.value}))}/>
            </div>
            <div className="adm-field">
              <label className="adm-label">Role</label>
              <select className="adm-select" value={invForm.role} onChange={e=>setInvForm(s=>({...s,role:e.target.value}))}>
                <option value="CARETAKER">Caretaker (view bookings, block dates)</option>
                <option value="STAFF_BLOCK">Staff Block (block dates only)</option>
                <option value="ADMIN">Admin (full access except owner actions)</option>
              </select>
            </div>
          </div>
          <button className="adm-btn adm-btn-primary" style={{marginTop:'1rem'}} disabled={busy} type="submit">Send Invite</button>
        </form>
        <div className="adm-divider"/>
        <h3 style={{fontSize:'0.875rem',fontWeight:700,marginBottom:'0.5rem',color:'#374151'}}>Role Permissions</h3>
        <table className="adm-table" style={{fontSize:'0.82rem'}}>
          <thead><tr><th>Role</th><th>View Bookings</th><th>Create Bookings</th><th>Block Dates</th><th>Manage CMS</th></tr></thead>
          <tbody>
            <tr><td><strong>Owner</strong></td><td>✅</td><td>✅</td><td>✅</td><td>✅</td></tr>
            <tr><td><strong>Admin</strong></td><td>✅</td><td>✅</td><td>✅</td><td>✅</td></tr>
            <tr><td><strong>Caretaker</strong></td><td>✅</td><td>—</td><td>—</td><td>—</td></tr>
            <tr><td><strong>Staff Block</strong></td><td>—</td><td>—</td><td>✅</td><td>—</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  );

  const TAB_TITLES: Record<string, string> = { overview:'Overview', visitors:'Site visitors', properties:'Properties & Units', bookings:'Bookings', reviews:'Guest Reviews', cms:'Site content', host:'Host & Airbnb', team:'Team' };

  return (
    <div className="adm-root">
      {/* Sidebar */}
      <aside className="adm-sidebar">
        <div className="adm-sidebar-brand">
          <Link href="/" className="adm-sidebar-brand-name" aria-label="Mavu Days">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/logo.svg" alt="Mavu Days" style={{ height: 32, width: 'auto', display: 'block' }} />
          </Link>
          <span className="adm-sidebar-brand-sub">Host Dashboard</span>
        </div>
        <nav className="adm-nav">
          <span className="adm-nav-section">Menu</span>
          {NAV.map(({key,label,icon:Icon})=>(
            <button key={key} className={`adm-nav-item${tab===key?' active':''}`} onClick={()=>setTab(key)} type="button">
              <Icon size={16}/>{label}
            </button>
          ))}
          <span className="adm-nav-section">Site</span>
          <Link href="/" className="adm-nav-item" target="_blank" rel="noreferrer"><ExternalI size={16}/>View Website</Link>
        </nav>
        <div className="adm-sidebar-footer">
          <span className="adm-nav-item" style={{color:'rgba(255,255,255,0.4)',fontSize:'0.72rem',padding:'0.35rem 0.85rem',cursor:'default'}}>{slug}</span>
          <button type="button" className="adm-nav-item" style={{color:'#F87171'}} onClick={()=>{localStorage.removeItem('mavu_token');router.push('/login');}}>
            <LogoutI size={16}/>Sign Out
          </button>
        </div>
      </aside>

      {/* Main */}
      <div className="adm-main">
        <div className="adm-topbar">
          <span className="adm-topbar-title">{TAB_TITLES[tab]}</span>
          <div className="adm-topbar-actions">
            <span className="adm-topbar-org">{slug}</span>
            <Link href="/" className="adm-btn adm-btn-ghost adm-btn-sm" target="_blank">View Site ↗</Link>
          </div>
        </div>
        <div className="adm-content">
          {toast && <div className={`adm-alert ${toast.ok?'adm-alert-success':'adm-alert-error'}`}>{toToastMessage(toast.msg)}</div>}
          {tab==='overview'   && TabOverview}
          {tab==='visitors'   && TabVisitors}
          {tab==='properties' && TabProperties}
          {tab==='bookings'   && TabBookings}
          {tab==='reviews'    && TabReviews}
          {tab==='cms'        && TabCms}
          {tab==='host'   && TabHost}
          {tab==='team'       && TabTeam}
        </div>
      </div>

      {overviewBookingDetail ? (
        <div
          className="adm-modal-backdrop"
          role="presentation"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setOverviewBookingDetail(null);
          }}
        >
          <div
            className="adm-modal"
            role="dialog"
            aria-modal
            aria-labelledby="adm-booking-modal-title"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="adm-modal-header">
              <h2 id="adm-booking-modal-title" className="adm-modal-title">
                {formatBookingGuestDisplay(overviewBookingDetail)}
              </h2>
              <button
                type="button"
                className="adm-modal-close"
                aria-label="Close"
                onClick={() => setOverviewBookingDetail(null)}
              >
                ×
              </button>
            </div>
            <div className="adm-modal-body">
              <p style={{ margin: '0 0 0.5rem', fontSize: '0.875rem' }}>
                <strong>Unit</strong> — {overviewBookingDetail.rentableUnit?.name ?? '—'}
              </p>
              <p style={{ margin: '0 0 0.5rem', fontSize: '0.875rem' }}>
                <strong>Check-in</strong> — {fmtDate(overviewBookingDetail.checkInUtc)}
              </p>
              <p style={{ margin: '0 0 0.5rem', fontSize: '0.875rem' }}>
                <strong>Check-out</strong> — {fmtDate(overviewBookingDetail.checkOutUtc)}
              </p>
              <p style={{ margin: '0 0 0.75rem', fontSize: '0.875rem', display: 'flex', alignItems: 'center', gap: '0.5rem' }}>
                <strong>Status</strong> — <StatusBadge s={overviewBookingDetail.status} />
              </p>
              <p style={{ margin: '0 0 0.5rem', fontSize: '0.875rem', display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.5rem' }}>
                <strong>Channel</strong> —{' '}
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.4rem', flexWrap: 'wrap' }}>
                  <BookingSourceGlyph b={overviewBookingDetail} size={18} /> {bookingChannelLabel(overviewBookingDetail)}
                </span>
              </p>
              {overviewBookingDetail.guestCount != null ? (
                <p style={{ margin: '0 0 0.75rem', fontSize: '0.875rem' }}>
                  <strong>Guests</strong> — {overviewBookingDetail.guestCount}
                </p>
              ) : null}
              <div
                style={{
                  marginTop: '0.75rem',
                  paddingTop: '0.75rem',
                  borderTop: '1px solid #E5E7EB',
                }}
              >
                <p style={{ margin: '0 0 0.5rem', fontSize: '0.84rem', color: '#6B7280' }}>
                  Guest details (Airbnb exports often hide names — add or correct here).
                </p>
                <div className="adm-form-grid">
                  <div className="adm-field adm-field-full">
                    <label className="adm-label">Guest name</label>
                    <input
                      className="adm-input"
                      value={bookingGuestEdit.guestName}
                      onChange={(e) => setBookingGuestEdit((s) => ({ ...s, guestName: e.target.value }))}
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">Phone</label>
                    <input
                      className="adm-input"
                      value={bookingGuestEdit.guestPhone}
                      onChange={(e) => setBookingGuestEdit((s) => ({ ...s, guestPhone: e.target.value }))}
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">Email</label>
                    <input
                      className="adm-input"
                      type="email"
                      value={bookingGuestEdit.guestEmail}
                      onChange={(e) => setBookingGuestEdit((s) => ({ ...s, guestEmail: e.target.value }))}
                    />
                  </div>
                </div>
                {bookingGuestSaveNote ? (
                  <p
                    className={`adm-alert ${bookingGuestSaveNote.ok ? 'adm-alert-success' : 'adm-alert-error'}`}
                    style={{ marginTop: '0.75rem', marginBottom: 0 }}
                    role="status"
                  >
                    {bookingGuestSaveNote.text}
                  </p>
                ) : null}
                <button
                  type="button"
                  className="adm-btn adm-btn-primary adm-btn-sm"
                  style={{ marginTop: '0.75rem' }}
                  disabled={bookingGuestSaving}
                  onClick={async () => {
                    setBookingGuestSaving(true);
                    setBookingGuestSaveNote(null);
                    const r = await apiFetch<{ booking: Booking }>(
                      `${base}/bookings/${overviewBookingDetail.id}`,
                      {
                        method: 'PATCH',
                        body: JSON.stringify({
                          guestName: bookingGuestEdit.guestName.trim() || null,
                          guestPhone: bookingGuestEdit.guestPhone.trim() || null,
                          guestEmail: bookingGuestEdit.guestEmail.trim() || null,
                        }),
                      },
                    );
                    setBookingGuestSaving(false);
                    if (!r) {
                      setBookingGuestSaveNote({
                        ok: false,
                        text: 'Could not save — check your connection or try again.',
                      });
                      return;
                    }
                    setOverviewBookingDetail(r.booking);
                    setBookings((prev) => prev.map((x) => (x.id === r.booking.id ? { ...x, ...r.booking } : x)));
                    await loadDash();
                    await loadBk();
                    setBookingGuestSaveNote({ ok: true, text: 'Guest details saved.' });
                    notify('Guest details saved.');
                  }}
                >
                  {bookingGuestSaving ? 'Saving…' : 'Save guest details'}
                </button>
              </div>
              {overviewBookingDetail.note ? (
                <p style={{ margin: '0.75rem 0 0', fontSize: '0.84rem', color: '#4B5563', whiteSpace: 'pre-wrap' }}>
                  <strong>Note</strong> — {overviewBookingDetail.note}
                </p>
              ) : null}
            </div>
            <div className="adm-modal-footer">
              <button
                type="button"
                className="adm-btn adm-btn-ghost adm-btn-sm"
                onClick={() => setOverviewBookingDetail(null)}
              >
                Close
              </button>
              {overviewBookingDetail.status === 'PENDING' && (
                <PendingBookingActions
                  booking={overviewBookingDetail}
                  base={base}
                  apiFetch={apiFetch}
                  reload={async () => {
                    setOverviewBookingDetail(null);
                    await loadDash();
                    await loadBk();
                  }}
                  notify={notify}
                />
              )}
              <button
                type="button"
                className="adm-btn adm-btn-yellow adm-btn-sm"
                onClick={() => openManualBlockForBooking(overviewBookingDetail)}
              >
                Block dates on another unit…
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-primary adm-btn-sm"
                onClick={() => {
                  setOverviewBookingDetail(null);
                  setTab('bookings');
                }}
              >
                Open Bookings tab
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/* ─────────────────── Sub-components ─────────────────── */
function PendingBookingActions({ booking, base, apiFetch, reload, notify }: {
  booking: Booking; base: string;
  apiFetch: <T>(path: string, opts?: RequestInit) => Promise<T | null>;
  reload: () => Promise<void>; notify: (m: string, ok?: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const act = async (action: 'confirm' | 'release-hold') => {
    if (action === 'release-hold') {
      const unit = booking.rentableUnit?.name ?? 'this unit';
      const dates = `${fmtDate(booking.checkInUtc)} to ${fmtDate(booking.checkOutUtc)}`;
      if (!window.confirm(`Release the pending website hold for ${unit} (${dates})? The request will be marked cancelled. Other bookings and holds will stay in place.`)) return;
    }
    setBusy(true);
    try {
      const result = await apiFetch<unknown>(
        `${base}/bookings/${encodeURIComponent(booking.id)}/${action}`,
        { method: 'POST' },
      );
      if (!result) return;
      await reload();
      notify(action === 'confirm' ? 'Booking confirmed.' : 'Hold released. The request is marked cancelled.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <span style={{ display: 'inline-flex', gap: '0.4rem', flexWrap: 'wrap' }}>
      <button className="adm-btn adm-btn-yellow adm-btn-sm" disabled={busy} type="button" onClick={() => void act('confirm')}>
        Confirm
      </button>
      {booking.source === 'DIRECT_WEB' && (
        <button className="adm-btn adm-btn-ghost adm-btn-sm" disabled={busy} type="button" onClick={() => void act('release-hold')}>
          Release Hold
        </button>
      )}
    </span>
  );
}

function StatusBadge({ s }: { s: string }) {
  const m: Record<string, string> = { CONFIRMED:'adm-badge-green', PENDING:'adm-badge-yellow', CANCELLED:'adm-badge-red', BLOCKED:'adm-badge-gray' };
  return <span className={`adm-badge ${m[s]??'adm-badge-blue'}`}>{s}</span>;
}

/* ─────────────────── Icons ─────────────────── */
function GridI({ size=20 }:{size?:number}) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>; }
function ChartI({ size=20 }:{size?:number}) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M4 20V4"/><path d="M4 20h16"/><path d="M8 16v-5"/><path d="M12 16V8"/><path d="M16 16v-3"/></svg>; }
function HomeI({ size=20 }:{size?:number}) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M3 9l9-7 9 7v11a2 2 0 01-2 2H5a2 2 0 01-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>; }
function CalI({ size=20 }:{size?:number}) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>; }
function StarI({ size=20 }:{size?:number}) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>; }
function EditI({ size=20 }:{size?:number}) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>; }
function LinkI({ size=20 }:{size?:number}) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/></svg>; }
function UsersI({ size=20 }:{size?:number}) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75"/></svg>; }
function ExternalI({ size=20 }:{size?:number}) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>; }
function LogoutI({ size=20 }:{size?:number}) { return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M9 21H5a2 2 0 01-2-2V5a2 2 0 012-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>; }
