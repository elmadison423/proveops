import { createClient } from "@supabase/supabase-js";

import { getDueMeters } from "@/lib/reports/getDueMeters";
import { generateMonthlyPdf } from "@/lib/reports/generateMonthlyPdf";
import { sendMonthlyEmail } from "@/lib/reports/sendMonthlyEmail";

const DEFAULT_TIME_ZONE = "America/Chicago";
const CATCH_UP_DAYS = 30;

// Keep this TRUE until all testing is complete.
// No customer emails will be sent while this is true.
const DRY_RUN = true;

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

function getDateParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  return Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );
}

function getDateKey(date, timeZone) {
  const parts = getDateParts(date, timeZone);

  return `${parts.year}-${parts.month}-${parts.day}`;
}

function getTimeKey(date, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);

  const values = Object.fromEntries(
    parts
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, part.value])
  );

  return `${values.hour}:${values.minute}`;
}

function getPreviousMonth(year, month) {
  const date = new Date(Date.UTC(year, month - 2, 1));

  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
  };
}

function getReportScheduleDate(
  organization,
  reportYear,
  reportMonth
) {
  const previousMonth = getPreviousMonth(
    reportYear,
    reportMonth
  );

  if (
    organization.monthly_report_schedule_type === "specific_day"
  ) {
    const selectedDay = Number(
      organization.monthly_report_day_of_month || 20
    );

    const lastDay = new Date(
      Date.UTC(
        previousMonth.year,
        previousMonth.month,
        0
      )
    ).getUTCDate();

    const day = Math.min(selectedDay, lastDay);

    return [
      previousMonth.year,
      String(previousMonth.month).padStart(2, "0"),
      String(day).padStart(2, "0"),
    ].join("-");
  }

  const daysBefore = Number(
    organization.monthly_report_days_before ?? 7
  );

  const targetDate = new Date(
    Date.UTC(reportYear, reportMonth - 1, 1)
  );

  targetDate.setUTCDate(
    targetDate.getUTCDate() - daysBefore
  );

  return [
    targetDate.getUTCFullYear(),
    String(targetDate.getUTCMonth() + 1).padStart(2, "0"),
    String(targetDate.getUTCDate()).padStart(2, "0"),
  ].join("-");
}

function getReportMonth(year, month) {
  const date = new Date(Date.UTC(year, month - 1, 1));

  return `${date.getUTCFullYear()}-${String(
    date.getUTCMonth() + 1
  ).padStart(2, "0")}`;
}

function getDateDifferenceInDays(startDate, endDate) {
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);

  return Math.round(
    (end.getTime() - start.getTime()) / 86400000
  );
}

function isValidTime(value) {
  if (!/^\d{2}:\d{2}$/.test(value)) {
    return false;
  }

  const [hours, minutes] = value.split(":").map(Number);

  return hours <= 23 && minutes <= 59;
}

async function getExistingReportLog(organizationId, reportMonth) {
  const { data, error } = await supabase
    .from("MonthlyReportLog")
    .select("id, sent_at")
    .eq("organization_id", organizationId)
    .eq("report_month", reportMonth)
    .maybeSingle();

  if (error) throw error;

  return data;
}

