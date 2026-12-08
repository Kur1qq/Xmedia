import { Injectable, NotFoundException, BadRequestException, ConflictException, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma.service';
import { BundleServiceService } from '../bundle-service/bundle-service.service';
import { BookingItem, BookingStatus, ItemType, PaymentStatus, Prisma } from '@prisma/client';
import { BylPaymentService } from './byl-payment.service';
import { MailService } from './mail.service';
import { InvoiceService } from './invoice.service';
import { AdminNotificationService } from '../admin/admin-notification.service';
import { toMinutes, minutesToTime, normalizeTime, shiftDate, bookingSpan, overlaps } from './time.util';

type StudioSchedule = {
    studioId: number;
    bookingDate: string;
    bookingEndDate?: string | null;
    startTime: string;
    endTime: string;
};

const ACTIVE_STUDIO_STATUSES: BookingStatus[] = ['PENDING', 'CONFIRMED'];
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;

@Injectable()
export class BookingsService {
    private readonly logger = new Logger(BookingsService.name);
    constructor(
        private prisma: PrismaService,
        private bylPayment: BylPaymentService,
        private mailService: MailService,
        private invoiceService: InvoiceService,
        private adminNotificationService: AdminNotificationService,
    ) { }

    private checkBookingDate(date: unknown): asserts date is string {
        if (typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
            const parsed = new Date(`${date}T00:00:00Z`);
            if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date) return;
        }
        throw new BadRequestException('Захиалгын огноог зөв оруулна уу.');
    }

    private studioEndDate(date: string, endDate: unknown, serviceType: string): string | null {
        if (endDate === undefined || endDate === null || endDate === '') return null;
        if (serviceType !== 'STUDIO') {
            throw new BadRequestException('Олон өдрийн захиалгыг зөвхөн студийн түрээсэнд бүртгэнэ.');
        }
        this.checkBookingDate(date);
        this.checkBookingDate(endDate);
        if (endDate <= date) throw new BadRequestException('Дуусах огноо эхлэх огнооноос хойш байх ёстой.');
        return endDate;
    }

    private checkStudioTimes(start: string, end: string) {
        if (!CLOCK_TIME.test(start) || !CLOCK_TIME.test(end)) {
            throw new BadRequestException('Студийн эхлэх, дуусах цагийг зөв оруулна уу.');
        }
    }

    private bookingHours(date: string, start: string, end: string, endDate?: string | null) {
        const span = bookingSpan(date, start, end, endDate);
        if (!(span.end > span.start)) throw new BadRequestException('Эхлэх ба дуусах цаг ижил байж болохгүй.');
        return (span.end - span.start) / 60;
    }

    private studioItemsInWindow(studioId: number, from: string, through: string, includeUnpaid = false): Prisma.BookingItemWhereInput {
        return {
            itemType: 'STUDIO',
            studioId,
            startTime: { not: null },
            endTime: { not: null },
            OR: [
                {
                    bookingEndDate: null,
                    bookingDate: { gte: shiftDate(from, -1), lte: through },
                    booking: includeUnpaid
                        ? { status: { in: ACTIVE_STUDIO_STATUSES } }
                        : { status: 'CONFIRMED', paymentStatus: 'PAID' },
                },
                {
                    bookingDate: { lte: through },
                    bookingEndDate: { gte: from },
                    booking: { status: { in: ACTIVE_STUDIO_STATUSES } },
                },
            ],
        };
    }

    private async lockStudios(db: Prisma.TransactionClient, studioIds: number[]) {
        // Always lock in the same order when a cart contains multiple studios.
        for (const studioId of [...new Set(studioIds)].sort((a, b) => a - b)) {
            const rows = await db.$queryRaw<{ id: number }[]>`SELECT id FROM studios WHERE id = ${studioId} FOR UPDATE`;
            if (rows.length === 0) throw new NotFoundException('Студи олдсонгүй.');
        }
    }

    private withStudioLocks<T>(studioIds: number[], run: (db: Prisma.TransactionClient) => Promise<T>) {
        if (studioIds.length === 0) return run(this.prisma);
        return this.prisma.$transaction(async db => {
            await this.lockStudios(db, studioIds);
            return run(db);
        }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    }

    private async findStudioConflict(db: Prisma.TransactionClient, schedule: StudioSchedule, excludeBookingId?: number) {
        const { studioId, bookingDate, startTime, endTime, bookingEndDate } = schedule;
        const span = bookingSpan(bookingDate, startTime, endTime, bookingEndDate);
        const lastDate = new Date((span.end - 1) * 60000).toISOString().slice(0, 10);
        const items = await db.bookingItem.findMany({
            where: {
                ...this.studioItemsInWindow(studioId, bookingDate, lastDate, Boolean(bookingEndDate)),
                ...(excludeBookingId === undefined ? {} : { bookingId: { not: excludeBookingId } }),
            },
            select: { bookingId: true, bookingDate: true, bookingEndDate: true, startTime: true, endTime: true },
        });
        return items.find(item => item.startTime && item.endTime && overlaps(
            span, bookingSpan(item.bookingDate, item.startTime, item.endTime, item.bookingEndDate),
        ));
    }

    private async requireStudioAvailability(db: Prisma.TransactionClient, schedule: StudioSchedule, excludeBookingId?: number) {
        if (await this.findStudioConflict(db, schedule, excludeBookingId)) {
            throw new ConflictException('Сонгосон хугацаанд студи захиалгатай байна.');
        }
    }

    private async hasStudioConflictOnReopen(db: Prisma.TransactionClient, booking: { id: number; status: BookingStatus; items: BookingItem[] }) {
        if (ACTIVE_STUDIO_STATUSES.includes(booking.status)) return false;
        const schedules = booking.items.filter((item): item is BookingItem & StudioSchedule =>
            item.itemType === 'STUDIO' && item.studioId !== null && item.startTime !== null && item.endTime !== null,
        );
        for (const schedule of schedules) {
            if (await this.findStudioConflict(db, schedule, booking.id)) return true;
        }
        return false;
    }

    private publicStudioSchedule(item: { serviceId: number; date: string; time: string; duration: number }): StudioSchedule {
        const bookingDate = item.date?.slice(0, 10);
        this.checkBookingDate(bookingDate);
        const duration = Math.round(item.duration * 60);
        if (!CLOCK_TIME.test(item.time) || !(duration > 0 && duration < 1440)) {
            throw new BadRequestException('Студийн захиалгын цаг болон үргэлжлэх хугацааг зөв оруулна уу.');
        }
        return {
            studioId: item.serviceId,
            bookingDate,
            startTime: normalizeTime(item.time),
            endTime: minutesToTime(toMinutes(item.time) + duration),
        };
    }

    // Find all bookings (only PAID — for admin bookings section)
    async findAll() {
        return this.prisma.booking.findMany({
            where: { paymentStatus: 'PAID' },
            include: {
                user: { select: { id: true, username: true, email: true, phone: true } },
                items: { include: { service: true, studio: true, photographerService: true, editService: true, liveService: true } },
                payments: true,
            },
            orderBy: { createdAt: 'desc' }
        });
    }

    // Find ALL bookings regardless of payment status (internal use)
    async findAllRaw() {
        return this.prisma.booking.findMany({
            include: {
                user: { select: { id: true, username: true, email: true, phone: true } },
                items: { include: { service: true, studio: true, photographerService: true, editService: true, liveService: true } },
                payments: true,
            },
            orderBy: { createdAt: 'desc' }
        });
    }

    // Cron job to automatically delete PENDING & UNPAID bookings older than 14 days
    // Runs every day at midnight server time.
    @Cron(CronExpression.EVERY_DAY_AT_MIDNIGHT)
    async cleanupExpiredBookings() {
        this.logger.log('Running cleanup mechanism for expired pending bookings...');

        // Calculate the date 14 days ago
        const fourteenDaysAgo = new Date();
        fourteenDaysAgo.setDate(fourteenDaysAgo.getDate() - 14);

        try {
            // Find bookings that meet the criteria
            const expiredBookings = await this.prisma.booking.findMany({
                where: {
                    status: 'PENDING',
                    paymentStatus: 'UNPAID',
                    items: { none: { itemType: 'STUDIO', bookingEndDate: { not: null } } },
                    createdAt: {
                        lt: fourteenDaysAgo // Older than 14 days
                    }
                },
                select: { id: true }
            });

            if (expiredBookings.length === 0) {
                this.logger.log('No expired pending bookings found to clean up.');
                return;
            }

            // Extract IDs
            const bookingIds = expiredBookings.map(b => b.id);

            // Delete them in bulk
            // Assuming Prisma schema has onDelete: Cascade for items and payments
            const result = await this.prisma.booking.deleteMany({
                where: {
                    id: {
                        in: bookingIds
                    }
                }
            });

            this.logger.log(`Successfully deleted ${result.count} expired pending bookings older than 14 days: ${bookingIds.join(', ')}`);
        } catch (error) {
            this.logger.error('Error occurred while cleaning up expired bookings', error);
        }
    }

    // Find pending (invoice/unpaid) bookings
    async findPending() {
        return this.prisma.booking.findMany({
            where: {
                paymentStatus: { not: 'PAID' },
                status: { not: 'CANCELLED' },
            },
            include: {
                user: { select: { id: true, username: true, email: true, phone: true } },
                items: { include: { service: true, studio: true, photographerService: true, editService: true, liveService: true } },
                payments: true,
            },
            orderBy: { createdAt: 'desc' }
        });
    }

    // Find cancelled bookings (Admin tab)
    async findCancelled() {
        return this.prisma.booking.findMany({
            where: {
                status: 'CANCELLED',
            },
            include: {
                user: { select: { id: true, username: true, email: true, phone: true } },
                items: { include: { service: true, studio: true, photographerService: true, editService: true, liveService: true } },
                payments: true,
            },
            orderBy: { createdAt: 'desc' }
        });
    }

    // Find bookings by user ID
    async findByUserId(userId: number) {
        return this.prisma.booking.findMany({
            where: { userId },
            include: {
                items: { include: { service: true, studio: true, photographerService: true, editService: true, liveService: true, bundleService: true } },
                payments: true,
            },
            orderBy: { createdAt: 'desc' }
        });
    }

    private async resolveGuestUser(db: Prisma.TransactionClient, dto: {
        userId?: number; name: string; email?: string; phone: string;
    }) {
        let user = dto.userId ? await db.user.findUnique({ where: { id: dto.userId } }) : null;
        if (!user && dto.email) user = await db.user.findFirst({ where: { email: dto.email } });
        if (!user) user = await db.user.findFirst({ where: { phone: dto.phone } });
        return user ?? db.user.create({
            data: {
                username: dto.name,
                email: dto.email || `guest_${dto.phone}@xtudio.guest`,
                phone: dto.phone,
                passwordHash: 'GUEST',
            },
        });
    }

    // Guest booking — no auth required, returns checkout URL
    async createGuestBooking(dto: {
        name: string;
        phone: string;
        email?: string;
        date: string;     // 'YYYY-MM-DD'
        time: string;     // 'HH:MM'
        duration: number; // hours
        serviceType: 'STUDIO' | 'LIVE_SERVICE' | 'PHOTOGRAPHER_SERVICE' | 'EDIT_SERVICE';
        serviceId: number;
        unitPrice: number;
        notes?: string;
        serviceName?: string;
        paymentType?: 'qpay' | 'invoice'; // new
        userId?: number; // Use explicit user logic if logged in
        // Buyer organization fields (optional, for invoice)
        buyerOrg?: string;
        buyerOrgReg?: string;
        buyerOrgAddress?: string;
        buyerOrgPhone?: string;
    }) {
        const studioSchedule = dto.serviceType === 'STUDIO' ? this.publicStudioSchedule(dto) : null;
        const bookingDate = dto.date.slice(0, 10);
        // Build startTime/endTime as plain strings to avoid timezone issues.
        // Шөнө дамнасан үед (ж: 20:00 + 6ц) 24 цагийн модулиар нормчилно → "02:00:00"
        const startTime = normalizeTime(dto.time);
        const endTime = minutesToTime(toMinutes(dto.time) + Math.round(dto.duration * 60));
        const total = dto.unitPrice * dto.duration;

        const itemData: any = {
            itemType: dto.serviceType as ItemType,
            quantity: dto.duration,
            unitPrice: dto.unitPrice,
            totalPrice: total,
            bookingDate,
            startTime,
            endTime,
        };

        if (dto.serviceType === 'STUDIO') itemData.studioId = dto.serviceId;
        if (dto.serviceType === 'LIVE_SERVICE') itemData.liveServiceId = dto.serviceId;
        if (dto.serviceType === 'PHOTOGRAPHER_SERVICE') itemData.photographerServiceId = dto.serviceId;
        if (dto.serviceType === 'EDIT_SERVICE') itemData.editServiceId = dto.serviceId;

        const booking = await this.withStudioLocks(studioSchedule ? [studioSchedule.studioId] : [], async db => {
            if (studioSchedule) await this.requireStudioAvailability(db, studioSchedule);
            const user = await this.resolveGuestUser(db, dto);
            return db.booking.create({
                data: {
                    userId: user.id,
                    totalAmount: total,
                    notes: dto.notes,
                    items: { create: [itemData] },
                },
                include: { items: true },
            });
        });

        // Invoice path — skip Byl, email PDF directly
        if (dto.paymentType === 'invoice') {
            this.sendInvoiceForBooking(
                booking.id, dto.name, dto.email, dto.phone,
                [{ description: dto.serviceName || dto.serviceType, quantity: 1, unitPrice: total, totalPrice: total }],
                new Date().toISOString().slice(0, 10),
                { buyerOrg: dto.buyerOrg, buyerOrgReg: dto.buyerOrgReg, buyerOrgAddress: dto.buyerOrgAddress, buyerOrgPhone: dto.buyerOrgPhone },
            ).catch(err => this.logger.error(`Failed to send invoice async: ${err.message}`));

            // Notify admin: new invoice request
            this.adminNotificationService.createNotification(
                'NEW_INVOICE_REQUEST',
                `Шинэ нэхэмжлэх хүсэлт: ${dto.name} — ${dto.serviceName || dto.serviceType} (${total.toLocaleString()}₮)`,
                booking.id,
            ).catch(() => {});

            // Email admin: new invoice request
            this.mailService.sendNewOrderNotificationToAdmin(
                booking.id, dto.name, dto.phone, `[НЭХЭМЖЛЭХ] ${dto.serviceName || dto.serviceType}`, total,
                [{ date: bookingDate, startTime, endTime }],
            ).catch(() => {});

            return { ...booking, checkoutUrl: null };
        }

        // QPay path — create Byl checkout
        try {
            const clientBaseUrl = process.env.CLIENT_URL || 'https://xtudio-six.vercel.app';
            const serviceName = dto.serviceName || dto.serviceType;
            const checkoutDescription = `${serviceName} | ${dto.phone} | ${dto.email || 'no-email'} | Захиалга #${booking.id}`;

            const checkout = await this.bylPayment.createCheckout({
                bookingId: booking.id,
                amount: total,
                serviceName: checkoutDescription,
                quantity: 1,
                customerEmail: dto.email,
                successUrl: `${clientBaseUrl}/booking/success?bookingId=${booking.id}`,
                cancelUrl: `${clientBaseUrl}/booking/cancel`,
                description: checkoutDescription,
            });

            // Save checkout ID in payment record
            await this.prisma.payment.create({
                data: {
                    bookingId: booking.id,
                    invoiceId: String(checkout.checkoutId),
                    amount: total,
                    status: 'UNPAID',
                }
            });

            // Notify admin: new order created
            this.adminNotificationService.createNotification(
                'NEW_ORDER',
                `Шинэ захиалга: ${dto.name} — ${dto.serviceName || dto.serviceType} (${total.toLocaleString()}₮)`,
                booking.id,
            ).catch(() => {});

            // Email admin: new order
            this.mailService.sendNewOrderNotificationToAdmin(
                booking.id, dto.name, dto.phone, dto.serviceName || dto.serviceType, total,
                [{ date: bookingDate, startTime, endTime }],
            ).catch(() => {});

            return { ...booking, checkoutUrl: checkout.checkoutUrl };
        } catch (error) {
            // Byl failed — send invoice PDF by email instead
            this.sendInvoiceForBooking(
                booking.id, dto.name, dto.email, dto.phone,
                [{ description: dto.serviceName || dto.serviceType, quantity: 1, unitPrice: total, totalPrice: total }],
                new Date().toISOString().slice(0, 10),
                { buyerOrg: dto.buyerOrg, buyerOrgReg: dto.buyerOrgReg, buyerOrgAddress: dto.buyerOrgAddress, buyerOrgPhone: dto.buyerOrgPhone },
            ).catch(err => this.logger.error(`Failed to send invoice async: ${err.message}`));
            return { ...booking, checkoutUrl: null };
        }
    }

    // Cart booking — multi-items, guest or auth
    // Each item in the cart creates a SEPARATE booking record
    async createCartBooking(dto: {
        name: string;
        phone: string;
        email?: string;
        notes?: string;
        items: Array<{
            date: string;     // 'YYYY-MM-DD'
            time: string;     // 'HH:MM'
            duration: number; // hours
            serviceType: 'STUDIO' | 'LIVE_SERVICE' | 'PHOTOGRAPHER_SERVICE' | 'EDIT_SERVICE' | 'BUNDLE_SERVICE';
            serviceId: number;
            unitPrice: number;
            serviceName?: string;
        }>;
        paymentType?: 'qpay' | 'invoice';
        userId?: number;
    }) {
        const clientBaseUrl = process.env.CLIENT_URL || 'https://xtudio-six.vercel.app';
        const createdBookings: any[] = [];

        const studioSchedules = dto.items
            .filter(item => item.serviceType === 'STUDIO')
            .map(item => this.publicStudioSchedule(item));
        await this.withStudioLocks(studioSchedules.map(schedule => schedule.studioId), async db => {
            for (const schedule of studioSchedules) {
                await this.requireStudioAvailability(db, schedule);
            }

            const user = await this.resolveGuestUser(db, dto);
            // Create a SEPARATE booking for each cart item
            for (const item of dto.items) {
                const bookingDate = item.date.slice(0, 10);
                // Build startTime/endTime as plain strings to avoid timezone issues.
                // Шөнө дамнасан үед 24 цагийн модулиар нормчилно (ж: 22:00 + 4ц → "02:00:00")
                const startTime = normalizeTime(item.time);
                const endTime = minutesToTime(toMinutes(item.time) + Math.round(item.duration * 60));
                const total = item.unitPrice * item.duration;

                const bookingItemData: any = {
                    itemType: item.serviceType as ItemType,
                    quantity: item.duration,
                    unitPrice: item.unitPrice,
                    totalPrice: total,
                    bookingDate,
                    startTime,
                    endTime,
                };

                switch (item.serviceType) {
                    case 'STUDIO':
                        bookingItemData.studioId = item.serviceId;
                        break;
                    case 'LIVE_SERVICE':
                        bookingItemData.liveServiceId = item.serviceId;
                        break;
                    case 'PHOTOGRAPHER_SERVICE':
                        bookingItemData.photographerServiceId = item.serviceId;
                        break;
                    case 'EDIT_SERVICE':
                        bookingItemData.editServiceId = item.serviceId;
                        break;
                    case 'BUNDLE_SERVICE':
                        bookingItemData.bundleServiceId = item.serviceId;
                        break;
                }

                const booking = await db.booking.create({
                    data: {
                        userId: user.id,
                        totalAmount: total,
                        notes: dto.notes,
                        items: { create: [bookingItemData] },
                    },
                    include: { items: true }
                });

                createdBookings.push({ booking, item, total });
            }
        });

        const totalAmount = createdBookings.reduce((sum, b) => sum + b.total, 0);
        const firstBooking = createdBookings[0].booking;

        // Per-item schedule for the admin notification email
        const cartSchedule = createdBookings.map(b => ({
            date: b.booking.items[0]?.bookingDate,
            startTime: b.booking.items[0]?.startTime,
            endTime: b.booking.items[0]?.endTime,
            // Label each line with its service only when there is more than one
            serviceName: createdBookings.length > 1 ? (b.item.serviceName || b.item.serviceType) : undefined,
        }));

        // Invoice path — send one combined invoice PDF
        if (dto.paymentType === 'invoice') {
            const invoiceItems = createdBookings.map(b => ({
                description: b.item.serviceName || b.item.serviceType,
                quantity: 1,
                unitPrice: b.total,
                totalPrice: b.total,
            }));
            this.sendInvoiceForBooking(
                firstBooking.id, dto.name, dto.email, dto.phone,
                invoiceItems, new Date().toISOString().slice(0, 10),
            ).catch(err => this.logger.error(`Failed to send invoice async: ${err.message}`));

            // Notify admin: new invoice request (cart)
            const serviceList = createdBookings.map(b => b.item.serviceName || b.item.serviceType).join(', ');
            this.adminNotificationService.createNotification(
                'NEW_INVOICE_REQUEST',
                `Шинэ нэхэмжлэх хүсэлт: ${dto.name} — ${serviceList} (${totalAmount.toLocaleString()}₮)`,
                firstBooking.id,
            ).catch(() => {});

            // Email admin: cart invoice
            this.mailService.sendNewOrderNotificationToAdmin(
                firstBooking.id, dto.name, dto.phone, `[НЭХЭМЖЛЭХ] ${serviceList}`, totalAmount,
                cartSchedule,
            ).catch(() => {});

            return { ...firstBooking, checkoutUrl: null, bookingIds: createdBookings.map(b => b.booking.id) };
        }

        // QPay path — create one Byl checkout for the combined amount
        try {
            const serviceList = createdBookings.map(b => b.item.serviceName || b.item.serviceType).join(', ');
            const paymentDescription = `${serviceList} | ${dto.phone} | ${dto.email || 'no-email'} | Захиалга #${createdBookings.map(b => b.booking.id).join(',')}`;

            const checkout = await this.bylPayment.createCheckout({
                bookingId: firstBooking.id,
                amount: totalAmount,
                serviceName: `XTUDIO багц (${createdBookings.length} үйлчилгээ)`,
                items: createdBookings.map(b => ({
                    name: `${b.item.serviceName || b.item.serviceType} | ${dto.phone} | ${dto.email || 'no-email'} | Захиалга #${b.booking.id}`,
                    amount: b.total,
                    quantity: 1,
                })),
                quantity: 1,
                customerEmail: dto.email,
                successUrl: `${clientBaseUrl}/booking/success?bookingId=${firstBooking.id}`,
                cancelUrl: `${clientBaseUrl}/booking/cancel`,
                description: paymentDescription,
            });

            // Save checkout ID — store other booking IDs for group confirmation
            const otherBookingIds = createdBookings.slice(1).map(b => b.booking.id);
            await this.prisma.payment.create({
                data: {
                    bookingId: firstBooking.id,
                    invoiceId: String(checkout.checkoutId),
                    amount: totalAmount,
                    status: 'UNPAID',
                    linkedBookingIds: otherBookingIds.length > 0 ? JSON.stringify(otherBookingIds) : null,
                }
            });

            // Notify admin: new cart order
            this.adminNotificationService.createNotification(
                'NEW_ORDER',
                `Шинэ захиалга: ${dto.name} — ${serviceList} (${totalAmount.toLocaleString()}₮)`,
                firstBooking.id,
            ).catch(() => {});

            // Email admin: cart order
            this.mailService.sendNewOrderNotificationToAdmin(
                firstBooking.id, dto.name, dto.phone, serviceList, totalAmount,
                cartSchedule,
            ).catch(() => {});

            return { ...firstBooking, checkoutUrl: checkout.checkoutUrl, bookingIds: createdBookings.map(b => b.booking.id) };
        } catch (error) {
            // Byl failed — send invoice PDF by email instead
            const invoiceItems = createdBookings.map(b => ({
                description: b.item.serviceName || b.item.serviceType,
                quantity: 1,
                unitPrice: b.total,
                totalPrice: b.total,
            }));
            this.sendInvoiceForBooking(
                firstBooking.id, dto.name, dto.email, dto.phone,
                invoiceItems, createdBookings[0]?.item.date || new Date().toISOString().slice(0, 10),
            ).catch(err => this.logger.error(`Failed to send invoice async: ${err.message}`));
            return { ...firstBooking, checkoutUrl: null, bookingIds: createdBookings.map(b => b.booking.id) };
        }
    }

    // ─── Private: send invoice PDF email ────────────────────────────────────
    private async sendInvoiceForBooking(
        bookingId: number,
        buyerName: string,
        buyerEmail: string | undefined,
        buyerPhone: string,
        items: { description: string; quantity: number; unitPrice: number; totalPrice: number }[],
        invoiceDate: string,
        buyerOrgInfo?: { buyerOrg?: string; buyerOrgReg?: string; buyerOrgAddress?: string; buyerOrgPhone?: string },
    ) {
        if (!buyerEmail || !buyerEmail.includes('@')) {
            this.logger.warn(`No valid email for booking #${bookingId} (email: ${buyerEmail}), skipping`);
            return;
        }

        const invoiceData = {
            invoiceNumber: String(bookingId).padStart(5, '0'),
            invoiceDate,
            payByDate: '5 хоног',
            sellerName: process.env.COMPANY_NAME || 'Отек менежмент ХХК',
            sellerAddress: process.env.COMPANY_ADDRESS || 'Улаанбаатар хот',
            sellerPhone: process.env.COMPANY_PHONE || '95905686',
            sellerBank: process.env.COMPANY_BANK || 'Голомт банк',
            sellerBank2: process.env.COMPANY_BANK2 || 'М банк',
            sellerAccount: process.env.COMPANY_ACCOUNT || 'MN-61001500 – 2025138994',
            sellerAccount2: process.env.COMPANY_ACCOUNT2 || 'MN-85003900 - 8000666677',
            sellerReg: process.env.COMPANY_REG || '6959709',
            // Buyer details — use org data if passed, fallback to personal info
            buyerName: buyerOrgInfo?.buyerOrg ? buyerOrgInfo.buyerOrg : buyerName,
            buyerEmail,
            buyerPhone: buyerOrgInfo?.buyerOrgPhone || buyerPhone,
            buyerReg: buyerOrgInfo?.buyerOrgReg || '',
            buyerAddress: buyerOrgInfo?.buyerOrgAddress || '',
            // Store original person name for greeting
            buyerPersonName: buyerName,
            items,
        };

        const total = items.reduce((s, i) => s + i.totalPrice, 0);
        const subject = `Нэхэмжлэх #${invoiceData.invoiceNumber} — XTUDIO`;

        // Build HTML body (always available)
        const htmlBody = `
            <div style="font-family:Arial,sans-serif;color:#222;max-width:620px;margin:0 auto">
                <h2 style="color:#e11d48">XTUDIO — Нэхэмжлэх</h2>
                <p>Сайн байна уу, <b>${buyerName}</b>!</p>
                <p>Таны <b>₮${total.toLocaleString()}</b> дүнтэй нэхэмжлэхийг хавсаргав (PDF хавсарлаасаа харна уу).</p>
                <p>Нэхэмжлэхийн дугаар: <b>#${invoiceData.invoiceNumber}</b></p>
                <p>Банк: <b>${invoiceData.sellerBank}</b>, Данс: <b>${invoiceData.sellerAccount}</b></p>
                <p>Холбоо барих: <b>${invoiceData.sellerPhone}</b></p>
                <hr style="border:none;border-top:1px solid #eee;margin:16px 0">
                ${this.invoiceService.generateInvoiceHtml(invoiceData)}
            </div>`;

        // Try to generate PDF, fall back to HTML-only if it fails
        let pdfBuffer: Buffer | null = null;
        try {
            pdfBuffer = await this.invoiceService.generateInvoicePdf(invoiceData);
            this.logger.log(`PDF generated for booking #${bookingId}, size=${pdfBuffer.length}`);
        } catch (pdfErr) {
            this.logger.error(`PDF generation failed for #${bookingId}: ${pdfErr.message}`);
        }

        try {
            if (pdfBuffer) {
                await this.mailService.sendInvoiceEmail(buyerEmail, subject, htmlBody, pdfBuffer, `invoice-${bookingId}.pdf`);
            } else {
                // HTML-only fallback (no attachment)
                await this.mailService.sendInvoiceEmail(buyerEmail, subject, htmlBody, null, null);
            }
            this.logger.log(`Invoice email sent to ${buyerEmail} for booking #${bookingId}`);
        } catch (mailErr) {
            this.logger.error(`SMTP failed for booking #${bookingId}: ${mailErr.message}`);
        }
    }

    /**
     * Байгаа хэрэглэгчийн холбоо барих мэдээллийг админы оруулсан утгаар шинэчилнэ.
     * Хоосон талбарыг алгасна; и-мэйл нь өөр хэрэглэгчид бүртгэлтэй бол
     * (email нь unique) алгасаж, захиалга үүсгэх үйлдлийг зогсоохгүй.
     */
    private async syncUserContact(
        user: { id: number; username: string; email: string; phone: string | null },
        dto: { name?: string; phone?: string; email?: string },
        db: Prisma.TransactionClient = this.prisma,
    ): Promise<void> {
        const patch: any = {};
        if (dto.name && dto.name !== user.username) patch.username = dto.name;
        if (dto.phone && dto.phone !== user.phone) patch.phone = dto.phone;
        if (dto.email && dto.email !== user.email) {
            const taken = await db.user.findFirst({
                where: { email: dto.email, NOT: { id: user.id } },
                select: { id: true },
            });
            if (!taken) patch.email = dto.email;
        }
        if (Object.keys(patch).length === 0) return;
        await db.user.update({ where: { id: user.id }, data: patch });
    }

    // Manual booking creation (for Admin use)
    async createManualBooking(dto: {
        userId?: number;   // Бүртгэлтэй хэрэглэгчийг сонгосон бол түүний ID
        name: string;
        phone: string;
        email?: string;
        date: string;     // 'YYYY-MM-DD'
        endDate?: string; // Explicit end date for a manual studio rental
        startTime: string; // 'HH:MM'
        endTime: string;   // 'HH:MM'
        serviceType: 'STUDIO' | 'LIVE_SERVICE' | 'PHOTOGRAPHER_SERVICE' | 'EDIT_SERVICE';
        serviceId: number;
        totalAmount: number;
        status: BookingStatus;
        paymentStatus: 'UNPAID' | 'PAID' | 'REFUNDED';
        notes?: string;
    }) {
        const bookingDate = dto.date?.slice(0, 10);
        const bookingEndDate = this.studioEndDate(bookingDate, dto.endDate, dto.serviceType);
        const startTime = normalizeTime(dto.startTime);
        const endTime = normalizeTime(dto.endTime);
        const schedule = { studioId: dto.serviceId, bookingDate, bookingEndDate, startTime, endTime };
        if (dto.serviceType === 'STUDIO') {
            this.checkBookingDate(bookingDate);
            this.checkStudioTimes(dto.startTime, dto.endTime);
        }
        const durationHours = this.bookingHours(bookingDate, startTime, endTime, bookingEndDate);

        const itemData: Prisma.BookingItemUncheckedCreateWithoutBookingInput = {
            itemType: dto.serviceType as ItemType,
            quantity: Math.max(1, Math.round(durationHours)),
            unitPrice: dto.totalAmount / durationHours,
            totalPrice: dto.totalAmount,
            bookingDate,
            bookingEndDate,
            startTime,
            endTime,
        };

        if (dto.serviceType === 'STUDIO') itemData.studioId = dto.serviceId;
        if (dto.serviceType === 'LIVE_SERVICE') itemData.liveServiceId = dto.serviceId;
        if (dto.serviceType === 'PHOTOGRAPHER_SERVICE') itemData.photographerServiceId = dto.serviceId;
        if (dto.serviceType === 'EDIT_SERVICE') itemData.editServiceId = dto.serviceId;

        return this.withStudioLocks(dto.serviceType === 'STUDIO' ? [dto.serviceId] : [], async db => {
            if (dto.serviceType === 'STUDIO' && ACTIVE_STUDIO_STATUSES.includes(dto.status ?? 'PENDING')) {
                await this.requireStudioAvailability(db, schedule);
            }

            // Find or create user.
            // 1) Админ бүртгэлтэй хэрэглэгчийг сонгосон бол шууд түүгээр холбоно
            // 2) Үгүй бол утсаар нь хайна (давхардсан хэрэглэгч үүсэхээс сэргийлнэ)
            // 3) Олдохгүй бол шинээр үүсгэнэ
            let user = dto.userId
                ? await db.user.findUnique({ where: { id: Number(dto.userId) } })
                : null;
            if (dto.userId && !user) {
                throw new NotFoundException(`User with ID ${dto.userId} not found`);
            }
            if (!user) {
                user = await db.user.findFirst({ where: { phone: dto.phone } });
            }
            if (!user) {
                user = await db.user.create({
                    data: {
                        username: dto.name,
                        email: dto.email || `guest_${dto.phone}@xtudio.guest`,
                        phone: dto.phone,
                        passwordHash: 'GUEST',
                    }
                });
            } else {
                // Байгаа хэрэглэгч дээр админы өөрчилсөн мэдээллийг шинэчилнэ
                await this.syncUserContact(user, dto, db);
            }

            return db.booking.create({
                data: {
                    userId: user.id,
                    totalAmount: dto.totalAmount,
                    notes: dto.notes,
                    status: dto.status,
                    paymentStatus: dto.paymentStatus,
                    items: { create: [itemData] },
                },
                include: { items: true, user: true },
            });
        });
    }

    private formatServiceDetails(items: any[]): string {
        if (!items || items.length === 0) return 'Тодорхойгүй';
        
        return items.map(item => {
            let name = 'Үйлчилгээ';
            if (item.itemType === 'STUDIO') name = 'Студи';
            else if (item.itemType === 'LIVE_SERVICE') name = 'Шууд дамжуулалт';
            else if (item.itemType === 'PHOTOGRAPHER_SERVICE') name = 'Зурагчин';
            else if (item.itemType === 'EDIT_SERVICE') name = 'Видео эдит';
            else if (item.itemType === 'BUNDLE_SERVICE') name = 'Багц';
            
            if (item.studio?.name) name = item.studio.name;
            else if (item.liveService?.name) name = item.liveService.name;
            else if (item.bundleService?.name) name = item.bundleService.name;
            
            let timeStr = item.bookingDate || '';
            if (item.startTime && item.endTime) {
                const endDate = item.bookingEndDate ? `${item.bookingEndDate} ` : '';
                timeStr += ` ${item.startTime.substring(0, 5)} – ${endDate}${item.endTime.substring(0, 5)}`;
            }
            return `• ${name} (${timeStr})`;
        }).join('<br/>');
    }

    private getLinkedBookingIds(value: string | null): number[] {
        if (!value) return [];
        try {
            const ids: unknown = JSON.parse(value);
            return Array.isArray(ids) ? ids.filter(id => Number.isInteger(id) && id > 0) : [];
        } catch {
            return [];
        }
    }

    // Confirm payment from webhook
    async confirmPayment(bylCheckoutId: string) {
        // Find payment by Byl checkout ID (stored as invoiceId)
        const payment = await this.prisma.payment.findUnique({
            where: { invoiceId: bylCheckoutId },
            include: { booking: { include: { user: true, items: true } } },
        });

        if (!payment) {
            throw new NotFoundException(`Payment with Byl checkout ID ${bylCheckoutId} not found`);
        }

        const ids = [payment.bookingId, ...this.getLinkedBookingIds(payment.linkedBookingIds)];

        const { wasAlreadyPaid, updatedBooking, requiresReview } = await this.prisma.$transaction(async db => {
            const changed = await db.payment.updateMany({
                where: { id: payment.id, status: { not: 'PAID' } },
                data: { status: 'PAID', paidAt: new Date() },
            });
            const bookingIds = [...new Set(ids)].sort((a, b) => a - b);
            await db.$queryRaw`SELECT id FROM bookings WHERE id IN (${Prisma.join(bookingIds)}) ORDER BY id FOR UPDATE`;
            const bookings = await db.booking.findMany({ where: { id: { in: bookingIds } }, include: { items: true } });
            const reopening = bookings.filter(booking =>
                booking.status === 'CANCELLED' && booking.items.some(item => item.studioId !== null),
            );
            if (changed.count === 0) {
                const updatedBooking = await db.booking.findUniqueOrThrow({
                    where: { id: payment.bookingId },
                    include: { user: true, items: true },
                });
                return { wasAlreadyPaid: true, updatedBooking, requiresReview: reopening.length > 0 };
            }
            await this.lockStudios(db, reopening.flatMap(booking =>
                booking.items.flatMap(item => item.studioId === null ? [] : [item.studioId]),
            ));

            const reviewIds = new Set<number>();
            for (const booking of reopening) {
                if (await this.hasStudioConflictOnReopen(db, booking)) reviewIds.add(booking.id);
            }

            for (const booking of bookings) {
                const completedStudio = booking.status === 'COMPLETED' && booking.items.some(item => item.studioId !== null);
                await db.booking.update({
                    where: { id: booking.id },
                    data: {
                        paymentStatus: 'PAID',
                        status: reviewIds.has(booking.id) || completedStudio ? booking.status : 'CONFIRMED',
                    },
                });
            }
            const updatedBooking = await db.booking.findUniqueOrThrow({
                where: { id: payment.bookingId },
                include: { user: true, items: true },
            });
            return { wasAlreadyPaid: changed.count === 0, updatedBooking, requiresReview: reviewIds.size > 0 };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

        // Send success email only if payment was NOT already paid before this call
        if (!wasAlreadyPaid && !requiresReview && updatedBooking.user?.email) {
            this.mailService.sendOrderConfirmationEmail(
                updatedBooking.user.email,
                updatedBooking.id,
                updatedBooking.user.username,
                Number(updatedBooking.totalAmount),
                this.formatServiceDetails(updatedBooking.items)
            ).catch(err => this.logger.error(`Async email failed: ${err.message}`));
        }

        // Notify admin: payment confirmed
        if (!wasAlreadyPaid) {
            this.adminNotificationService.createNotification(
                'PAYMENT_CONFIRMED',
                requiresReview
                    ? `Төлбөр орсон ч студийн захиалга давхардсан байна. #ORD-${payment.bookingId.toString().padStart(4, '0')}`
                    : `Төлбөр амжилттай: Захиалга #ORD-${payment.bookingId.toString().padStart(4, '0')} (${Number(payment.amount).toLocaleString()}₮)`,
                payment.bookingId,
            ).catch(() => {});
        }

        return { success: true, bookingId: payment.bookingId, requiresReview };
    }

    // Verify payment status from Byl.mn API and confirm if paid
    async verifyAndConfirmPayment(bookingId: number) {
        // Find the payment record for this booking
        const payment = await this.prisma.payment.findFirst({
            where: { bookingId },
            include: { booking: { include: { user: true, items: true } } },
        });

        if (!payment) {
            throw new NotFoundException(`Payment for booking #${bookingId} not found`);
        }

        // Already paid — webhook already confirmed, just send confirmation email if needed
        if (payment.status === 'PAID') {
            const cancelledStudio = await this.prisma.booking.findFirst({
                where: {
                    id: { in: [bookingId, ...this.getLinkedBookingIds(payment.linkedBookingIds)] },
                    status: 'CANCELLED',
                    items: { some: { itemType: 'STUDIO' } },
                },
                select: { id: true },
            });
            if (cancelledStudio) return { success: true, bookingId, alreadyPaid: true, requiresReview: true };
            // Ensure success email is sent (in case webhook confirmed but email failed)
            const booking = (payment as any).booking;
            if (booking?.user?.email) {
                await this.mailService.sendOrderConfirmationEmail(
                    booking.user.email,
                    bookingId,
                    booking.user.username,
                    Number(booking.totalAmount),
                    this.formatServiceDetails(booking.items || []),
                ).catch(err => this.logger.warn(`Email resend failed for booking #${bookingId}: ${err.message}`));
            }
            return { success: true, bookingId, alreadyPaid: true };
        }

        // Check status from Byl.mn API
        const bylStatus = await this.bylPayment.getCheckoutStatus(payment.invoiceId);
        const statusStr = bylStatus?.status?.toLowerCase();

        if (statusStr === 'complete' || statusStr === 'paid' || statusStr === 'success') {
            // Confirm the payment (will also send email)
            return this.confirmPayment(payment.invoiceId);
        }

        return {
            success: false,
            bookingId,
            bylStatus: bylStatus.status,
            message: `Checkout status: ${bylStatus.status}`,
        };
    }

    // Get booked time slots for a service on a given date
    async getBookedSlots(
        serviceType: 'STUDIO' | 'LIVE_SERVICE' | 'PHOTOGRAPHER_SERVICE' | 'EDIT_SERVICE',
        serviceId: number,
        date: string, // 'YYYY-MM-DD'
    ): Promise<string[]> {
        const bookingDate = date?.slice(0, 10);
        this.checkBookingDate(bookingDate);
        const prevDate = shiftDate(bookingDate, -1);
        const where: Prisma.BookingItemWhereInput = serviceType === 'STUDIO'
            ? this.studioItemsInWindow(serviceId, bookingDate, bookingDate)
            : {
                itemType: serviceType,
                bookingDate: { in: [prevDate, bookingDate] },
                booking: { status: 'CONFIRMED', paymentStatus: 'PAID' },
                startTime: { not: null },
                endTime: { not: null },
            };
        if (serviceType === 'LIVE_SERVICE') where.liveServiceId = serviceId;
        if (serviceType === 'PHOTOGRAPHER_SERVICE') where.photographerServiceId = serviceId;
        if (serviceType === 'EDIT_SERVICE') where.editServiceId = serviceId;

        const items = await this.prisma.bookingItem.findMany({
            where,
            select: { bookingDate: true, bookingEndDate: true, startTime: true, endTime: true },
        });
        const spans = items.flatMap(item => item.startTime && item.endTime
            ? [bookingSpan(item.bookingDate, item.startTime, item.endTime, item.bookingEndDate)]
            : []);
        const midnight = Date.parse(`${bookingDate}T00:00:00Z`) / 60000;
        const bookedTimes: string[] = [];

        for (let minute = 0; minute < 1440; minute += 30) {
            const start = midnight + minute;
            if (spans.some(span => overlaps(span, { start, end: start + 30 }))) {
                bookedTimes.push(minutesToTime(minute).slice(0, 5));
            }
        }
        return bookedTimes;
    }

    // Update booking status
    async updateStatus(id: number, status: BookingStatus) {
        const { previousStatus, updated } = await this.prisma.$transaction(async db => {
            await db.$queryRaw`SELECT id FROM bookings WHERE id = ${id} FOR UPDATE`;
            const booking = await db.booking.findUnique({ where: { id }, include: { items: true } });
            if (!booking) throw new NotFoundException(`Booking with ID ${id} not found`);

            if (ACTIVE_STUDIO_STATUSES.includes(status) && !ACTIVE_STUDIO_STATUSES.includes(booking.status)) {
                await this.lockStudios(db, booking.items.flatMap(item => item.studioId === null ? [] : [item.studioId]));
                if (await this.hasStudioConflictOnReopen(db, booking)) {
                    throw new ConflictException('Сонгосон хугацаанд студи захиалгатай байна.');
                }
            }
            const updated = await db.booking.update({
                where: { id },
                data: { status },
                include: { user: true, items: true },
            });
            return { previousStatus: booking.status, updated };
        }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });

        // Trigger an admin notification when an order is cancelled
        if (status === 'CANCELLED') {
            await this.adminNotificationService.createNotification(
                'ORDER_CANCELLED',
                `Захиалга ORD-${id.toString().padStart(4, '0')} цуцлагдлаа`,
                id
            );

            // Email admin: order cancelled
            this.mailService.sendOrderCancelledEmail(
                id,
                updated.user?.username || 'Хэрэглэгч',
                Number(updated.totalAmount ?? 0),
            ).catch(() => {});
        }

        // Send confirmation email when status is set to CONFIRMED
        if (status === 'CONFIRMED' && previousStatus !== 'CONFIRMED' && updated.user?.email) {
            await this.mailService.sendOrderConfirmationEmail(
                updated.user.email,
                updated.id,
                updated.user.username,
                Number(updated.totalAmount),
                this.formatServiceDetails(updated.items)
            );
        }

        return updated;
    }

    // Update internal notes for a booking from admin
    async updateNotes(id: number, notes: string) {
        const booking = await this.prisma.booking.findUnique({ where: { id } });

        if (!booking) {
            throw new NotFoundException(`Booking with ID ${id} not found`);
        }

        const updated = await this.prisma.booking.update({
            where: { id },
            data: { notes },
            include: {
                user: true,
                items: true,
            }
        });

        return updated;
    }

    // Update custom payment status from admin
    async updatePaymentStatus(id: number, paymentStatus: PaymentStatus) {
        const booking = await this.prisma.booking.findUnique({ where: { id }, include: { user: true, items: true } });

        if (!booking) {
            throw new NotFoundException(`Booking with ID ${id} not found`);
        }

        const updated = await this.prisma.booking.update({
            where: { id },
            data: { paymentStatus },
            include: {
                user: true,
                items: true,
            }
        });

        if (paymentStatus === 'PAID' && booking.paymentStatus !== 'PAID') {
            if (updated.user?.email) {
                await this.mailService.sendOrderConfirmationEmail(
                    updated.user.email,
                    updated.id,
                    updated.user.username,
                    Number(updated.totalAmount),
                    this.formatServiceDetails(updated.items)
                );
            }
        }

        return updated;
    }

    // Admin update booking
    async updateBookingDetails(id: number, dto: any) {
        return this.prisma.$transaction(async db => {
            await db.$queryRaw`SELECT id FROM bookings WHERE id = ${id} FOR UPDATE`;
            const booking = await db.booking.findUnique({
                where: { id },
                include: { user: true, items: true },
            });
            if (!booking) throw new NotFoundException(`Booking with ID ${id} not found`);

            const item = booking.items[0];
            if (item) {
                const serviceType = dto.serviceType ?? item.itemType;
                const studioId = serviceType === 'STUDIO' ? Number(dto.serviceId ?? item.studioId) : null;
                const bookingDate = dto.date ? dto.date.slice(0, 10) : item.bookingDate;
                const bookingEndDate = this.studioEndDate(
                    bookingDate,
                    dto.endDate !== undefined ? dto.endDate : item.bookingEndDate,
                    serviceType,
                );
                if (bookingEndDate && !item.bookingEndDate) {
                    throw new BadRequestException('Олон өдрийн студийн захиалгыг гараар шинээр бүртгэнэ.');
                }
                const startTime = dto.startTime ? normalizeTime(dto.startTime) : item.startTime;
                const endTime = dto.endTime ? normalizeTime(dto.endTime) : item.endTime;
                const scheduleChanged = bookingDate !== item.bookingDate || bookingEndDate !== item.bookingEndDate
                    || startTime !== item.startTime || endTime !== item.endTime || studioId !== item.studioId;
                const reopens = !ACTIVE_STUDIO_STATUSES.includes(booking.status);
                if (studioId !== null && (scheduleChanged || reopens)) {
                    this.checkBookingDate(bookingDate);
                    this.checkStudioTimes(dto.startTime ?? startTime, dto.endTime ?? endTime);
                    if (ACTIVE_STUDIO_STATUSES.includes(dto.status ?? booking.status)) {
                        await this.lockStudios(db, [studioId]);
                        await this.requireStudioAvailability(db, {
                            studioId, bookingDate, bookingEndDate, startTime: startTime!, endTime: endTime!,
                        }, id);
                    }
                }

                const data: Prisma.BookingItemUncheckedUpdateInput = {};
                if (dto.date) data.bookingDate = bookingDate;
                if (dto.endDate !== undefined) data.bookingEndDate = bookingEndDate;
                if (dto.startTime) data.startTime = startTime;
                if (dto.endTime) data.endTime = endTime;

                if (dto.totalAmount !== undefined) data.totalPrice = dto.totalAmount;
                if (startTime && endTime && (dto.startTime || dto.endTime || dto.endDate !== undefined || dto.totalAmount !== undefined)) {
                    const hours = this.bookingHours(bookingDate, startTime, endTime, bookingEndDate);
                    data.quantity = Math.max(1, Math.round(hours));
                    data.unitPrice = Number(dto.totalAmount ?? item.totalPrice) / hours;
                }

                if (dto.serviceType) {
                    data.itemType = dto.serviceType;
                    data.studioId = studioId;
                    data.liveServiceId = serviceType === 'LIVE_SERVICE' ? Number(dto.serviceId) : null;
                    data.photographerServiceId = serviceType === 'PHOTOGRAPHER_SERVICE' ? Number(dto.serviceId) : null;
                    data.editServiceId = serviceType === 'EDIT_SERVICE' ? Number(dto.serviceId) : null;
                    data.bundleServiceId = serviceType === 'BUNDLE_SERVICE' ? Number(dto.serviceId) : null;
                }
                if (Object.keys(data).length) {
                    await db.bookingItem.update({ where: { id: item.id }, data });
                }
            }

            const targetUserId = dto.userId ? Number(dto.userId) : booking.userId;
            const targetUser = targetUserId === booking.userId
                ? booking.user
                : await db.user.findUnique({ where: { id: targetUserId } });
            if (!targetUser) throw new NotFoundException(`User with ID ${targetUserId} not found`);
            await this.syncUserContact(targetUser, dto, db);

            return db.booking.update({
                where: { id },
                data: {
                    userId: targetUserId,
                    totalAmount: dto.totalAmount,
                    notes: dto.notes,
                    status: dto.status,
                    paymentStatus: dto.paymentStatus,
                },
                include: { user: true, items: true },
            });
        }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    }

    // Delete booking completely (Admin hard delete)
    async deleteBooking(id: number) {
        const booking = await this.prisma.booking.findUnique({ where: { id } });
        if (!booking) {
            throw new NotFoundException(`Booking with ID ${id} not found`);
        }
        return this.prisma.booking.delete({ where: { id } });
    }
}
