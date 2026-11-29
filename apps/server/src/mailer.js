import nodemailer from 'nodemailer';
import { z } from 'zod';

export function createResetMailer(env) {
  const keys = ['ROLEUNION_SMTP_HOST', 'ROLEUNION_SMTP_PORT', 'ROLEUNION_SMTP_USER', 'ROLEUNION_SMTP_PASSWORD', 'ROLEUNION_MAIL_FROM'];
  if (keys.every(key => !env[key])) return undefined;
  const missing = keys.filter(key => !env[key]);
  if (missing.length) throw new Error('Missing mail configuration: ' + missing.join(', '));
  const port = z.coerce.number().int().min(1).max(65535).parse(env.ROLEUNION_SMTP_PORT);
  const from = z.email().parse(env.ROLEUNION_MAIL_FROM);
  const transport = nodemailer.createTransport({
    host: env.ROLEUNION_SMTP_HOST, port, secure: port === 465, requireTLS: true,
    auth: { user: env.ROLEUNION_SMTP_USER, pass: env.ROLEUNION_SMTP_PASSWORD },
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 20_000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  return async (email, code) => {
    const result = await transport.sendMail({
      from: { name: 'RoleUnion', address: from }, to: email,
      subject: 'RoleUnion 密码重置验证码',
      text: '你的密码重置验证码是：' + code + '\n\n验证码 10 分钟内有效，只能使用一次。请勿向他人透露验证码。\n如果你没有申请重置密码，请忽略此邮件。',
    });
    if (!result.accepted?.length) throw new Error('Reset email rejected');
  };
}
