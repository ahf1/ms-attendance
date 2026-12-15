// Settings for the attendance app. Fill these in during setup (see SETUP.md).
window.APP_CONFIG = {
  // Google OAuth "Web application" client ID from Google Cloud Console.
  CLIENT_ID: "1057508526857-b4di5rki0c838qlmqj9b3bqv152tqdkn.apps.googleusercontent.com",

  // The spreadsheet that holds the roster ("MS Nordic Attendance Data").
  ROSTER_SPREADSHEET_ID: "1_W0lqtZ9oourD9iY4EsMRo0_HUYL6Zs_-u06YcbDg-o",
  // Columns: First Name, Last Initial, Group (row 1 = headers).
  ROSTER_RANGE: "'Roster'!A2:C",

  // The spreadsheet and tab the app writes attendance to.
  LOG_SPREADSHEET_ID: "1_W0lqtZ9oourD9iY4EsMRo0_HUYL6Zs_-u06YcbDg-o",
  LOG_SHEET: "Attendance Log",

  // How often to check for other coaches' changes while online (ms).
  POLL_MS: 15000
};
