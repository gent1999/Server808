import nodemailer from 'nodemailer';
import { packageByKey } from './packages.js';

// contact@pluggpress.com is hosted on Namecheap Private Email (mx1/mx2.privateemail.com).
const createTransporter = () => {
  return nodemailer.createTransport({
    host: 'mail.privateemail.com',
    port: 587,
    secure: false, // STARTTLS
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASSWORD,
    },
  });
};

/**
 * Send notification email to site owner about new submission
 */
function typeLabel(type) {
  if (type === 'priority') return '⚡ Priority (Skip the Line)';
  if (type === 'featured') return '🏆 Featured Article';
  if (type === 'genius')   return '📝 Genius Lyrics';
  if (type === 'free')     return '📬 Free Submission';
  return '📰 Regular Article';
}

export async function sendOwnerNotification(submissionData) {
  try {
    const {
      artist_name, email, title, submission_type, payment_amount, content,
      youtube_url, spotify_url, soundcloud_url, apple_music_url,
      instagram_url, genre, image_url, document_url,
      genius_song_url, genius_lyrics,
    } = submissionData;

    const submissionTypeLabel = typeLabel(submission_type);
    const amount = payment_amount > 0 ? `$${(payment_amount / 100).toFixed(2)}` : 'Free';

    await createTransporter().sendMail({
      from: process.env.EMAIL_USER,
      to: process.env.OWNER_EMAIL,
      replyTo: email,
      subject: `🎵 New Music Submission - ${submissionTypeLabel} - ${artist_name}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 30px; text-align: center; color: white;">
            <h1 style="margin: 0;">🎵 New Music Submission!</h1>
          </div>

          <div style="padding: 30px; background: #f9f9f9;">
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h2 style="color: #667eea; margin-top: 0;">${submissionTypeLabel}</h2>
              <p style="font-size: 18px; color: #28a745; font-weight: bold;">Payment: ${amount}</p>
            </div>

            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">Artist Information</h3>
              <p><strong>Artist Name:</strong> ${artist_name}</p>
              <p><strong>Email:</strong> <a href="mailto:${email}">${email}</a></p>
            </div>

            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">Article Title</h3>
              <p style="font-size: 18px; font-weight: bold; color: #667eea;">${title}</p>
            </div>

            ${content ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">Submission Content</h3>
              <p style="white-space: pre-wrap; line-height: 1.6;">${content}</p>
            </div>
            ` : ''}

            ${document_url ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">📄 Submitted Document</h3>
              <p style="margin-bottom: 10px;">The artist uploaded a document file with their content:</p>
              <a href="${document_url}" style="display: inline-block; padding: 12px 24px; background: #667eea; color: white; text-decoration: none; border-radius: 8px; font-weight: bold;">
                📥 Download Document
              </a>
              <p style="margin-top: 10px; font-size: 12px; color: #666;">
                <a href="${document_url}" style="color: #667eea; word-break: break-all;">${document_url}</a>
              </p>
            </div>
            ` : ''}

            ${image_url ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">📸 Submitted Image</h3>
              <img src="${image_url}" alt="Submission image" style="max-width: 100%; height: auto; border-radius: 8px;" />
              <p style="margin-top: 10px;"><a href="${image_url}" style="color: #667eea;">View Full Size</a></p>
            </div>
            ` : ''}

            ${youtube_url ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">🎥 YouTube Link</h3>
              <p><a href="${youtube_url}" style="color: #667eea;">${youtube_url}</a></p>
            </div>
            ` : ''}

            ${spotify_url ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">🎵 Spotify Link</h3>
              <p><a href="${spotify_url}" style="color: #667eea;">${spotify_url}</a></p>
            </div>
            ` : ''}

            ${soundcloud_url ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">☁️ SoundCloud Link</h3>
              <p><a href="${soundcloud_url}" style="color: #667eea;">${soundcloud_url}</a></p>
            </div>
            ` : ''}

            ${apple_music_url ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">🍎 Apple Music Link</h3>
              <p><a href="${apple_music_url}" style="color: #667eea;">${apple_music_url}</a></p>
            </div>
            ` : ''}

            ${instagram_url ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">📸 Instagram</h3>
              <p>${instagram_url}</p>
            </div>
            ` : ''}

            ${genre ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">🎶 Genre</h3>
              <p>${genre}</p>
            </div>
            ` : ''}

            ${genius_song_url ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">📝 Genius — Song Link</h3>
              <p><a href="${genius_song_url}" style="color: #667eea;">${genius_song_url}</a></p>
            </div>
            ` : ''}

            ${genius_lyrics ? `
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">📝 Submitted Lyrics</h3>
              <pre style="white-space: pre-wrap; line-height: 1.7; font-family: monospace; font-size: 13px; color: #333;">${genius_lyrics}</pre>
            </div>
            ` : ''}

            <div style="background: #fff3cd; padding: 15px; border-radius: 8px; border-left: 4px solid #ffc107;">
              <p style="margin: 0; color: #856404;">
                <strong>Action Required:</strong> Review this submission and publish the article from your admin dashboard.
              </p>
            </div>
          </div>

          <div style="padding: 20px; text-align: center; color: #666; font-size: 12px;">
            <p>This is an automated notification from Cry808</p>
          </div>
        </div>
      `,
    });

    console.log('✅ Owner notification email sent successfully');
  } catch (error) {
    console.error('❌ Error sending owner notification email:', error.message);
    // Don't throw error - submission should still succeed even if email fails
  }
}

