<?php
/**
 * MattrixToppers waitlist — POST /api/v1/waitlist
 * Hostinger LiteSpeed + PHP. Inserts into Supabase PostgreSQL via PostgREST
 * using a SERVER-ONLY service-role key. Never expose these values to JS.
 *
 * Required server config (environment variables preferred; see README for the
 * Hostinger fallback file that lives OUTSIDE the document root):
 *   SUPABASE_URL                e.g. https://<project-ref>.supabase.co
 *   SUPABASE_SERVICE_ROLE_KEY   service_role key (server-only, bypasses RLS)
 *   WHATSAPP_INVITE_URL         https://chat.whatsapp.com/<invite> (server-config only)
 * Optional:
 *   MT_CONFIG_FILE              absolute path to a PHP file returning an array
 *                               with the three names above (outside docroot)
 *   MT_RATE_LIMIT_DIR           writable dir outside docroot for rate-limit files
 *
 * Contract:
 *   Native form POST  -> 303 to /receipt/ (opaque HttpOnly cookie) on save;
 *                        422/429/503 HTML with the form retained on failure.
 *   fetch JSON POST   -> JSON. WhatsApp invite is returned ONLY after a
 *                        durable save and ONLY for intent=whatsapp.
 *   Duplicate active/withdrawn/suppressed email -> same outward confirmation
 *   (unique constraint + ignore-duplicates; never reactivates, never leaks).
 */

declare(strict_types=1);

const MT_CAMPAIGNS = ['comeback'];
const MT_NOTICE_VERSION = '2026-12-23-v2';
const MT_MAX_BODY = 16384;
const MT_RATE_WINDOW = 600;          // 10 minutes
const MT_RATE_IP_MAX = 20;           // generous: shared campus networks
const MT_RATE_EMAIL_MAX = 5;

/* ---------- config ---------- */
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
        // One level above the document root: site/api/v1 -> parent of site/.
        $candidates[] = dirname(__DIR__, 3) . '/mt-waitlist-config.php'; // above docroot (primary)
        $candidates[] = dirname(__DIR__, 2) . '/mt-waitlist-config.php';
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

function mt_whatsapp_invite(): ?string
{
    $url = mt_config('WHATSAPP_INVITE_URL');
    if ($url === null) {
        return null;
    }
    $parts = parse_url($url);
    if ($parts === false
        || ($parts['scheme'] ?? '') !== 'https'
        || ($parts['host'] ?? '') !== 'chat.whatsapp.com'
        || empty($parts['path']) || $parts['path'] === '/') {
        return null; // misconfigured invite is treated as unconfigured
    }
    return $url;
}

/* ---------- responses ---------- */
function mt_is_json_request(): bool
{
    $accept = $_SERVER['HTTP_ACCEPT'] ?? '';
    $type = $_SERVER['CONTENT_TYPE'] ?? '';
    return stripos($accept, 'application/json') !== false
        || stripos($type, 'application/json') !== false;
}

function mt_headers(int $status): void
{
    http_response_code($status);
    header('Cache-Control: private, no-store');
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: no-referrer');
}

function mt_json(int $status, array $payload, ?int $retryAfter = null): void
{
    mt_headers($status);
    if ($retryAfter !== null) {
        header('Retry-After: ' . $retryAfter);
    }
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($payload);
    exit;
}

