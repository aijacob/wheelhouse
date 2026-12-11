// Server-side password policy: length plus a check against the passwords
// attackers try first. The list is short on purpose; length does most of
// the work, and this catches the obvious long ones.

const COMMON = new Set(`
password password1 password12 password123 password1234 passw0rd passw0rd1 p@ssw0rd p@ssword
123456789 1234567890 12345678910 0123456789 9876543210 1111111111 0000000000 1234512345
qwertyuiop qwerty1234 qwerty12345 qwerty123456 1q2w3e4r5t 1qaz2wsx3edc asdfghjkl zxcvbnm123
iloveyou12 iloveyou123 letmein123 welcome123 welcome1234 trustno1234 sunshine12 princess12
football12 baseball12 dragon1234 monkey1234 superman12 batman1234 starwars12 whatever12
changeme123 administrator admin12345 admin123456 rootroot12 test123456 testtest12 secret1234
abcdefghij abcd123456 abc1234567 aaaaaaaaaa password!! wheelhouse wheelhouse1 wheelhouse123
`.split(/\s+/).filter(Boolean));

export function passwordProblem(password, { email = '', name = '' } = {}) {
  if (typeof password !== 'string' || password.length < 10) return 'Password must be at least 10 characters';
  if (password.length > 256) return 'Password is too long';
  const lower = password.toLowerCase();
  if (COMMON.has(lower)) return 'That password is too common. Try a short sentence instead.';
  if (/^(.)\1+$/.test(password)) return 'Avoid repeating one character';
  if (/^(?:0123456789|1234567890|abcdefghij|qwertyuiop)/i.test(password) && new Set(lower).size < 8) {
    return 'Avoid keyboard and number sequences';
  }
  const local = String(email).split('@')[0].toLowerCase();
  if (local.length >= 4 && lower.includes(local)) return 'Don’t use your email address in your password';
  const n = String(name).toLowerCase().replace(/\s+/g, '');
  if (n.length >= 4 && lower.replace(/\s+/g, '') === n) return 'Don’t use your name as your password';
  return null;
}
