<?php
/**
 * Receipt for the native (no-JS) waitlist POST: 303 -> /receipt/
 * Reads the short-lived signed opaque cookie set by api/v1/waitlist.php.
 * Carries intent only — never an email. WhatsApp invite comes from server
 * config and is rendered only for a verified whatsapp-intent receipt.
 */
declare(strict_types=1);

header('Cache-Control: private, no-store');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');
header('Content-Type: text/html; charset=utf-8');

function mt_config(string $name): ?string
{
    $v = getenv($name);
    if ($v !== false && $v !== '') {
        return $v;
    }
    static $fileConfig = null;
    if ($fileConfig === null) {
        $fileConfig = [];
        $candidates = [];
        $explicit = getenv('MT_CONFIG_FILE');
        if ($explicit !== false && $explicit !== '') {
            $candidates[] = $explicit;
        }
        $candidates[] = dirname(__DIR__) . '/mt-waitlist-config.php'; // above docroot (primary)
        $candidates[] = __DIR__ . '/mt-waitlist-config.php'; // docroot fallback, .htaccess-denied
        foreach ($candidates as $path) {
            if (is_string($path) && is_readable($path)) {
                $loaded = require $path;
                if (is_array($loaded)) {
                    $fileConfig = $loaded;
                }
                break;
            }
        }
    }
    return isset($fileConfig[$name]) && is_string($fileConfig[$name]) && $fileConfig[$name] !== ''
        ? $fileConfig[$name] : null;
}

$intent = null;
$cookie = $_COOKIE['mt_receipt'] ?? '';
if (is_string($cookie) && strpos($cookie, '.') !== false) {
    [$payload, $sig] = explode('.', $cookie, 2);
    $secret = mt_config('SUPABASE_SERVICE_ROLE_KEY') ?? 'mt-receipt';
    if (hash_equals(hash_hmac('sha256', $payload, $secret), $sig)) {
        $json = base64_decode(strtr($payload, '-_', '+/'), true);
        $data = is_string($json) ? json_decode($json, true) : null;
        if (is_array($data) && ($data['exp'] ?? 0) > time()
            && in_array($data['intent'] ?? '', ['email', 'whatsapp'], true)) {
            $intent = $data['intent'];
        }
    }
}

$invite = null;
if ($intent === 'whatsapp') {
    $url = mt_config('WHATSAPP_INVITE_URL');
    if ($url !== null) {
        $parts = parse_url($url);
        if ($parts !== false && ($parts['scheme'] ?? '') === 'https'
            && ($parts['host'] ?? '') === 'chat.whatsapp.com'
            && !empty($parts['path']) && $parts['path'] !== '/') {
            $invite = $url;
        }
    }
}
?>
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="referrer" content="no-referrer">
<title>MattrixToppers — We’re coming back.</title>
<link rel="icon" href="/assets/img/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/css/main.css">
<script src="/assets/js/receipt.js" defer></script>
</head>
<body>
<main class="paper">
  <div class="wrap">
    <section class="join" id="join" aria-live="polite">
      <?php if ($intent === null): ?>
        <h2>No recent signup to show</h2>
        <p>This receipt link has expired, or there is no signup to confirm yet.</p>
        <p><a class="btn btn-primary" href="/#join">Join the waitlist</a></p>
      <?php else: ?>
        <h2>You’re on the list. We’ll send the link here.</h2>
        <p>One launch email. No need to join a group.</p>
        <?php if ($invite !== null): ?>
          <p class="status" id="receipt-status">Opening the community invite…</p>
          <div class="handoff">
            <a class="btn btn-primary" id="open-whatsapp-again" href="<?= htmlspecialchars($invite, ENT_QUOTES, 'UTF-8') ?>" rel="noreferrer">Open WhatsApp again</a>
            <button class="btn btn-secondary" type="button" id="stay-here">Stay here</button>
          </div>
          <p class="fineprint">You decide whether to join there. Coming back to this page keeps your confirmation visible.</p>
        <?php endif; ?>
        <p><a href="/">Back to MattrixToppers</a> · <a href="/#privacy">Privacy notice</a></p>
      <?php endif; ?>
    </section>
  </div>
</main>
</body>
</html>
