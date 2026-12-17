import { SmsSource } from '@/types';

/**
 * The forwarding app on the phone sends every SMS, so the server decides what
 * is worth keeping. Only CBE, BOA and Telebirr messages are stored; anything
 * else is discarded before it touches the database.
 *
 * A message counts when either its sender or its wording identifies the bank
 * or wallet. Both checks are needed: the sender alone can be a plain number,
 * and the wording alone could appear in a personal text.
 */
export function detectSmsSource(sender: string, message: string): SmsSource | null {
  const from = sender.trim().toLowerCase();

  if (from === '127' || from.includes('telebirr') || /telebirr/i.test(message)) {
    return 'Telebirr';
  }
  if (
    from.includes('cbe') ||
    from.includes('commercial bank') ||
    /cbe\.com\.et|commercial bank of ethiopia/i.test(message)
  ) {
    return 'CBE';
  }
  if (
    from.includes('boa') ||
    from.includes('abyssinia') ||
    /bank of abyssinia|bankofabyssinia\.com/i.test(message)
  ) {
    return 'BOA';
  }
  return null;
}
