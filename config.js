// Settings for the attendance app. See CLAUDE.md for how this fits together.
window.APP_CONFIG = {
  // Google OAuth "Web application" client ID from Google Cloud Console.
  CLIENT_ID: "1057508526857-b4di5rki0c838qlmqj9b3bqv152tqdkn.apps.googleusercontent.com",

  // The spreadsheet that holds the roster ("MS Nordic Attendance Data").
  ROSTER_SPREADSHEET_ID: "1_W0lqtZ9oourD9iY4EsMRo0_HUYL6Zs_-u06YcbDg-o",
  // Columns: First Name, Last Initial, Group, Level (HS or MS; blank = MS). Row 1 = headers.
  ROSTER_RANGE: "'Roster'!A2:D",

  // The spreadsheet and tab the app writes attendance to.
  LOG_SPREADSHEET_ID: "1_W0lqtZ9oourD9iY4EsMRo0_HUYL6Zs_-u06YcbDg-o",
  LOG_SHEET: "Attendance Log",
  // Tab (same spreadsheet) that holds each day's event name, type and location.
  EVENTS_SHEET: "Events",

  // How often to check for other coaches' changes while online (ms).
  POLL_MS: 15000
};