/**
 * Send confirmation email to customer
 */
export async function sendCustomerConfirmation(submissionData) {
  try {
    const { artist_name, email, submission_type, payment_amount } = submissionData;

    const submissionTypeLabel = typeLabel(submission_type);
    const amount = payment_amount > 0 ? `$${(payment_amount / 100).toFixed(2)}` : 'Free';

    await createTransporter().sendMail({
      from: process.env.EMAIL_USER,
      to: email,
      replyTo: process.env.OWNER_EMAIL,
      subject: `🎉 Submission Received - ${artist_name}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
          <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 30px; text-align: center; color: white;">
            <h1 style="margin: 0;">🎉 Thank You, ${artist_name}!</h1>
          </div>

          <div style="padding: 30px; background: #f9f9f9;">
            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h2 style="color: #667eea; margin-top: 0;">Submission Confirmed</h2>
              <p style="font-size: 16px; line-height: 1.6;">
                ${payment_amount > 0
                  ? `Your music submission has been successfully received and your payment of <strong>${amount}</strong> has been processed.`
                  : 'Your free music submission has been successfully received.'}
              </p>
            </div>

            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">What You Purchased</h3>
              <p style="font-size: 18px; margin: 0;">${submissionTypeLabel}</p>
              ${submission_type === 'featured' ? `
              <p style="color: #28a745; margin-top: 10px;">
                ⭐ Your article will be featured on the homepage hero section for maximum visibility!
              </p>
              ` : ''}
            </div>

            <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
              <h3 style="color: #333; margin-top: 0;">What Happens Next?</h3>
              ${submission_type === 'priority' ? `
              <ul style="line-height: 1.8;">
                <li>You've been moved to the <strong>top of the review queue</strong></li>
                <li>Expect a response within <strong>1–2 business days</strong></li>
                <li>If approved, your article will be published on Cry808</li>
                <li>We'll email you once it's live</li>
              </ul>
              ` : submission_type === 'genius' ? `
              <ul style="line-height: 1.8;">
                <li>We'll find or create your song page on Genius.com</li>
                <li>Your lyrics will be posted within <strong>2–3 business days</strong></li>
                <li>We'll send you the Genius link once it's live</li>
              </ul>
              ` : `
              <ul style="line-height: 1.8;">
                <li>Our editorial team will review your submission</li>
                <li>You'll receive a decision within <strong>5–7 business days</strong></li>
                <li>If approved, your article will be published on Cry808</li>
                <li>We'll notify you via email once it's live</li>
              </ul>
              `}
            </div>

            <div style="background: #d1ecf1; padding: 15px; border-radius: 8px; border-left: 4px solid #0c5460;">
              <p style="margin: 0; color: #0c5460;">
                <strong>Questions?</strong> Reply to this email and we'll get back to you as soon as possible.
              </p>
            </div>
          </div>

          <div style="padding: 20px; text-align: center; color: #666; font-size: 12px;">
            <p>Thank you for submitting to Cry808!</p>
            <p><a href="https://cry808.vercel.app" style="color: #667eea; text-decoration: none;">Visit Cry808</a></p>
          </div>
        </div>
      `,
    });

    console.log('✅ Customer confirmation email sent successfully');
  } catch (error) {
    console.error('❌ Error sending customer confirmation email:', error.message);
    // Don't throw error - submission should still succeed even if email fails
  }
}