function mt_html_error(int $status, string $message, string $email, bool $consent, ?int $retryAfter = null): void
{
    mt_headers($status);
    if ($retryAfter !== null) {
        header('Retry-After: ' . $retryAfter);
    }
    header('Content-Type: text/html; charset=utf-8');
    $e = htmlspecialchars($email, ENT_QUOTES, 'UTF-8');
    $m = htmlspecialchars($message, ENT_QUOTES, 'UTF-8');
    $checked = $consent ? ' checked' : '';
    echo '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        . '<meta name="viewport" content="width=device-width, initial-scale=1">'
        . '<meta name="referrer" content="no-referrer">'
        . '<title>MattrixToppers — We’re coming back.</title>'
        . '<link rel="stylesheet" href="/assets/css/main.css"></head><body>'
        . '<main class="paper"><div class="wrap"><section class="join" id="join">'
        . '<h2>Get the launch link</h2><p class="join-sub">Every student is welcome.</p>'
        . '<p class="error" role="alert">' . $m . '</p>'
        . '<form method="post" action="/waitlist-api.php" accept-charset="UTF-8">'
        . '<div class="field"><label for="email">Email address</label>'
        . '<input id="email" name="email" type="email" autocomplete="email" inputmode="email" maxlength="254" required value="' . $e . '"></div>'
        . '<div class="consent"><input id="launch-consent" name="launch_consent" type="checkbox" value="1" required' . $checked . '>'
        . '<label for="launch-consent">Email me when MattrixToppers launches.</label></div>'
        . '<p class="fineprint">Read our <a href="/#privacy">privacy notice</a> before you submit.</p>'
        . '<div class="hp" aria-hidden="true"><label for="website">Website</label>'
        . '<input id="website" name="website" type="text" tabindex="-1" autocomplete="off"></div>'
        . '<input type="hidden" name="campaign" value="comeback">'
        . '<p class="wa-explain">We’ll save your email and open the community invite. You decide whether to join there.</p>'
        . '<div class="actions">'
        . '<button class="btn btn-secondary" type="submit" name="intent" value="email">Just join the waitlist</button>'
        . '<button class="btn btn-primary" type="submit" name="intent" value="whatsapp">Join &amp; open WhatsApp ↗</button>'
        . '</div><p class="promise">One launch email. No need to join a group.</p>'
        . '</form></section></div></main></body></html>';
    exit;
}

function mt_fail(int $status, string $code, string $message, string $email, bool $consent, ?int $retryAfter = null): void
{
    if (mt_is_json_request()) {
        $payload = ['ok' => false, 'error' => $code, 'message' => $message];
        if ($retryAfter !== null) {
            $payload['retry_after'] = $retryAfter;
        }
        mt_json($status, $payload, $retryAfter);
    }
    mt_html_error($status, $message, $email, $consent, $retryAfter);
}

