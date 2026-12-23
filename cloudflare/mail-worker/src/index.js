import PostalMime from 'postal-mime';

const MAX_TEXT_CHARS = 180_000;
const MAX_HTML_CHARS = 350_000;

async function hmacSha256Hex(secret, message) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return Array.from(new Uint8Array(sig), b => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async email(message, env) {
    const webhookUrl = env.MISAKA_MAIL_WEBHOOK_URL;
    const webhookSecret = env.MISAKA_MAIL_WEBHOOK_SECRET;
    if (!webhookUrl || !webhookSecret) {
      throw new Error('Missing MISAKA_MAIL_WEBHOOK_URL or MISAKA_MAIL_WEBHOOK_SECRET');
    }

    const rawBytes = await new Response(message.raw).arrayBuffer();
    const parsed = await new PostalMime().parse(rawBytes);

    const attachments = (parsed.attachments ?? []).slice(0, 32).map(att => ({
      filename: String(att.filename || 'attachment').slice(0, 255),
      mimeType: String(att.mimeType || 'application/octet-stream').slice(0, 128),
      size: typeof att.content === 'string'
        ? att.content.length
        : (att.content?.byteLength ?? 0),
    }));

    const payload = {
      to: message.to,
      from: parsed.from?.address || message.from,
      ...(parsed.from?.name ? { fromName: parsed.from.name.slice(0, 256) } : {}),
      subject: String(parsed.subject || '').slice(0, 512),
      ...(parsed.text ? { text: parsed.text.slice(0, MAX_TEXT_CHARS) } : {}),
      ...(parsed.html ? { html: parsed.html.slice(0, MAX_HTML_CHARS) } : {}),
      ...(parsed.messageId ? { messageId: String(parsed.messageId).slice(0, 512) } : {}),
      receivedAt: new Date().toISOString(),
      attachments,
    };

    const rawBody = JSON.stringify(payload);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await hmacSha256Hex(webhookSecret, `${timestamp}.${rawBody}`);

    const response = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Misaka-Mail-Timestamp': timestamp,
        'X-Misaka-Mail-Signature': `sha256=${signature}`,
      },
      body: rawBody,
    });

    if (!response.ok) {
      throw new Error(`Misaka0 mail webhook returned HTTP ${response.status}`);
    }
  },
};