// ── Double Feature Bundle (Cry808 + ArtistHeat, one $10 payment) ──────────────
// Sent ONCE per bundle, by this backend only, when the Stripe webhook marks the
// Cry808 half paid (ServerHeat never emails for bundles). Everything the
// customer typed is HTML-escaped here.

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safeHref = (v) => (/^https?:\/\//i.test(String(v ?? '')) ? esc(v) : '');

export function buildBundleOwnerEmail(sub) {
  const links = [
    ['Spotify', sub.spotify_url], ['YouTube', sub.youtube_url],
    ['Apple Music', sub.apple_music_url], ['SoundCloud', sub.soundcloud_url],
  ].filter(([, u]) => safeHref(u));
  const card = (title, body) => `<div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;"><h3 style="color: #333; margin-top: 0;">${title}</h3>${body}</div>`;
  return {
    subject: `🎬 Double Feature - 2 articles needed (Cry808 + ArtistHeat) - ${String(sub.artist_name ?? '').replace(/[\r\n]+/g, ' ')}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background: linear-gradient(135deg, #7c3aed 0%, #dc2626 100%); padding: 30px; text-align: center; color: white;">
          <h1 style="margin: 0;">🎬 New Double Feature Bundle</h1>
        </div>
        <div style="padding: 30px; background: #f9f9f9;">
          <div style="background: #fff3cd; padding: 15px; border-radius: 8px; border-left: 4px solid #ffc107; margin-bottom: 20px;">
            <p style="margin: 0; color: #856404;"><strong>Action required: TWO articles.</strong><br>
            1. Cry808: submission #${esc(sub.id)} (Cry808 admin -> Submissions)<br>
            2. ArtistHeat: submission #${esc(sub.bundle_partner_id)} (ArtistHeat admin -> Submissions)</p>
          </div>
          ${card('Payment', `<p style="font-size: 18px; color: #28a745; font-weight: bold; margin: 0;">$10.00 paid (one Stripe payment)</p>
            <p style="margin: 8px 0 0; color: #555;">Recorded as $5.00 Cry808 + $5.00 ArtistHeat.</p>
            <p style="margin: 8px 0 0; font-size: 12px; color: #666;">Bundle ${esc(sub.bundle_ref)}<br>Checkout ${esc(sub.stripe_session_id)}</p>`)}
          ${card('Artist', `<p><strong>Artist Name:</strong> ${esc(sub.artist_name)}</p><p><strong>Email:</strong> ${esc(sub.email)}</p>
            ${sub.genre ? `<p><strong>Genre:</strong> ${esc(sub.genre)}</p>` : ''}${sub.instagram_url ? `<p><strong>Instagram:</strong> ${esc(sub.instagram_url)}</p>` : ''}`)}
          ${card('Title', `<p style="font-size: 18px; font-weight: bold; color: #7c3aed;">${esc(sub.title)}</p>`)}
          ${sub.content ? card('About the music', `<p style="white-space: pre-wrap; line-height: 1.6;">${esc(sub.content)}</p>`) : ''}
          ${links.length ? card('Streaming links', links.map(([n, u]) => `<p><strong>${n}:</strong> <a href="${safeHref(u)}" style="color: #7c3aed;">${esc(u)}</a></p>`).join('')) : ''}
          ${safeHref(sub.image_url) ? card('Artwork (shared by both articles)', `<img src="${safeHref(sub.image_url)}" alt="Artwork" style="max-width: 100%; height: auto; border-radius: 8px;" /><p><a href="${safeHref(sub.image_url)}" style="color: #7c3aed;">View full size</a></p>`) : ''}
        </div>
        <div style="padding: 20px; text-align: center; color: #666; font-size: 12px;"><p>Automated notification from PluggPress (Double Feature Bundle)</p></div>
      </div>`,
  };
}

export function buildBundleCustomerEmail(sub) {
  return {
    subject: `🎬 Double Feature confirmed - ${String(sub.artist_name ?? '').replace(/[\r\n]+/g, ' ')}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background: linear-gradient(135deg, #7c3aed 0%, #dc2626 100%); padding: 30px; text-align: center; color: white;">
          <h1 style="margin: 0;">🎉 Thank You, ${esc(sub.artist_name)}!</h1>
        </div>
        <div style="padding: 30px; background: #f9f9f9;">
          <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
            <h2 style="color: #7c3aed; margin-top: 0;">Double Feature Bundle Confirmed</h2>
            <p style="font-size: 16px; line-height: 1.6;">We received your submission for <strong>${esc(sub.title)}</strong> and your payment of <strong>$10.00</strong>.</p>
          </div>
          <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
            <h3 style="color: #333; margin-top: 0;">What You Purchased</h3>
            <ul style="line-height: 1.8; margin: 0;">
              <li>One dedicated article on <strong>Cry808</strong></li>
              <li>One dedicated article on <strong>ArtistHeat</strong></li>
            </ul>
          </div>
          <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
            <h3 style="color: #333; margin-top: 0;">What Happens Next?</h3>
            <ul style="line-height: 1.8;">
              <li>You're at the <strong>top of the review queue</strong> on both sites</li>
              <li>Expect to hear from us within <strong>1–2 business days</strong></li>
              <li>Each article is written and published separately; we'll email you as they go live</li>
            </ul>
          </div>
          <div style="background: #d1ecf1; padding: 15px; border-radius: 8px; border-left: 4px solid #0c5460;">
            <p style="margin: 0; color: #0c5460;"><strong>Questions?</strong> Reply to this email and we'll get back to you as soon as possible.</p>
          </div>
        </div>
        <div style="padding: 20px; text-align: center; color: #666; font-size: 12px;">
          <p><a href="https://pluggpress.com" style="color: #7c3aed; text-decoration: none;">PluggPress</a> · <a href="https://cry808.com" style="color: #7c3aed; text-decoration: none;">Cry808</a> · <a href="https://artistheat.com" style="color: #7c3aed; text-decoration: none;">ArtistHeat</a></p>
        </div>
      </div>`,
  };
}

export async function sendBundleOwnerNotification(sub) {
  try {
    const { subject, html } = buildBundleOwnerEmail(sub);
    await createTransporter().sendMail({ from: process.env.EMAIL_USER, to: process.env.OWNER_EMAIL, replyTo: sub.email, subject, html });
    console.log(`✅ Bundle owner notification sent (submission ${sub.id})`);
  } catch (error) {
    console.error('❌ Error sending bundle owner notification:', error.message);
  }
}

export async function sendBundleCustomerConfirmation(sub) {
  try {
    const { subject, html } = buildBundleCustomerEmail(sub);
    await createTransporter().sendMail({ from: process.env.EMAIL_USER, to: sub.email, replyTo: process.env.OWNER_EMAIL, subject, html });
    console.log(`✅ Bundle customer confirmation sent (submission ${sub.id})`);
  } catch (error) {
    console.error('❌ Error sending bundle customer confirmation:', error.message);
  }
}

// ── Custom packages (utils/packages.js), e.g. Cry808 Custom 1 ────────────────
// Sent ONCE per order, when the Stripe webhook marks the row paid. Same
// branding as the Cry808 emails above; everything the customer typed is
// HTML-escaped.

const packageInfo = (sub) => {
  const pkg = packageByKey(sub.package);
  return {
    name: pkg?.name || 'Custom package',
    services: pkg?.services || [],
    amount: `$${((Number(sub.payment_amount) || pkg?.amountCents || 0) / 100).toFixed(2)}`,
  };
};

const packageDetails = (sub) => {
  let d = sub.package_details;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch { d = null; } }
  const urls = (v) => (Array.isArray(v) ? v.filter((u) => safeHref(u)) : []);
  return { images: urls(d?.additional_images), snippets: urls(d?.snippet_links) };
};