/** Signed, short-lived, opaque receipt cookie. Carries intent only — no email. */
function mt_set_receipt_cookie(string $intent): void
{
    $secret = mt_config('SUPABASE_SERVICE_ROLE_KEY') ?? 'mt-receipt';
    $payload = rtrim(strtr(base64_encode(json_encode([
        'intent' => $intent,
        'exp' => time() + 600,
    ])), '+/', '-_'), '=');
    $sig = hash_hmac('sha256', $payload, $secret);
    $secure = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off');
    setcookie('mt_receipt', $payload . '.' . $sig, [
        'expires' => time() + 600,
        'path' => '/',
        'secure' => $secure,
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

function mt_success(string $intent): void
{
    if (mt_is_json_request()) {
        $payload = ['ok' => true, 'intent' => $intent];
        if ($intent === 'whatsapp') {
            $invite = mt_whatsapp_invite();
            if ($invite !== null) {
                $payload['whatsapp_url'] = $invite; // only after save, only on explicit choice
            }
        }
        mt_json(200, $payload);
    }
    mt_set_receipt_cookie($intent);
    mt_headers(303);
    header('Location: /receipt/');
    exit;
}

/* ---------- rate limiting (file-based, hashed keys, no raw IP/email) ---------- */
function mt_rate_limit(string $key, int $max): ?int
{
    $dir = mt_config('MT_RATE_LIMIT_DIR');
    if ($dir === null) {
        $above = dirname(__DIR__, 3) . '/mt-waitlist-ratelimit';
        $dir = is_dir($above) || @mkdir($above, 0700, true) ? $above : sys_get_temp_dir() . '/mt-waitlist-ratelimit';
    }
    if (!is_dir($dir)) {
        @mkdir($dir, 0700, true);
    }
    $file = $dir . '/' . hash('sha256', $key) . '.json';
    $fh = @fopen($file, 'c+');
    if ($fh === false) {
        return null; // limiter storage unavailable: fail open, DB + honeypot still guard
    }
    flock($fh, LOCK_EX);
    $raw = stream_get_contents($fh);
    $now = time();
    $hits = [];
    if (is_string($raw) && $raw !== '') {
        $decoded = json_decode($raw, true);
        if (is_array($decoded)) {
            foreach ($decoded as $t) {
                if (is_int($t) && $t > $now - MT_RATE_WINDOW) {
                    $hits[] = $t;
                }
            }
        }
    }
    $retry = null;
    if (count($hits) >= $max) {
        $retry = max(1, (min($hits) + MT_RATE_WINDOW) - $now);
    } else {
        $hits[] = $now;
        ftruncate($fh, 0);
        rewind($fh);
        fwrite($fh, json_encode($hits));
        fflush($fh);
    }
    flock($fh, LOCK_UN);
    fclose($fh);
    return $retry;
}

/* ---------- Supabase insert ---------- */
/** Returns true on durable save (incl. duplicate), false on DB failure. */
function mt_supabase_insert(string $emailNormalised, string $campaign, array $extra = []): bool
{
    $base = mt_config('SUPABASE_URL');
    $key = mt_config('SUPABASE_SERVICE_ROLE_KEY');
    if ($base === null || $key === null) {
        return false; // unconfigured backend must never pose as success
    }
    $url = rtrim($base, '/')
        . '/rest/v1/mt_waitlist';
    $row = [
        'email_normalised' => $emailNormalised,
        'campaign_id' => $campaign,
        // Consent to the launch email (column name kept for policy compatibility;
        // the waitlist is open to students of every age).
        'adult_affirmed' => true,
        'consent_at' => gmdate('Y-m-d\TH:i:s\Z'),
        'notice_version' => MT_NOTICE_VERSION,
        'state' => 'active',
    ];
    foreach (['name', 'goal', 'about'] as $k) {
        if (!empty($extra[$k])) {
            $row[$k] = $extra[$k];
        }
    }
    $body = json_encode([$row]);
    $headers = [
        'apikey: ' . $key,
        'Authorization: Bearer ' . $key,
        'Content-Type: application/json',
        // Duplicate (active, withdrawn or suppressed) is ignored, never
        // updated/reactivated, and outwardly identical to a fresh save.
        'Prefer: return=minimal',
    ];

    $send = function (string $payload) use ($url, $headers): int {
    $status = 0;
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => $payload,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 5,
            CURLOPT_CONNECTTIMEOUT => 3,
        ]);
        curl_exec($ch);
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);
    } else {
        $ctx = stream_context_create(['http' => [
            'method' => 'POST',
            'header' => implode("\r\n", $headers),
            'content' => $payload,
            'timeout' => 5,
            'ignore_errors' => true,
        ]]);
        @file_get_contents($url, false, $ctx);
        foreach ($http_response_header ?? [] as $line) {
            if (preg_match('#^HTTP/\S+ (\d{3})#', $line, $m)) {
                $status = (int) $m[1];
            }
        }
    }
    return $status;
    };
    $status = $send($body);
    if ($status === 400 && count($row) > 6) {
        // Optional profile columns may not exist yet — save the essentials.
        $baseRow = array_intersect_key($row, array_flip(
            ['email_normalised', 'campaign_id', 'adult_affirmed', 'consent_at', 'notice_version', 'state']));
        $status = $send(json_encode([$baseRow]));
    }
    // 201 created, 409 duplicate — both durable, never reactivates.
    return in_array($status, [200, 201, 204, 409], true);
}

