import { $ } from './util.js';
import { login, signup, loadState, isSignedIn } from './api.js';

let mode = 'signin';
let pending = null; // credentials waiting for a TOTP code

// Where to go after signing in. Only pages on this site, never a full URL.
const nextParam = new URLSearchParams(location.search).get('next') || '';
const next = /^checkout\?plan=(plus|pro)&interval=(monthly|yearly)$/.test(nextParam) ? nextParam : 'app.html';

await loadState();
if (isSignedIn()) location.replace(next);

const form = $('#auth-form');
const err = $('#auth-error');

function setMode(next) {
  mode = next;
  const up = mode === 'signup';
  $('#form-title').textContent = up ? 'Create your account' : 'Sign in';
  $('#form-sub').textContent = up ? 'One account for all your computers and phones.' : 'Sign in to reach your computers and phones.';
  $('#name-field').hidden = !up;
  $('#pw-hint').hidden = !up;
  form.password.autocomplete = up ? 'new-password' : 'current-password';
  $('#auth-submit').textContent = up ? 'Create account' : 'Sign in';
  $('#auth-switch').innerHTML = '';
  const btn = document.createElement('button');
  btn.className = 'link'; btn.type = 'button';
  btn.textContent = up ? 'Sign in instead' : 'Create an account';
  btn.onclick = () => setMode(up ? 'signin' : 'signup');
  $('#auth-switch').append(up ? 'Already have an account? ' : 'New to Wheelhouse? ', btn);
  err.hidden = true;
  (up ? form.name : form.email).focus();
}
$('#to-signup').onclick = () => setMode('signup');
if (location.hash === '#signup') setMode('signup');
if (new URLSearchParams(location.search).has('deleted')) {
  $('#form-sub').textContent = 'Your account and its devices were deleted.';
  history.replaceState(null, '', location.pathname);
}

function showError(el, message) { el.textContent = message; el.hidden = false; }

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  err.hidden = true;
  const email = form.email.value.trim();
  const password = form.password.value;
  if (!email || !email.includes('@')) return showError(err, 'Enter the email address for your account.');
  if (mode === 'signup' && password.length < 10) return showError(err, 'Use at least 10 characters for your password.');
  if (!password) return showError(err, 'Enter your password.');
  const btn = $('#auth-submit');
  btn.classList.add('busy');
  try {
    if (mode === 'signup') await signup(email, password, form.name.value.trim() || undefined);
    else await login(email, password);
    location.replace(next);
  } catch (e2) {
    if (e2.code === 'totp_required') {
      pending = { email, password };
      $('#step-credentials').hidden = true;
      $('#step-totp').hidden = false;
      $('#totp-form').totp.focus();
    } else {
      showError(err, e2.message);
    }
  } finally {
    btn.classList.remove('busy');
  }
});

$('#totp-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = e.target.totp.value.trim();
  const terr = $('#totp-error');
  terr.hidden = true;
  if (!code) return showError(terr, 'Enter the code from your authenticator app.');
  const btn = e.target.querySelector('button');
  btn.classList.add('busy');
  try {
    await login(pending.email, pending.password, code);
    location.replace(next);
  } catch (e2) {
    showError(terr, e2.message);
  } finally {
    btn.classList.remove('busy');
  }
});

$('#totp-back').onclick = () => {
  pending = null;
  $('#step-totp').hidden = true;
  $('#step-credentials').hidden = false;
  form.password.value = '';
};