const oneLine = (v) => String(v ?? '').replace(/[\r\n]+/g, ' ');

export function buildPackageOwnerEmail(sub) {
  const { name, services, amount } = packageInfo(sub);
  const { images, snippets } = packageDetails(sub);
  const links = [
    ['Spotify', sub.spotify_url], ['YouTube', sub.youtube_url],
    ['Apple Music', sub.apple_music_url], ['SoundCloud', sub.soundcloud_url],
  ].filter(([, u]) => safeHref(u));
  const card = (title, body) => `<div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;"><h3 style="color: #333; margin-top: 0;">${title}</h3>${body}</div>`;
  const img = (u, alt) => `<p style="margin: 0 0 12px;"><a href="${safeHref(u)}"><img src="${safeHref(u)}" alt="${alt}" style="max-width: 100%; height: auto; border-radius: 8px;" /></a></p>`;
  return {
    subject: `⭐ New ${name} order - ${oneLine(sub.artist_name)}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 30px; text-align: center; color: white;">
          <h1 style="margin: 0;">⭐ New ${esc(name)} Order</h1>
        </div>
        <div style="padding: 30px; background: #f9f9f9;">
          <div style="background: #fff3cd; padding: 15px; border-radius: 8px; border-left: 4px solid #ffc107; margin-bottom: 20px;">
            <p style="margin: 0; color: #856404;"><strong>Action required:</strong> Cry808 submission #${esc(sub.id)} (Cry808 admin -> Submissions).
            Nothing is published automatically: write the article, set the homepage feature and do the Instagram promotion manually.</p>
          </div>
          ${card('Payment', `<p style="font-size: 18px; color: #28a745; font-weight: bold; margin: 0;">${amount} paid</p>
            <p style="margin: 8px 0 0; font-size: 12px; color: #666;">Order ${esc(sub.bundle_ref)}<br>Checkout ${esc(sub.stripe_session_id)}</p>`)}
          ${card('Included services', `<ul style="line-height: 1.8; margin: 0;">${services.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>`)}
          ${card('Artist', `<p><strong>Artist Name:</strong> ${esc(sub.artist_name)}</p><p><strong>Email:</strong> ${esc(sub.email)}</p>
            ${sub.instagram_url ? `<p><strong>Instagram:</strong> ${esc(sub.instagram_url)}</p>` : ''}`)}
          ${links.length ? card('Music links', links.map(([n, u]) => `<p><strong>${n}:</strong> <a href="${safeHref(u)}" style="color: #667eea;">${esc(u)}</a></p>`).join('')) : ''}
          ${snippets.length ? card('Music snippets', snippets.map((u) => `<p><a href="${safeHref(u)}" style="color: #667eea; word-break: break-all;">${esc(u)}</a></p>`).join('')) : ''}
          ${sub.content ? card('Additional information / special requests', `<p style="white-space: pre-wrap; line-height: 1.6;">${esc(sub.content)}</p>`) : ''}
          ${safeHref(sub.image_url) ? card('Cover artwork', img(sub.image_url, 'Cover artwork')) : ''}
          ${images.length ? card(`Artist pictures (${images.length})`, images.map((u, i) => img(u, `Artist picture ${i + 1}`)).join('')) : ''}
        </div>
        <div style="padding: 20px; text-align: center; color: #666; font-size: 12px;"><p>Automated notification from Cry808 (${esc(name)})</p></div>
      </div>`,
  };
}

export function buildPackageCustomerEmail(sub) {
  const { name, services, amount } = packageInfo(sub);
  return {
    subject: `🎉 ${name} confirmed - ${oneLine(sub.artist_name)}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); padding: 30px; text-align: center; color: white;">
          <h1 style="margin: 0;">🎉 Thank You, ${esc(sub.artist_name)}!</h1>
        </div>
        <div style="padding: 30px; background: #f9f9f9;">
          <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
            <h2 style="color: #667eea; margin-top: 0;">${esc(name)} Confirmed</h2>
            <p style="font-size: 16px; line-height: 1.6;">We received your submission and your payment of <strong>${amount}</strong> has been processed.</p>
          </div>
          <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
            <h3 style="color: #333; margin-top: 0;">What You Purchased: ${esc(name)}</h3>
            <ul style="line-height: 1.8; margin: 0;">${services.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
          </div>
          <div style="background: white; padding: 20px; border-radius: 8px; margin-bottom: 20px;">
            <h3 style="color: #333; margin-top: 0;">What Happens Next?</h3>
            <ul style="line-height: 1.8;">
              <li>Our team will review your music, pictures and notes</li>
              <li>We'll reach out by email if we need anything else for your article or interview</li>
              <li>We'll email you when your article and Instagram post are live</li>
            </ul>
          </div>
          <div style="background: #d1ecf1; padding: 15px; border-radius: 8px; border-left: 4px solid #0c5460;">
            <p style="margin: 0; color: #0c5460;"><strong>Questions?</strong> Reply to this email and we'll get back to you as soon as possible.</p>
          </div>
        </div>
        <div style="padding: 20px; text-align: center; color: #666; font-size: 12px;">
          <p>Thank you for choosing Cry808!</p>
          <p><a href="https://cry808.com" style="color: #667eea; text-decoration: none;">Visit Cry808</a> · <a href="https://pluggpress.com" style="color: #667eea; text-decoration: none;">PluggPress</a></p>
        </div>
      </div>`,
  };
}

export async function sendPackageOwnerNotification(sub) {
  try {
    const { subject, html } = buildPackageOwnerEmail(sub);
    await createTransporter().sendMail({ from: process.env.EMAIL_USER, to: process.env.OWNER_EMAIL, replyTo: sub.email, subject, html });
    console.log(`✅ Package owner notification sent (submission ${sub.id})`);
  } catch (error) {
    console.error('❌ Error sending package owner notification:', error.message);
  }
}

export async function sendPackageCustomerConfirmation(sub) {
  try {
    const { subject, html } = buildPackageCustomerEmail(sub);
    await createTransporter().sendMail({ from: process.env.EMAIL_USER, to: sub.email, replyTo: process.env.OWNER_EMAIL, subject, html });
    console.log(`✅ Package customer confirmation sent (submission ${sub.id})`);
  } catch (error) {
    console.error('❌ Error sending package customer confirmation:', error.message);
  }
}