export async function GET(request) {
  const cronSecret = process.env.CRON_SECRET;
  const authorization = request.headers.get("authorization");

  if (
    !cronSecret ||
    authorization !== `Bearer ${cronSecret}`
  ) {
    return Response.json(
      { error: "Unauthorized" },
      { status: 401 }
    );
  }

  if (
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.SUPABASE_SERVICE_ROLE_KEY
  ) {
    return Response.json(
      {
        error: "Server database configuration is missing.",
      },
      { status: 500 }
    );
  }

  const now = new Date();

  try {
    const { data: organizations, error } = await supabase
      .from("Organizations")
      .select("*")
      .eq("monthly_report_enabled", true);

    if (error) throw error;

    const results = {
      organizationsChecked: organizations.length,
      emailsSent: 0,
      skipped: 0,
      failures: [],
      dryRun: DRY_RUN,
      dryRunReports: [],
    };

    for (const organization of organizations) {
      try {
        const timeZone =
          organization.monthly_report_timezone ||
          DEFAULT_TIME_ZONE;

        const today = getDateKey(now, timeZone);
        const currentTime = getTimeKey(now, timeZone);

        const sendTime = String(
          organization.monthly_report_send_time || "08:00"
        ).slice(0, 5);

        if (!isValidTime(sendTime)) {
          throw new Error(
            `Invalid monthly report send time: ${sendTime}`
          );
        }

        const dateParts = getDateParts(now, timeZone);

        const currentYear = Number(dateParts.year);
        const currentMonth = Number(dateParts.month);

        // Check the current report month and the upcoming
        // report month. This handles a missed report across
        // the boundary between two calendar months.
        const candidates = [
          {
            year: currentYear,
            month: currentMonth,
          },
          {
            year:
              currentMonth === 12
                ? currentYear + 1
                : currentYear,
            month:
              currentMonth === 12
                ? 1
                : currentMonth + 1,
          },
        ];

        const eligibleReports = [];

        for (const candidate of candidates) {
          const reportMonth = getReportMonth(
            candidate.year,
            candidate.month
          );

          const scheduledDate = getReportScheduleDate(
            organization,
            candidate.year,
            candidate.month
          );

          const daysSinceScheduled = getDateDifferenceInDays(
            scheduledDate,
            today
          );

          const scheduledTimeHasPassed =
            today > scheduledDate ||
            (today === scheduledDate &&
              currentTime >= sendTime);

          const withinCatchUpWindow =
            daysSinceScheduled >= 0 &&
            daysSinceScheduled <= CATCH_UP_DAYS;

          const existingLog = await getExistingReportLog(
            organization.id,
            reportMonth
          );

          eligibleReports.push({
            reportMonth,
            scheduledDate,
            daysSinceScheduled,
            scheduledTimeHasPassed,
            withinCatchUpWindow,
            existingLog,
            isDue:
              scheduledTimeHasPassed &&
              withinCatchUpWindow &&
              !existingLog,
          });
        }

        // Select the oldest eligible report first.
        // Never select a report that already has a log.
        const selectedReport = eligibleReports
          .filter((report) => report.isDue)
          .sort(
            (a, b) =>
              a.scheduledDate.localeCompare(b.scheduledDate)
          )[0];

        if (DRY_RUN) {
          results.dryRunReports.push({
            organizationId: organization.id,
            organizationName: organization.name,
            today,
            currentTime,
            sendTime,
            timeZone,
            candidates: eligibleReports.map((report) => ({
              reportMonth: report.reportMonth,
              scheduledDate: report.scheduledDate,
              daysSinceScheduled:
                report.daysSinceScheduled,
              scheduledTimeHasPassed:
                report.scheduledTimeHasPassed,
              withinCatchUpWindow:
                report.withinCatchUpWindow,
              alreadyLogged: Boolean(report.existingLog),
              isDue: report.isDue,
            })),
            selectedReportMonth:
              selectedReport?.reportMonth ?? null,
          });

          console.log("MONTHLY REPORT DRY RUN", {
            organizationId: organization.id,
            organizationName: organization.name,
            today,
            currentTime,
            sendTime,
            timeZone,
            selectedReportMonth:
              selectedReport?.reportMonth ?? null,
            candidates: eligibleReports.map((report) => ({
              reportMonth: report.reportMonth,
              scheduledDate: report.scheduledDate,
              daysSinceScheduled:
                report.daysSinceScheduled,
              isDue: report.isDue,
              alreadyLogged: Boolean(report.existingLog),
            })),
          });

          results.skipped++;
          continue;
        }

        if (!selectedReport) {
          results.skipped++;
          continue;
        }

        const reportMonth = selectedReport.reportMonth;

        // Reserve the organization/report month before sending.
        // The database unique index prevents duplicate reservations.
        const { data: reservation, error: reservationError } =
          await supabase
            .from("MonthlyReportLog")
            .insert({
              organization_id: organization.id,
              report_month: reportMonth,
              sent_at: null,
            })
            .select("id")
            .single();

        if (reservationError) {
          if (reservationError.code === "23505") {
            results.skipped++;
            continue;
          }

          throw reservationError;
        }

        let emailAttempted = false;

        try {
          const meters = await getDueMeters(
            organization.id,
            reportMonth,
            timeZone
          );

          if (!meters.length) {
            const { error: deleteError } = await supabase
              .from("MonthlyReportLog")
              .delete()
              .eq("id", reservation.id);

            if (deleteError) throw deleteError;

            results.skipped++;
            continue;
          }

          const pdf = generateMonthlyPdf(
            organization,
            meters,
            reportMonth,
            timeZone
          );

          emailAttempted = true;

          const { emailId, recipient } =
            await sendMonthlyEmail(
              organization,
              pdf,
              reportMonth
            );

          const { error: sentUpdateError } = await supabase
            .from("MonthlyReportLog")
            .update({
              sent_at: new Date().toISOString(),
            })
            .eq("id", reservation.id);

          if (sentUpdateError) {
            throw new Error(
              `Email accepted by Resend (${emailId}) for ${recipient}, ` +
              `but sent_at could not be recorded: ` +
              `${sentUpdateError.message}. Manual review required.`
            );
          }

          results.emailsSent++;

          console.log(
            `Monthly report accepted for ${organization.name}; ` +
            `month ${reportMonth}; recipient ${recipient}; ` +
            `email ID ${emailId}`
          );
        } catch (error) {
          console.error(
            `Monthly report failed for organization ${organization.id}:`,
            error
          );

          // Only release the reservation if the email helper
          // was never called. Otherwise, sending may have occurred.
          if (!emailAttempted) {
            const { error: deleteError } = await supabase
              .from("MonthlyReportLog")
              .delete()
              .eq("id", reservation.id);

            if (deleteError) {
              console.error(
                `Could not release reservation ${reservation.id}:`,
                deleteError
              );
            }
          }

          results.failures.push({
            organizationId: organization.id,
            organizationName: organization.name,
            error: error.message || "Unknown error",
            reviewRequired: emailAttempted,
          });
        }
      } catch (error) {
        console.error(
          `Monthly report failed for organization ${organization.id}:`,
          error
        );

        results.failures.push({
          organizationId: organization.id,
          organizationName: organization.name,
          error: error.message || "Unknown error",
        });
      }
    }

    return Response.json({
      success: results.failures.length === 0,
      mode: DRY_RUN
        ? "DRY RUN - NO EMAILS SENT"
        : "LIVE",
      ...results,
    });
  } catch (error) {
    console.error("Monthly report job failed:", error);

    return Response.json(
      {
        success: false,
        error:
          error.message || "Monthly report job failed",
      },
      { status: 500 }
    );
  }
}