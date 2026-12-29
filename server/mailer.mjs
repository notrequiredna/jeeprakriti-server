/**
 * JEEprakriti OTP Email Dispatcher.
 * Routes through the live AS Cloud Gmail SMTP relay (same Gmail sender as asllm.vercel.app)
 * using a dedicated, redesigned JEEprakriti email interface — zero SMTP credentials stored here.
 */

const MAIL_RELAY_ENDPOINT_SOURCE =
  (process.env.MAIL_RELAY_ENDPOINT_SOURCE || 'https://raw.githubusercontent.com/ugv0/as-telegram-relay/main/endpoint.txt').trim();
const DIRECT_MAIL_RELAY_URL = (process.env.MAIL_RELAY_URL || '').trim().replace(/\/+$/, '');

let cachedRelay = { url: '', ts: 0 };

async function getMailRelayUrl(forceRefresh = false) {
  if (DIRECT_MAIL_RELAY_URL) return DIRECT_MAIL_RELAY_URL;
  const now = Date.now();
  if (!forceRefresh && cachedRelay.url && now - cachedRelay.ts < 30_000) {
    return cachedRelay.url;
  }
  try {
    const sep = MAIL_RELAY_ENDPOINT_SOURCE.includes('?') ? '&' : '?';
    const res = await fetch(`${MAIL_RELAY_ENDPOINT_SOURCE}${sep}t=${now}`, {
      signal: AbortSignal.timeout(4000),
      headers: { 'Cache-Control': 'no-cache', 'User-Agent': 'JEEprakriti-Mailer/1.0' },
    });
    if (res.ok) {
      const txt = (await res.text()).trim().replace(/\/+$/, '');
      if (txt.startsWith('https://')) {
        cachedRelay = { url: txt, ts: now };
        return txt;
      }
    }
  } catch {}
  return cachedRelay.url || '';
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Distinct JEEprakriti OTP email interface (warm editorial paper card,
 * blush-amber-mint accent strip, and 6 individual passcode digit tiles).
 */
export function buildJeeOtpEmailHtml({ code, name = 'Student', purpose = 'register' }) {
  const digits = String(code || '').replace(/\D/g, '').padStart(6, '0').slice(0, 6).split('');
  const firstName = escapeHtml(String(name || 'Student').trim().split(/\s+/)[0] || 'Student');
  const isLogin = purpose === 'login';
  const heading = isLogin ? 'Your sign-in passcode' : 'Verify your email to begin';
  const subtitle = isLogin
    ? 'Use the 6-digit passcode below to sign in securely to your JEEprakriti workspace.'
    : 'Welcome to JEEprakriti. Enter these 6 digits on the verification screen to activate your student account.';
  const eyebrow = isLogin ? 'ONE-TIME SIGN-IN' : 'EMAIL VERIFICATION';

  const digitCells = digits
    .map(
      (d) => `<td align="center" style="padding:0 4px;">
        <div style="width:44px;height:54px;line-height:54px;background:#faf7f2;border:1.5px solid #e6ddd0;border-radius:12px;font-family:'JetBrains Mono','SF Mono',Consolas,Menlo,monospace;font-size:26px;font-weight:700;color:#111318;text-align:center;">
          ${d}
        </div>
      </td>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1.0" />
  <title>${escapeHtml(heading)} — JEEprakriti</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f1ec;font-family:'Inter',-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#18181b;-webkit-font-smoothing:antialiased;">
  <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="background-color:#f4f1ec;padding:34px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="max-width:520px;background-color:#ffffff;border:1px solid #e6dfd5;border-radius:24px;overflow:hidden;box-shadow:0 12px 36px -20px rgba(24,24,27,0.18);">
          <!-- Gradient Top Ribbon -->
          <tr>
            <td height="5" style="background:linear-gradient(90deg,#ec4899 0%,#f59e0b 52%,#10b981 100%);font-size:0;line-height:0;">&nbsp;</td>
          </tr>

          <!-- Header -->
          <tr>
            <td style="padding:30px 28px 16px 28px;">
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0">
                <tr>
                  <td align="left" valign="middle">
                    <span style="display:inline-block;width:30px;height:30px;line-height:30px;border-radius:9px;background:#111318;color:#86efac;font-weight:800;font-size:14px;text-align:center;vertical-align:middle;">J</span>
                    <span style="display:inline-block;margin-left:8px;font-size:18px;font-weight:800;letter-spacing:-0.4px;color:#111318;vertical-align:middle;">JEE<span style="color:#059669;">prakriti</span></span>
                  </td>
                  <td align="right" valign="middle">
                    <span style="display:inline-block;background:#fdf2f8;border:1px solid #fbcfe8;color:#be185d;font-size:10px;font-weight:700;letter-spacing:0.9px;padding:4px 10px;border-radius:999px;text-transform:uppercase;">${eyebrow}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Main Body -->
          <tr>
            <td style="padding:8px 28px 26px 28px;">
              <h1 style="margin:0 0 10px 0;font-size:23px;line-height:30px;font-weight:800;color:#0f172a;letter-spacing:-0.5px;">${heading}</h1>
              <p style="margin:0 0 6px 0;font-size:14.5px;line-height:22px;color:#334155;">Hi <strong>${firstName}</strong>,</p>
              <p style="margin:0 0 24px 0;font-size:14px;line-height:22px;color:#64748b;">${subtitle}</p>

              <!-- 6 Individual Passcode Tiles -->
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="background:#fffdf9;border:1px solid #ece5da;border-radius:18px;">
                <tr>
                  <td align="center" style="padding:22px 10px 14px 10px;">
                    <div style="font-size:10px;font-weight:700;letter-spacing:1.3px;color:#94a3b8;text-transform:uppercase;margin-bottom:14px;">6-Digit Passcode</div>
                    <table role="presentation" border="0" cellspacing="0" cellpadding="0" align="center">
                      <tr>${digitCells}</tr>
                    </table>
                    <div style="margin-top:14px;font-size:12px;color:#78716c;">
                      Code for quick copy: <strong style="font-family:monospace;color:#0f172a;letter-spacing:1.5px;user-select:all;-webkit-user-select:all;">${escapeHtml(code)}</strong>
                    </div>
                  </td>
                </tr>
              </table>

              <!-- Validity & Tip Strip -->
              <table role="presentation" width="100%" border="0" cellspacing="0" cellpadding="0" style="margin-top:20px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:14px;">
                <tr>
                  <td style="padding:13px 16px;font-size:12.5px;line-height:19px;color:#166534;">
                    <strong>Expires in 10 minutes</strong> &middot; Never share this code with anyone. If you did not request this email, you can safely ignore it.
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <!-- Footer -->
          <tr>
            <td style="padding:18px 28px 24px 28px;background:#faf8f5;border-top:1px solid #ede8df;text-align:center;">
              <p style="margin:0 0 4px 0;font-size:11.5px;font-weight:600;color:#475569;">JEEprakriti &bull; Focused JEE Main Mock Tests &amp; PYQs</p>
              <p style="margin:0;font-size:11px;color:#94a3b8;">Powered by AS CLOUD SYSTEM &middot; Automated security message</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export async function sendOtpEmail({ to, code, name = 'Student', purpose = 'register' }) {
  const cleanTo = String(to || '').trim().toLowerCase();
  const subject = purpose === 'login'
    ? `${code} is your JEEprakriti sign-in code`
    : `${code} — Verify your JEEprakriti email`;
  const html = buildJeeOtpEmailHtml({ code, name, purpose });

  const postTo = async (relayUrl) => {
    const res = await fetch(`${relayUrl}/api/email/send_verification`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(18_000),
      body: JSON.stringify({
        to: cleanTo,
        code: String(code),
        username: String(name || 'Student').trim(),
        subject,
        html,
        fromName: 'JEEprakriti',
      }),
    });
    const text = await res.text().catch(() => '');
    return { ok: res.ok, status: res.status, text };
  };

  let relayUrl = await getMailRelayUrl(false);
  let result = relayUrl
    ? await postTo(relayUrl).catch((e) => ({ ok: false, status: 0, text: e.message }))
    : null;

  if (!result || (!result.ok && [0, 502, 503, 521, 522, 530].includes(result.status))) {
    const freshUrl = await getMailRelayUrl(true);
    if (freshUrl && freshUrl !== relayUrl) {
      result = await postTo(freshUrl).catch((e) => ({ ok: false, status: 0, text: e.message }));
    }
  }

  if (!result?.ok) {
    throw new Error(
      result?.status
        ? `Email service temporarily unavailable (HTTP ${result.status}). Please retry in a few seconds.`
        : 'Email service temporarily unreachable. Please retry in a few seconds.'
    );
  }
  return true;
}
