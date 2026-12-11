import prisma from '../prisma';
import { DisputeService } from './dispute.service';
import { isLateHalfdayExempt } from '../constants/attendance.constants';

/** Converts "HH:MM" (24h) or "h:mm am/pm" to minutes since midnight. NaN if unparsable. */
export function timeToMinutes(timeStr: string): number {
  if (!timeStr) return 0;
  const normalized = timeStr.toLowerCase().replace(/\s+/g, '');
  const isPM = normalized.includes('pm');
  const isAM = normalized.includes('am');
  const timeOnly = normalized.replace(/[ap]m/g, '');
  const [hoursStr, minutesStr] = timeOnly.split(':');
  let hours = parseInt(hoursStr, 10);
  const minutes = parseInt(minutesStr, 10) || 0;
  if (isPM && hours < 12) hours += 12;
  if (isAM && hours === 12) hours = 0;
  return hours * 60 + minutes;
}

export class AbsenceService {
  private static getUtcDateKey(date: Date): string {
    return date.toISOString().split('T')[0];
  }

  private static getCanonicalUtcDate(dateRaw: Date): Date {
    return new Date(`${this.getUtcDateKey(dateRaw)}T12:00:00.000Z`);
  }

  private static getUtcDayWindow(dateRaw: Date) {
    const dateKey = this.getUtcDateKey(dateRaw);
    return {
      startOfWindow: new Date(`${dateKey}T00:00:00.000Z`),
      endOfWindow: new Date(`${dateKey}T23:59:59.999Z`)
    };
  }

  /**
   * Inclusive-day range bounds. Attendance records are keyed at canonical noon
   * UTC on their calendar day, so a `lte` bound must reach end-of-day or the
   * last day of the range (e.g. last day of month) is silently excluded.
   */
  private static getUtcDayStart(dateRaw: Date): Date {
    return this.getUtcDayWindow(dateRaw).startOfWindow;
  }

  private static getUtcDayEnd(dateRaw: Date): Date {
    return this.getUtcDayWindow(dateRaw).endOfWindow;
  }

