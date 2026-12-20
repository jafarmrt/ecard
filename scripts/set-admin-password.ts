/**
 * Set the admin password directly on the server (e.g. after upgrading, or if it was forgotten).
 *
 *   npm run admin:password -- "a-new-strong-password"
 *
 * Every logged-in admin session is signed out.
 */
import 'dotenv/config';
import { db, KNOWN_DEFAULT_PASSWORDS } from '../src/server/db.ts';
import { MIN_PASSWORD_LENGTH } from '../src/server/validation.ts';

const password = process.argv[2];
if (!password) {
  console.error('Usage: npm run admin:password -- "<new password, at least 10 characters>"');
  process.exit(1);
}
// Checked here too so the terminal gets English messages (the server's own messages are Persian, for the admin panel).
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`The new password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  process.exit(1);
}
if (KNOWN_DEFAULT_PASSWORDS.has(password)) {
  console.error('This password was public before and cannot be used.');
  process.exit(1);
}
try {
  db.setPassword(password);
  console.log('Admin password updated. All existing admin sessions were signed out.');
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}
