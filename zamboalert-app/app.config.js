// Wraps app.json (the source of every setting). Adds the Firebase file for
// push notifications only when there is one, so the app also builds without
// Firebase: alerts then work only while the app is running.
const fs = require('fs');
const path = require('path');

const GOOGLE_SERVICES_FILE = './google-services.json';

// EAS cloud builds do not upload the git-ignored file: there it comes from the
// EAS "file" environment variable GOOGLE_SERVICES_JSON, which holds its path.
function findGoogleServicesFile() {
  if (process.env.GOOGLE_SERVICES_JSON) return process.env.GOOGLE_SERVICES_JSON;
  return fs.existsSync(path.join(__dirname, GOOGLE_SERVICES_FILE)) ? GOOGLE_SERVICES_FILE : null;
}

module.exports = ({ config }) => {
  const googleServicesFile = findGoogleServicesFile();
  if (!googleServicesFile) return config;
  return { ...config, android: { ...config.android, googleServicesFile } };
};