/* ---------- request handling ---------- */
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    header('Allow: POST');
    mt_fail(405, 'method_not_allowed', 'Method not allowed.', '', false);
}
if ((int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > MT_MAX_BODY) {
    mt_fail(413, 'too_large', 'That submission was too large. Try again.', '', false);
}

// Same-origin defence: a present Origin/Referer must match this host.
$host = strtolower($_SERVER['HTTP_HOST'] ?? '');
foreach (['HTTP_ORIGIN', 'HTTP_REFERER'] as $headerName) {
    $value = $_SERVER[$headerName] ?? '';
    if ($value !== '') {
        $originHost = strtolower((string) parse_url($value, PHP_URL_HOST));
        $originPort = parse_url($value, PHP_URL_PORT);
        $expected = $originPort ? $originHost . ':' . $originPort : $originHost;
        if ($expected !== $host && $originHost !== $host) {
            mt_fail(403, 'forbidden_origin', 'That submission could not be accepted.', '', false);
        }
        break;
    }
}

$input = $_POST;
if (stripos($_SERVER['CONTENT_TYPE'] ?? '', 'application/json') !== false) {
    $raw = file_get_contents('php://input', false, null, 0, MT_MAX_BODY + 1);
    $decoded = is_string($raw) ? json_decode($raw, true) : null;
    $input = is_array($decoded) ? $decoded : [];
}

$emailRaw = is_string($input['email'] ?? null) ? trim($input['email']) : '';
$consentRaw = $input['launch_consent'] ?? ($input['adult_consent'] ?? null);
$consent = $consentRaw === true || $consentRaw === 1
    || (is_string($consentRaw) && in_array(strtolower($consentRaw), ['1', 'on', 'true', 'yes'], true));
$intent = ($input['intent'] ?? 'email') === 'whatsapp' ? 'whatsapp' : 'email';
$campaign = in_array($input['campaign'] ?? '', MT_CAMPAIGNS, true) ? $input['campaign'] : 'comeback';

// Honeypot: neutral success-looking receipt, nothing saved, no invite.
if (!empty($input['website'])) {
    mt_success('email');
}

$ip = $_SERVER['REMOTE_ADDR'] ?? 'unknown';
$retry = mt_rate_limit('ip:' . $ip, MT_RATE_IP_MAX);
if ($retry !== null) {
    mt_fail(429, 'rate_limited', 'Please wait a moment, then try again.', $emailRaw, $consent, $retry);
}

// Validation (server-side, regardless of page checks).
$validEmail = $emailRaw !== ''
    && strlen($emailRaw) <= 254
    && !preg_match('/\s/', $emailRaw)
    && filter_var($emailRaw, FILTER_VALIDATE_EMAIL) !== false;
if ($validEmail) {
    $at = strrpos($emailRaw, '@');
    $local = substr($emailRaw, 0, $at);
    $domain = substr($emailRaw, $at + 1);
    $validEmail = strlen($local) <= 64
        && strpos($domain, '.') !== false
        && strlen(substr(strrchr($domain, '.'), 1)) >= 2;
}
if (!$validEmail) {
    mt_fail(422, 'invalid_email', 'Check your email address. It looks like something’s missing.', $emailRaw, $consent);
}
if (!$consent) {
    mt_fail(422, 'consent_required', 'Please tick the box so we can email you at launch.', $emailRaw, $consent);
}

// Normalisation: trim + lowercase whole address; plus tags and dots preserved.
$emailNormalised = strtolower($emailRaw);

$retry = mt_rate_limit('email:' . $emailNormalised, MT_RATE_EMAIL_MAX);
if ($retry !== null) {
    mt_fail(429, 'rate_limited', 'Please wait a moment, then try again.', $emailRaw, $consent, $retry);
}

$clean = function ($v, int $max): string {
    $v = is_string($v) ? trim(strip_tags($v)) : '';
    return function_exists('mb_substr') ? mb_substr($v, 0, $max) : substr($v, 0, $max);
};
$extra = [
    'name' => $clean($input['name'] ?? '', 100),
    'goal' => $clean($input['goal'] ?? '', 160),
    'about' => $clean($input['about'] ?? '', 1000),
];
if (!mt_supabase_insert($emailNormalised, $campaign, $extra)) {
    mt_fail(503, 'save_failed', 'We couldn’t confirm that save. Your email is still here. Try again.', $emailRaw, $consent, 30);
}

mt_success($intent);