  private static formatAttendanceClockTime(date: Date): string {
    return date.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
      timeZone: 'Asia/Karachi'
    });
  }

  /**
   * Helper function to convert time HH:MM to comparable format
   */
  public static timeToMinutes(timeStr: string): number {
    return timeToMinutes(timeStr);
  }

  /**
   * Check absences for a specific date and process leave deductions
   * @param checkDate - The date to check for absences (defaults to yesterday)
   */
  static async processDailyAbsences(checkDate?: Date) {
    const targetDate = checkDate || new Date();
    if (!checkDate) {
      targetDate.setUTCDate(targetDate.getUTCDate() - 1); // Check yesterday by default
    }

    const { startOfWindow, endOfWindow } = this.getUtcDayWindow(targetDate);

    try {
      // Get all users
      const allUsers = await prisma.user.findMany({
        where: { role: 'employee' },
        include: {
          department: {
            include: {
              shift: true
            }
          }
        }
      });

      let processedCount = 0;

      for (const user of allUsers) {
        // Check if user has any attendance logs for the target date
        const attendanceLogs = await prisma.attendanceLog.findMany({
          where: {
            user_id: user.id,
            timestamp: {
              gte: startOfWindow,
              lte: endOfWindow
            }
          }
        });

        if (attendanceLogs.length === 0) {
          await this.processAttendance(user.id, targetDate, user.monthly_salary, (user as any).department?.shift, user.department_id);
          processedCount++;
        } else {
          // Process attendance with times and status calculation
          await this.calculateAndRecordAttendance(user.id, targetDate, attendanceLogs, user.monthly_salary, (user as any).department?.shift, user.department_id);
          processedCount++;
        }
      }

      return {
        message: `Processed attendance for ${processedCount} users on ${targetDate.toDateString()}`,
        processedCount,
        checkDate: targetDate
      };

    } catch (error) {
      console.error('Error processing daily absences:', error);
      throw new Error('Failed to process daily absences');
    }
  }

  /**
   * Run real-time sync for specific users who just registered a biometric punch.
   * Processes the UTC calendar date(s) present in the incoming logs.
   */
  static async processLiveSync(userIds: string[], targetDate: Date | Date[] = new Date()) {
    try {
      const targetDates = Array.isArray(targetDate) ? targetDate : [targetDate];
      const uniqueDateKeys = [...new Set(targetDates.map((date) => this.getUtcDateKey(date)))];

      const usersToSync = await prisma.user.findMany({
        where: { id: { in: userIds } },
        include: {
          department: {
            include: {
              shift: true
            }
          }
        }
      });

      let processedCount = 0;

      for (const user of usersToSync) {
        for (const dateKey of uniqueDateKeys) {
          const date = new Date(`${dateKey}T12:00:00.000Z`);
          const { startOfWindow, endOfWindow } = this.getUtcDayWindow(date);

          const attendanceLogs = await prisma.attendanceLog.findMany({
            where: {
              user_id: user.id,
              timestamp: { gte: startOfWindow, lte: endOfWindow }
            }
          });

          if (attendanceLogs.length > 0) {
            await this.calculateAndRecordAttendance(user.id, date, attendanceLogs, user.monthly_salary, (user as any).department?.shift, user.department_id);
            processedCount++;
          }
        }
      }

      console.log(`Live sync completed: updated ${processedCount} user/date attendance records.`);
    } catch (error) {
      console.error('Error during live sync processing:', error);
    }
  }

  /**
   * Scan for any 'pending' records from past dates and finalize them (absent/leave)
   */
  static async processMissedAbsences() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const staleRecords = await prisma.attendanceRecord.findMany({
      where: {
        status: 'pending',
        date: { lt: today }
      },
      include: {
        user: {
          include: {
            department: {
              include: { shift: true }
            }
          }
        }
      }
    });

    console.log(`[AbsenceService] Found ${staleRecords.length} stale pending records to finalize.`);

    for (const record of staleRecords) {
      try {
        console.log(`[AbsenceService] Finalizing past record for user ${record.user_id} on ${record.date.toDateString()}`);

        const { startOfWindow, endOfWindow } = this.getUtcDayWindow(record.date);

        const logs = await prisma.attendanceLog.findMany({
          where: {
            user_id: record.user_id,
            timestamp: { gte: startOfWindow, lte: endOfWindow }
          }
        });

        if (logs.length > 0) {
          await this.calculateAndRecordAttendance(record.user_id, record.date, logs, record.user.monthly_salary, record.user.department?.shift, record.user.department_id);
        } else {
          await this.processAttendance(record.user_id, record.date, record.user.monthly_salary, record.user.department?.shift, record.user.department_id);
        }
      } catch (err) {
        console.error(`Failed to finalize stale record ${record.id}:`, err);
      }
    }

    return staleRecords.length;
  }

  /**
   * Calculate and record attendance status based on check-in/check-out times
   * For each user per day: First timestamp = check-in, Last timestamp = check-out
   */
  private static async calculateAndRecordAttendance(userId: string, targetDateRaw: Date, attendanceLogs: any[], monthlySalary: number, userShift?: any, departmentId?: number | null) {
    try {
      const date = this.getCanonicalUtcDate(targetDateRaw);
      const exemptFromLateHalfday = isLateHalfdayExempt(userId);

      // Use provided shift or fallback to first shift
      const shift = userShift || await prisma.shift.findFirst();

      if (!shift) {
        console.warn(`No shift configuration found`);
        return;
      }

      // Filter logs by status: 0 represents Check-In, 1 represents Check-Out
      const inLogs = attendanceLogs.filter(l => l.status === 0).sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
      const outLogs = attendanceLogs.filter(l => l.status === 1).sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

      const checkInLog = inLogs.length > 0 ? inLogs[0] : null;
      const checkOutLog = outLogs.length > 0 ? outLogs[outLogs.length - 1] : null;

      // If no explicit status logs exist, fallback to earliest/latest chronological punches
      // as a safety measure for other devices or legacy logs.
      let checkInTime: string | null = null;
      let checkOutTime: string | null = null;

      if (checkInLog) {
        checkInTime = this.formatAttendanceClockTime(checkInLog.timestamp);
      } else if (attendanceLogs.length > 0) {
        // Fallback to earliest punch if no explicit "In" status found, BUT DO NOT use a checkout log as an IN log
        const firstPunch = [...attendanceLogs].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime())[0];
        if (firstPunch.status !== 1) {
          checkInTime = this.formatAttendanceClockTime(firstPunch.timestamp);
        }
      }

      if (checkOutLog) {
        checkOutTime = this.formatAttendanceClockTime(checkOutLog.timestamp);
      } else if (attendanceLogs.length > 1) {
        // Fallback to latest punch only if multiple punches exist, BUT DO NOT use a checkin log as an OUT log
        const sorted = [...attendanceLogs].sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
        const lastPunch = sorted[sorted.length - 1];
        const firstPunchOffset = checkInLog ? checkInLog.timestamp.getTime() : sorted[0].timestamp.getTime();

        if (lastPunch.status !== 0 && lastPunch.timestamp.getTime() !== firstPunchOffset) {
          checkOutTime = this.formatAttendanceClockTime(lastPunch.timestamp);
        }
      }

      // Determine if it's today
      const now = new Date();
      const todayStr = this.getUtcDateKey(now);
      const isToday = date.toISOString().startsWith(todayStr);

      // Determine if weekend
      const dayOfWeek = date.getUTCDay();
      const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;

      // Determine status based on Rules
      let status = 'present';
      let shiftType: 'day' | 'night' = 'day';

      if (isWeekend) {
        status = 'weekend';
      } else if (!checkInTime && !checkOutTime) {
        // Rule 1 & 2 Logic (No punches)
        if (isToday) {
          status = 'pending';
        } else {
          // Rule 2: Past date with no punches, must check leave bank
          return await this.processAttendance(userId, date, monthlySalary, shift, departmentId);
        }
      } else if (checkInTime) {
        // Rule 3: Has check-in
        shiftType = this.determineShiftType(checkInTime, shift);
        status = this.determineAttendanceStatus(checkInTime, shift, shiftType, exemptFromLateHalfday);
      } else if (checkOutTime) {
        // Only check-out exists
        status = 'present';
      }

      // Ensure mutually exclusive logic, isLate and isHalfday directly map from the status
      let isLate = status === 'late';
      let isHalfday = status === 'halfday';

      // Check if record already exists for this user and date
      const existingRecord = await prisma.attendanceRecord.findUnique({
        where: {
          user_id_date: {
            user_id: userId,
            date: date
          }
        }
      });

      if (existingRecord) {
        // ZK Teco Priority Strategy: If fingerprint punch exists, strictly override existing app punch.
        let finalCheckIn = checkInTime ? checkInTime : existingRecord.check_in_time;
        let finalCheckOut = checkOutTime ? checkOutTime : existingRecord.check_out_time;
        let finalCheckInSource = checkInTime ? 'fp' : existingRecord.check_in_source;
        let finalCheckOutSource = checkOutTime ? 'fp' : existingRecord.check_out_source;

        // Recalculate status based on the merged earliest check-in, but never
        // overwrite a day that holiday processing has already finalized.
        let finalStatus = status;
        if (existingRecord.status === 'holiday') {
          finalStatus = 'holiday';
        } else if (finalCheckIn && !isWeekend) {
          const currentShiftType = this.determineShiftType(finalCheckIn, shift);
          finalStatus = this.determineAttendanceStatus(finalCheckIn, shift, currentShiftType, exemptFromLateHalfday);
        }

        isLate = finalStatus === 'late';
        isHalfday = finalStatus === 'halfday';

        if (existingRecord.status === 'leave') {
          // A real punch arrived for a day marked 'leave'. Refund ONLY a legacy
          // automatic deduction (ledger CONSUMPTION row for this date), once.
          // Approved-leave days have no such row and get no refund.
          const dateKey = this.getUtcDateKey(date);
          const consumption = await prisma.leaveLedger.findFirst({
            where: {
              user_id: userId,
              transaction_type: 'CONSUMPTION',
              idempotency_key: { endsWith: `-${dateKey}-LEAVE_CONSUMPTION` }
            },
            orderBy: { id: 'desc' }
          });

          if (consumption) {
            const leaveTypeId = consumption.leave_type_id;
            const punchKey = `${userId}-${leaveTypeId}-${dateKey}-LEAVE_REVERSAL`;
            const holidayKey = `${userId}-${leaveTypeId}-${dateKey}-HOLIDAY_REVERSAL`;

            await prisma.$transaction(async (tx) => {
              const alreadyReversed = await tx.leaveLedger.findFirst({
                where: { idempotency_key: { in: [punchKey, holidayKey] } }
              });
              if (alreadyReversed) return;

              await tx.leaveLedger.create({
                data: {
                  user_id: userId,
                  leave_type_id: leaveTypeId,
                  transaction_type: 'REVERSAL',
                  amount: 1,
                  idempotency_key: punchKey,
                  notes: `Reversal: auto-deducted for ${dateKey} before punch synced`,
                  created_by_type: 'SYSTEM'
                }
              });
            });
          }
        }

        await prisma.attendanceRecord.update({
          where: { id: existingRecord.id },
          data: {
            check_in_time: finalCheckIn,
            check_out_time: finalCheckOut,
            check_in_source: finalCheckInSource,
            check_out_source: finalCheckOutSource,
            status: finalStatus,
            is_late: isLate,
            is_halfday: isHalfday
          }
        });
      } else {
        // Create new record
        await prisma.attendanceRecord.create({
          data: {
            user_id: userId,
            date: date,
            check_in_time: checkInTime,
            check_out_time: checkOutTime,
            check_in_source: checkInTime ? 'fp' : null,
            check_out_source: checkOutTime ? 'fp' : null,
            status: status,
            is_late: isLate,
            is_halfday: isHalfday
          }
        });
      }

      await prisma.deduction.deleteMany({
        where: {
          user_id: userId,
          date: date,
          type: { in: ['late', 'half-day', 'absent'] }
        }
      });

      // Create deduction records if applicable
      if (isLate) {
        const amount = await DisputeService.calculateDeductionAmount('late', monthlySalary, date, departmentId);
        if (amount > 0) {
          await prisma.deduction.create({
            data: {
              user_id: userId,
              date: date,
              type: 'late',
              amount: amount
            }
          });
        }
      }

      if (isHalfday) {
        const amount = await DisputeService.calculateDeductionAmount('half-day', monthlySalary, date, departmentId);
        if (amount > 0) {
          await prisma.deduction.create({
            data: {
              user_id: userId,
              date: date,
              type: 'half-day',
              amount: amount
            }
          });
        }
      }
    } catch (error) {
      console.error(`Error calculating attendance for user ${userId}:`, error);
    }
  }

  /**
   * Determine shift type based on check-in time
   * Day shift: check-in in morning/early afternoon (08:00-12:00)
   * Night shift: check-in in evening/night (18:00-23:59)
   */
  public static determineShiftType(checkInTime: string, shift: any): 'day' | 'night' {
    if (shift?.shiftid && String(shift.shiftid).toLowerCase().includes('night')) {
      return 'night';
    }

    if (shift?.checkin && shift?.checkout) {
      const shiftCheckInMinutes = this.timeToMinutes(shift.checkin);
      const shiftCheckOutMinutes = this.timeToMinutes(shift.checkout);

      if (shiftCheckInMinutes >= 13 * 60 || shiftCheckOutMinutes <= shiftCheckInMinutes) {
        return 'night';
      }

      return 'day';
    }

    const checkInMinutes = this.timeToMinutes(checkInTime);

    // If check-in is before 13:00 (1 PM), it's day shift
    if (checkInMinutes < 13 * 60) {
      return 'day';
    }
    return 'night';
  }

  public static getAdjustedMinutes(timeStr: string, shiftType: 'day' | 'night'): number {
    const minutes = this.timeToMinutes(timeStr);
    // For night shift, early morning hours (00:00 to 11:59 AM) logically occur AFTER the evening check-in time.
    if (shiftType === 'night' && minutes < 720) {
      return minutes + 1440; // Add 24 hours to ensure mathematical continuity
    }
    return minutes;
  }

  public static determineAttendanceStatus(
    checkInTime: string | null,
    shift: any,
    shiftType: 'day' | 'night',
    exemptFromLateHalfday = false
  ): string {
    if (!checkInTime) return 'present'; // Fallback for punch anomalies
    if (exemptFromLateHalfday) return 'present';

    const checkInMins = this.getAdjustedMinutes(checkInTime, shiftType);
    const halfdayMins = this.getAdjustedMinutes(shift.halfday, shiftType);
    const lateMins = this.getAdjustedMinutes(shift.latetiming, shiftType);

    if (checkInMins > halfdayMins) {
      return 'halfday';
    } else if (checkInMins > lateMins) {
      return 'late';
    } else {
      return 'present';
    }
  }

  /**
   * Find the default leave type for a user: first active policy, or fall back to leave type id=1.
   */
  private static async getDefaultLeaveTypeId(userId: string): Promise<number> {
    const policy = await prisma.employeeLeavePolicy.findFirst({
      where: { user_id: userId, effective_to: null },
      orderBy: { leave_type_id: 'asc' }
    });
    return policy?.leave_type_id ?? 1;
  }

  /**
   * Process absence for a specific user on a specific date (no attendance logs)
   */
  private static async processAttendance(userId: string, targetDateRaw: Date, monthlySalary: number, userShift?: any, departmentId?: number | null) {
    const date = this.getCanonicalUtcDate(targetDateRaw);

    // Use provided shift or fallback to first shift
    const shift = userShift || await prisma.shift.findFirst();

    // Check if it's a weekend BEFORE deducting leaves or marking absent
    const dayOfWeek = date.getUTCDay();
    if (dayOfWeek === 0 || dayOfWeek === 6) {
      const weekendRec = await prisma.attendanceRecord.findUnique({
        where: { user_id_date: { user_id: userId, date: date } }
      });

      if (!weekendRec) {
        await prisma.attendanceRecord.create({
          data: {
            user_id: userId,
            status: 'weekend',
            date: date,
            is_late: false,
            is_halfday: false
          }
        });
      } else if (weekendRec.check_in_time === null && weekendRec.check_out_time === null) {
        await prisma.attendanceRecord.update({
          where: { id: weekendRec.id },
          data: { status: 'weekend', is_late: false, is_halfday: false }
        });
      }
      // If check_in/out already set (employee worked on weekend), preserve them.
      return; // Skip leave deduction and absence marking entirely
    }

    // This function can be invoked repeatedly for the same user/date (the 5-minute
    // cron reprocesses "yesterday" every cycle until the date rolls over). If the
    // record has already been finalized (anything other than 'pending'), stop here —
    // otherwise every repeated call would deduct another leave.
    const existingRec = await prisma.attendanceRecord.findUnique({
      where: { user_id_date: { user_id: userId, date: date } }
    });

    if (existingRec && existingRec.status !== 'pending') {
      return;
    }

    // Clean up previous deductions for this specific date and user to avoid duplicates or orphaned deductions
    await prisma.deduction.deleteMany({
      where: {
        user_id: userId,
        date: date
      }
    });

    // Compare target date against TODAY in Karachi timezone (independent of Windows system clock)
    const todayStr = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Karachi" });
    const isToday = date.toISOString().startsWith(todayStr);

    // Policy: a past working day with no punches is ALWAYS 'absent' (salary deduction).
    // Leave is only consumed through approved leave requests, never automatically.
    const status: 'absent' | 'pending' = isToday ? 'pending' : 'absent';

    // Create or finalize the attendance record — but PRESERVE existing check-in/out
    // times (set by the Electron desktop monitor) if they already exist.
    if (!existingRec) {
      // No record at all — create a fresh one
      await prisma.attendanceRecord.create({
        data: {
          user_id: userId,
          status: status,
          date: date,
          is_late: false,
          is_halfday: false
        }
      });
    } else if (existingRec.check_in_time === null && existingRec.check_out_time === null) {
      // Record exists as 'pending' with no punches yet — finalize it.
      await prisma.attendanceRecord.update({
        where: { id: existingRec.id },
        data: {
          status: status,
          is_late: false,
          is_halfday: false
        }
      });
    }
    // If check_in_time or check_out_time already has a value, leave the record untouched.

    if (status === 'absent') {
      const amount = await DisputeService.calculateDeductionAmount('absent', monthlySalary, date, departmentId);
      if (amount > 0) {
        await prisma.deduction.create({
          data: {
            user_id: userId,
            date: date,
            type: 'absent',
            amount: amount
          }
        });
      }
    }
  }

  /**
   * Process attendance for a range of dates
   */
  static async processDateRange(startDate: Date, endDate: Date) {
    const dates: Date[] = [];
    let current = this.getCanonicalUtcDate(startDate);

    const end = this.getCanonicalUtcDate(endDate);

    while (current <= end) {
      dates.push(new Date(current));
      current.setUTCDate(current.getUTCDate() + 1);
    }

    console.log(`Processing ${dates.length} days...`);
    const results = [];

    for (const date of dates) {
      console.log(`Processing ${date.toISOString().split('T')[0]}...`);
      const result = await this.processDailyAbsences(date);
      results.push(result);
    }

    return results;
  }

  /**
   * Get attendance records for a specific user
   */
  static async getUserAttendances(userId: string, startDate?: Date, endDate?: Date, status?: string, page: number = 1, limit: number = 20) {
    const whereClause: any = { user_id: userId };

    if (startDate || endDate) {
      whereClause.date = {};
      if (startDate) whereClause.date.gte = this.getUtcDayStart(startDate);
      if (endDate) whereClause.date.lte = this.getUtcDayEnd(endDate);
    }

    if (status && status !== 'all') {
      whereClause.status = status;
    } else {
      whereClause.status = { notIn: ['pending', 'weekend'] };
    }

    const skip = (page - 1) * limit;

    const [records, total] = await Promise.all([
      prisma.attendanceRecord.findMany({
        where: whereClause,
        include: {
          user: {
            select: {
              id: true,
              name: true
            }
          }
        },
        orderBy: {
          date: 'desc'
        },
        skip,
        take: limit
      }),
      prisma.attendanceRecord.count({ where: whereClause })
    ]);

    return { records, total };
  }

  /**
   * Get all attendance records with optional date range
   */
  static async getAllAttendances(startDate?: Date, endDate?: Date, status?: string, userId?: string, page: number = 1, limit: number = 20) {
    const whereClause: any = {};

    if (userId && userId !== 'all') {
      whereClause.user_id = userId;
    }

    if (startDate || endDate) {
      whereClause.date = {};
      if (startDate) whereClause.date.gte = this.getUtcDayStart(startDate);
      if (endDate) whereClause.date.lte = this.getUtcDayEnd(endDate);
    }

    if (status && status !== 'all') {
      whereClause.status = status;
    } else {
      whereClause.status = { notIn: ['pending', 'weekend'] };
    }
    
    const skip = (page - 1) * limit;

    const [records, total] = await Promise.all([
      prisma.attendanceRecord.findMany({
        where: whereClause,
        include: {
          user: {
            select: {
              id: true,
              name: true
            }
          }
        },
        orderBy: {
          date: 'desc'
        },
        skip,
        take: limit
      }),
      prisma.attendanceRecord.count({ where: whereClause })
    ]);

    return { records, total };
  }

  /**
   * Get leave bank records for a user (all leave types, with automatic monthly reset)
   */
  static async getUserLeaveBank(userId: string, leaveTypeId?: number) {
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true }
    });

    if (!user) {
      throw new Error(`User ${userId} not found`);
    }

    const whereClause: any = { user_id: userId };
    if (leaveTypeId) {
      whereClause.leave_type_id = leaveTypeId;
    }

    let leaveBankRecords = await prisma.leaveBank.findMany({
      where: whereClause,
      include: {
        user: {
          select: {
            id: true,
            name: true
          }
        },
        leave_type: {
          select: {
            id: true,
            name: true,
            is_paid: true
          }
        }
      }
    });

    // Auto-create records for leave types the user doesn't have yet
    if (!leaveTypeId) {
      const allLeaveTypes = await prisma.leaveType.findMany();
      const existingTypeIds = leaveBankRecords.map(lb => lb.leave_type_id);

      for (const lt of allLeaveTypes) {
        if (!existingTypeIds.includes(lt.id)) {
          const newRecord = await prisma.leaveBank.create({
            data: {
              user_id: userId,
              leave_type_id: lt.id,
              leaves_remaining: 0,
              last_reset_month: currentMonth
            },
            include: {
              user: {
                select: { id: true, name: true }
              },
              leave_type: {
                select: { id: true, name: true, is_paid: true }
              }
            }
          });
          leaveBankRecords.push(newRecord);
        }
      }
    }

    // Process monthly resets
    const processedBanks = [];
    for (const lb of leaveBankRecords) {
      if (lb.last_reset_month !== currentMonth) {
        const updated = await prisma.leaveBank.update({
          where: { user_id_leave_type_id: { user_id: userId, leave_type_id: lb.leave_type_id } },
          data: {
            last_reset_month: currentMonth
          },
          include: {
            user: {
              select: { id: true, name: true }
            },
            leave_type: {
              select: { id: true, name: true, is_paid: true }
            }
          }
        });
        processedBanks.push(updated);
      } else {
        processedBanks.push(lb);
      }
    }

    if (leaveTypeId) {
      return processedBanks[0] || null;
    }
    return processedBanks;
  }

  /**
   * Get all leave bank records
   */
  static async getAllLeaveBanks() {
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

    let leaveBanks = await prisma.leaveBank.findMany({
      include: {
        user: {
          select: {
            id: true,
            name: true
          }
        },
        leave_type: {
          select: {
            id: true,
            name: true,
            is_paid: true
          }
        }
      }
    });

    // For users without leave bank records, create them for all leave types
    const allUsers = await prisma.user.findMany({
      select: { id: true }
    });
    const allLeaveTypes = await prisma.leaveType.findMany();

    const existingKeys = new Set(leaveBanks.map(lb => `${lb.user_id}-${lb.leave_type_id}`));

    for (const user of allUsers) {
      for (const lt of allLeaveTypes) {
        const key = `${user.id}-${lt.id}`;
        if (!existingKeys.has(key)) {
          const newLeaveBank = await prisma.leaveBank.create({
            data: {
              user_id: user.id,
              leave_type_id: lt.id,
              leaves_remaining: 0,
              last_reset_month: currentMonth
            },
            include: {
              user: {
                select: { id: true, name: true }
              },
              leave_type: {
                select: { id: true, name: true, is_paid: true }
              }
            }
          });
          leaveBanks.push(newLeaveBank);
          existingKeys.add(key);
        }
      }
    }

    // Process resets
    const processedBanks = [];
    for (const lb of leaveBanks) {
      if (lb.last_reset_month !== currentMonth) {
        const updated = await prisma.leaveBank.update({
          where: { user_id_leave_type_id: { user_id: lb.user_id, leave_type_id: lb.leave_type_id } },
          data: {
            last_reset_month: currentMonth
          },
          include: {
            user: {
              select: { id: true, name: true }
            },
            leave_type: {
              select: { id: true, name: true, is_paid: true }
            }
          }
        });
        processedBanks.push(updated);
      } else {
        processedBanks.push(lb);
      }
    }

    return processedBanks;
  }

  /**
   * Update leave bank for a user (admin function)
   */
  static async updateLeaveBank(userId: string, leavesRemaining: number, leaveTypeId: number = 1) {
    if (!Number.isFinite(leavesRemaining)) {
      throw new Error('INVALID_LEAVES');
    }

    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO leave_bank (user_id, leave_type_id, leaves_remaining)
        VALUES (${userId}, ${leaveTypeId}, 0)
        ON CONFLICT (user_id, leave_type_id) DO NOTHING
      `;

      const rows: any[] = await tx.$queryRaw`
        SELECT leaves_remaining FROM leave_bank
        WHERE user_id = ${userId} AND leave_type_id = ${leaveTypeId}
        FOR UPDATE
      `;
      const current = Number(rows[0]?.leaves_remaining ?? 0);
      const delta = Math.round((leavesRemaining - current) * 100) / 100;

      if (delta !== 0) {
        await tx.leaveLedger.create({
          data: {
            user_id: userId,
            leave_type_id: leaveTypeId,
            transaction_type: 'ADJUSTMENT',
            amount: delta,
            idempotency_key: `SET_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${userId}_${leaveTypeId}`,
            notes: `Leave bank set to ${leavesRemaining}`,
            created_by_type: 'USER'
          }
        });
      }

      return tx.leaveBank.findUnique({
        where: { user_id_leave_type_id: { user_id: userId, leave_type_id: leaveTypeId } },
        include: {
          user: {
            select: {
              id: true,
              name: true
            }
          },
          leave_type: {
            select: {
              id: true,
              name: true,
              is_paid: true
            }
          }
        }
      });
    });
  }

  static async resetLeaveBank(userId: string, leaveTypeId: number = 1) {
    const policy = await prisma.employeeLeavePolicy.findFirst({
      where: { user_id: userId, leave_type_id: leaveTypeId, effective_to: null }
    });

    if (!policy) {
      throw new Error(`No active leave policy found for user ${userId}`);
    }

    return await this.updateLeaveBank(userId, Number(policy.accrual_rate), leaveTypeId);
  }

  /**
   * Deduct a fractional amount from a user's leave bank (employee self-service).
   * Throws 'INSUFFICIENT_LEAVES' if the user doesn't have enough leaves.
   * Deduction amounts: absent = 1.0, half-day = 0.5, late = 0.3
   */
  static async deductLeaveBank(userId: string, amount: number, reason: string = 'manual', recordDate?: Date, leaveTypeId: number = 1) {
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new Error('INVALID_AMOUNT');
    }

    const result = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        INSERT INTO leave_bank (user_id, leave_type_id, leaves_remaining)
        VALUES (${userId}, ${leaveTypeId}, 0)
        ON CONFLICT (user_id, leave_type_id) DO NOTHING
      `;

      const rows: any[] = await tx.$queryRaw`
        SELECT leaves_remaining FROM leave_bank
        WHERE user_id = ${userId} AND leave_type_id = ${leaveTypeId}
        FOR UPDATE
      `;
      const currentBalance = Number(rows[0]?.leaves_remaining ?? 0);

      if (currentBalance < amount) {
        throw new Error('INSUFFICIENT_LEAVES');
      }

      await tx.leaveLedger.create({
        data: {
          user_id: userId,
          leave_type_id: leaveTypeId,
          transaction_type: 'CONSUMPTION',
          amount: -amount,
          idempotency_key: `DEDUCT_${Date.now()}_${Math.random().toString(36).slice(2, 8)}_${userId}_${leaveTypeId}`,
          notes: `Deduction: ${reason}`,
          created_by_type: 'USER'
        }
      });

      const updated = await tx.leaveBank.findUnique({
        where: { user_id_leave_type_id: { user_id: userId, leave_type_id: leaveTypeId } },
        include: {
          user: {
            select: { id: true, name: true }
          },
          leave_type: {
            select: { id: true, name: true, is_paid: true }
          }
        }
      });

      return { updated, currentBalance };
    });

    const newBalance = result.updated?.leaves_remaining ?? 0;

    console.log(`[LeaveBank] Deducted ${amount} leaves from user ${userId} (type ${leaveTypeId}, reason: ${reason}). Balance: ${result.currentBalance} → ${newBalance}`);

    // 2. If a specific date is provided, clean up attendance and delete cash deductions
    if (recordDate) {
      const canonicalDate = this.getCanonicalUtcDate(new Date(recordDate));
      
      // Update AttendanceRecord to status 'leave'
      await prisma.attendanceRecord.updateMany({
        where: {
          user_id: userId,
          date: canonicalDate
        },
        data: {
          status: 'leave',
          is_late: false,
          is_halfday: false
        }
      });

      // Delete corresponding cash deduction records
      const deletedDeductions = await prisma.deduction.deleteMany({
        where: {
          user_id: userId,
          date: canonicalDate,
          type: { in: ['late', 'half-day', 'absent'] }
        }
      });

      console.log(`[LeaveBank] Attendance status set to 'leave' and deleted ${deletedDeductions.count} cash deductions for user ${userId} on date ${canonicalDate.toISOString().split('T')[0]}`);
    }

    return result.updated;
  }


  /**
   * Get attendance statistics for a user
   */
  static async getUserAttendanceStats(userId: string, startDate?: Date, endDate?: Date) {
    const { records } = await this.getUserAttendances(userId, startDate, endDate);

    const stats = {
      totalDays: records.length,
      presentDays: records.filter(a => a.status === 'present').length,
      lateDays: records.filter(a => a.is_late).length,
      halfdayDays: records.filter(a => a.is_halfday).length,
      leaveDays: records.filter(a => a.status === 'leave').length,
      absentDays: records.filter(a => a.status === 'absent').length
    };

    return stats;
  }

  /**
   * Backward compatibility: Keep old method names as aliases
   */
  static async getUserAbsences(userId: string, startDate?: Date, endDate?: Date) {
    const { records } = await this.getUserAttendances(userId, startDate, endDate);
    return records;
  }

  static async getAllAbsences(startDate?: Date, endDate?: Date) {
    const { records } = await this.getAllAttendances(startDate, endDate);
    return records;
  }

  static async getUserAbsenceStats(userId: string, startDate?: Date, endDate?: Date) {
    return this.getUserAttendanceStats(userId, startDate, endDate);
  }
}
