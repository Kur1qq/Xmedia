import { Test } from '@nestjs/testing';
import { AdminNotificationService } from '../admin/admin-notification.service';
import { PrismaService } from '../prisma.service';
import { BookingsService } from './bookings.service';
import { BylPaymentService } from './byl-payment.service';
import { InvoiceService } from './invoice.service';
import { MailService } from './mail.service';

describe('BookingsService', () => {
  let service: BookingsService;
  const findMany = jest.fn();

  beforeEach(async () => {
    findMany.mockReset();
    const module = await Test.createTestingModule({
      providers: [
        BookingsService,
        { provide: PrismaService, useValue: { bookingItem: { findMany } } },
        { provide: BylPaymentService, useValue: {} },
        { provide: MailService, useValue: {} },
        { provide: InvoiceService, useValue: {} },
        { provide: AdminNotificationService, useValue: {} },
      ],
    }).compile();

    service = module.get(BookingsService);
  });

  it('blocks exactly the slots covered by a multi-day studio rental', async () => {
    findMany.mockResolvedValue([{
      bookingDate: '2027-01-30', bookingEndDate: '2027-02-02',
      startTime: '14:00:00', endTime: '01:00:00',
    }]);

    const firstDay = await service.getBookedSlots('STUDIO', 1, '2027-01-30');
    expect(firstDay).toHaveLength(20);
    expect(firstDay[0]).toBe('14:00');
    expect(await service.getBookedSlots('STUDIO', 1, '2027-01-31')).toHaveLength(48);
    expect(await service.getBookedSlots('STUDIO', 1, '2027-02-02')).toEqual(['00:00', '00:30']);
  });

  it('keeps overnight slots blocked for bookings saved before the end date field existed', async () => {
    findMany.mockResolvedValue([{
      bookingDate: '2027-02-01', bookingEndDate: null,
      startTime: '20:00:00', endTime: '01:00:00',
    }]);

    expect(await service.getBookedSlots('STUDIO', 1, '2027-02-02')).toEqual(['00:00', '00:30']);
  });
});
