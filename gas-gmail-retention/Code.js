/**
 * Eye Of Ru Enterprises — Automated 24-Month Gmail Lead Email Retention
 *
 * SECURITY ARCHITECTURE:
 * - Standalone PRIVATE script (no Web App deployed — zero external HTTP surface).
 * - Preserves least-privilege `gmail.send`-only scope on the public ingestion webhook.
 * - Moves `[New Inquiry]` (and legacy `[NEW LEAD]`) alerts and `We received your inquiry`
 *   confirmation receipts older than 700 days (~23 months) to Gmail Trash on the 1st of each
 *   month, so Gmail's 30-day Trash auto-purge permanently deletes them at 730 days (24 months)
 *   in accordance with Privacy Policy Section 2.3.
 * - Any thread labeled `Active-Client` is excluded so active client engagement
 *   correspondence is preserved per Privacy Policy Section 2.3.
 */

var EXEMPT_LABEL_NAME = "Active-Client";
var RETENTION_SEARCH_QUERY =
  'in:anywhere -in:trash -label:Active-Client subject:("[New Inquiry]" OR "[NEW LEAD]" OR "We received your inquiry") older_than:700d';

/**
 * Monthly scheduled handler: moves expired non-client inquiry threads to Trash in 100-thread batches.
 */
function purgeExpiredLeadEmails() {
  var totalTrashed = 0;
  var maxBatches = 5; // Up to 500 threads per monthly run

  for (var i = 0; i < maxBatches; i++) {
    var threads = GmailApp.search(RETENTION_SEARCH_QUERY, 0, 100);
    if (!threads || threads.length === 0) {
      break;
    }
    GmailApp.moveThreadsToTrash(threads);
    totalTrashed += threads.length;
    if (threads.length < 100) {
      break;
    }
  }

  Logger.log("Gmail 24-month retention sweep complete. Threads moved to Trash: " + totalTrashed);
  return { trashedCount: totalTrashed, query: RETENTION_SEARCH_QUERY };
}

/**
 * Run ONCE in the Apps Script Editor to:
 * 1. Provision the `Active-Client` Gmail label (if not already present).
 * 2. Schedule `purgeExpiredLeadEmails` on the 1st of each month (~3 AM ET).
 */
function installGmailRetentionTrigger() {
  var label = GmailApp.getUserLabelByName(EXEMPT_LABEL_NAME);
  if (!label) {
    GmailApp.createLabel(EXEMPT_LABEL_NAME);
    Logger.log("Created Gmail label: " + EXEMPT_LABEL_NAME);
  }

  var triggers = ScriptApp.getProjectTriggers();
  for (var t = 0; t < triggers.length; t++) {
    if (triggers[t].getHandlerFunction() === "purgeExpiredLeadEmails") {
      ScriptApp.deleteTrigger(triggers[t]);
    }
  }

  ScriptApp.newTrigger("purgeExpiredLeadEmails")
    .timeBased()
    .onMonthDay(1)
    .atHour(3)
    .create();

  Logger.log("Monthly Gmail 24-month retention trigger installed.");
}
