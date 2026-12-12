// All money in the program is stored as a whole number of "minor units"
// (1 unit = 100 of the shop's money). 20,000.50 is stored as 2000050.
// Whole numbers avoid rounding mistakes that decimals cause.

export function parseMoney(input) {
  const text = String(input ?? '').trim().replace(/,/g, '');
  if (!/^\d+(\.\d{1,2})?$/.test(text)) {
    throw new Error(`Invalid amount "${input}". Use numbers like 20000 or 20000.50`);
  }
  const [whole, fraction = ''] = text.split('.');
  return Number(whole) * 100 + Number((fraction + '00').slice(0, 2));
}

export function formatMoney(minor) {
  const sign = minor < 0 ? '-' : '';
  const abs = Math.abs(Math.round(minor));
  const whole = Math.floor(abs / 100).toLocaleString('en-US');
  const cents = String(abs % 100).padStart(2, '0');
  return `${sign}${whole}.${cents}`;
}
