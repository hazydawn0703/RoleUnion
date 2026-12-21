import { el, icon } from './ui.js';

const form = document.querySelector('#email-form');
const status = document.querySelector('#status');
const title = document.querySelector('#login-title');
const subtitle = document.querySelector('#login-subtitle');
const providers = document.querySelector('.provider-logins');
let step = 'email';
let email = '';
let token = '';
let busy = false;
let resendAt = 0;
let countdown;

async function request(action, data) {
  const response = await fetch('/apps/studio/api/email/' + action, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}

function field(label, name, props) {
  const input = el('input', { id: name, name, required: true, ...props });
  if (props.type !== 'password') return el('label', {}, el('span', {}, label), input);

  const toggle = el('button', {
    type: 'button', 'aria-controls': name, 'aria-label': '显示' + label,
    onclick() {
      const reveal = input.type === 'password';
      input.type = reveal ? 'text' : 'password';
      toggle.setAttribute('aria-label', (reveal ? '隐藏' : '显示') + label);
      toggle.replaceChildren(icon(reveal ? 'eye-off' : 'eye'));
    },
  }, icon('eye'));
  return el('div', { className: 'password-field' }, el('label', { htmlFor: name }, label, input), toggle);
}

function setBusy(value) {
  busy = value;
  form.setAttribute('aria-busy', String(value));
  for (const control of form.querySelectorAll('input, button')) control.disabled = value;
  updateCountdown();
}

function updateCountdown() {
  const resend = form.querySelector('#resend-code');
  if (!resend) return;
  const remaining = Math.max(0, Math.ceil((resendAt - Date.now()) / 1000));
  resend.textContent = remaining ? remaining + ' 秒后重新发送' : '重新发送验证码';
  resend.disabled = busy || remaining > 0;
}

async function sendCode() {
  const result = await request('reset-request', { email });
  resendAt = Date.now() + result.retryAfter * 1000;
}

function move(next, message = '') {
  step = next;
  status.textContent = message;
  render();
}

async function run(action) {
  if (busy) return;
  status.textContent = '';
  setBusy(true);
  try { await action(); }
  catch (error) { status.textContent = error.message; }
  finally { setBusy(false); }
}

function signedIn() {
  token = '';
  const next = document.querySelector('main').dataset.returnPath;
  if (next) location.replace(next);
  else move('success');
}

function render(focus = true) {
  clearInterval(countdown);
  const titles = { email: '登录或创建账号', login: '欢迎回来', register: '创建密码',
    recover: '重置密码', code: '查看你的邮箱', reset: '设置新密码', success: '登录成功' };
  const subtitles = { email: '输入邮箱地址，继续与小鲸对话。', login: '输入密码以继续。',
    register: '为你的账号设置密码，至少 8 位。', recover: '我们会向你的邮箱发送验证码。',
    code: '输入邮件中的 6 位验证码，10 分钟内有效。', reset: '输入并确认新密码，至少 8 位。',
    success: '请打开项目反馈链接，开始与小鲸对话。' };
  title.textContent = titles[step];
  subtitle.textContent = subtitles[step];
  form.setAttribute('aria-label', titles[step]);
  form.replaceChildren();
  providers.hidden = step !== 'email';
  form.hidden = step === 'success';
  if (step === 'success') return;

  if (step === 'email') {
    form.append(field('邮箱地址', 'email', { type: 'email', autocomplete: 'email', maxLength: 254, value: email }));
  } else {
    form.append(el('div', { className: 'login-email' }, el('span', {}, email),
      el('button', { type: 'button', className: 'text-button', onclick: () => { token = ''; move('email'); } }, '更换')));
    form.append(el('input', { type: 'hidden', name: 'email', value: email, autocomplete: 'username' }));
  }

  if (['login', 'register', 'reset'].includes(step)) {
    form.append(field(step === 'reset' ? '新密码' : '密码', 'password', {
      type: 'password', autocomplete: step === 'login' ? 'current-password' : 'new-password',
      minLength: 8, maxLength: 128,
    }));
  }
  if (['register', 'reset'].includes(step)) {
    form.append(field('确认密码', 'confirmPassword', { type: 'password', autocomplete: 'new-password', minLength: 8, maxLength: 128 }));
    form.elements.confirmPassword.addEventListener('input', () => form.elements.confirmPassword.setCustomValidity(''));
    form.elements.password.addEventListener('input', () => form.elements.confirmPassword.setCustomValidity(''));
  }
  if (step === 'login') {
    form.append(el('button', { type: 'button', className: 'text-button forgot-password',
      onclick: () => move('recover') }, '忘记密码？'));
  }
  if (step === 'code') {
    form.append(field('验证码', 'code', { type: 'text', inputMode: 'numeric', autocomplete: 'one-time-code',
      pattern: '[0-9]{6}', minLength: 6, maxLength: 6, className: 'verification-code' }));
  }
  const labels = { email: '继续', login: '登录', register: '创建账号', recover: '发送验证码', code: '继续', reset: '重置密码' };
  form.append(el('button', { type: 'submit', className: 'primary' }, labels[step], icon('arrow-right')));
  if (step === 'code') {
    form.append(el('button', { id: 'resend-code', type: 'button', className: 'text-button', onclick: () => run(async () => {
      await sendCode();
      form.elements.code.value = '';
      status.textContent = '新的验证码已发送，请查看邮箱。';
    }) }, '重新发送验证码'));
    countdown = setInterval(updateCountdown, 1000);
    updateCountdown();
  }
  if (['recover', 'code', 'reset'].includes(step)) {
    form.append(el('button', { type: 'button', className: 'text-button', onclick: () => { token = ''; move('login'); } }, '返回密码登录'));
  }
  if (focus) form.querySelector('input:not([type=hidden])')?.focus();
}

form.addEventListener('submit', event => {
  event.preventDefault();
  if (busy) return;
  if (['register', 'reset'].includes(step) && form.elements.password.value !== form.elements.confirmPassword.value) {
    const confirm = form.elements.confirmPassword;
    confirm.setCustomValidity('两次输入的密码不一致。');
    confirm.reportValidity();
    return;
  }
  const values = Object.fromEntries(new FormData(form));
  run(async () => {
    if (step === 'email') {
      email = values.email.trim().toLowerCase();
      const result = await request('lookup', { email });
      move(result.registered ? 'login' : 'register');
    } else if (step === 'login' || step === 'register') {
      await request(step, { ...values, email });
      signedIn();
    } else if (step === 'recover') {
      await sendCode();
      move('code');
    } else if (step === 'code') {
      const result = await request('reset-verify', { email, code: values.code });
      token = result.token;
      move('reset');
    } else if (step === 'reset') {
      await request('reset-password', { ...values, email, token });
      token = '';
      move('login', '密码已重置，请使用新密码登录。');
    }
  });
});
render(false);
