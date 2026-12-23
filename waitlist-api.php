<?php
/**
 * MattrixToppers waitlist v3 — POST /waitlist-api.php
 * Hostinger LiteSpeed + PHP. Inserts into Supabase PostgreSQL via PostgREST
 * using the publishable (anon) key from server config; RLS anon-insert
 * policy on mt_waitlist is the guard. Never expose config values to JS.
 *
 * Server config (env preferred; else mt-waitlist-config.php ABOVE docroot,
 * docroot copy only as .htaccess-denied fallback):
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (holds the publishable key —
 *   name kept for contract compatibility), WHATSAPP_INVITE_URL
 * Optional: MT_CONFIG_FILE (absolute path), MT_RATE_LIMIT_DIR.
 *
 * Request fields (JSON or native form):
 *   email           required, normalised trim+lowercase
 *   adult_consent   required, must be truthy ("I'm 14 or older")
 *   launch_consent  optional separate launch-email consent (never forced)
 *   name, goal      optional, truncated 100 / 160 chars
 *   about           optional, truncated to 300 chars
 *   preference      optional: notes|courses|creator_batches|internships|
 *                   resume_tools|surprise_me (display labels also accepted)
 *   phone           optional, DRAFT-RECOVERY PURPOSE ONLY. Validated if
 *                   present, then discarded — never stored on completion,
 *                   never logged, never returned.
 *   intent          email|whatsapp (default email; Enter stays)
 *   campaign        comeback (default)
 *   idempotency_key optional 8-128 chars [A-Za-z0-9._-]; only its SHA-256
 *                   is stored (if the v3 column exists). Retries are safe:
 *                   unique email + deterministic gift make repeats identical.
 *   website         honeypot
 *
 * Gift campaign (brief §08): explicit ID comeback-24h-v3. The window start
 * lives in mt-campaign-start.txt BESIDE the config file (UTC ISO-8601).
 * It is created once, atomically, on the first eligible completed signup
 * if absent (parent may pre-create it at go-live so the page can show the
 * deadline before the first signup) and is NEVER reset by this code.
 * Window is [start, start+24h). Inside it, pack A/B/C is assigned
 * deterministically by hash(email_normalised + gift campaign), so retries
 * and fair repeats by existing subscribers return the same pack without
 * duplicate leads or any stored-profile disclosure.
 *
 * Responses:
 *   fetch JSON -> {ok, intent, gift:{pack,title,url,pdf_url,ends_at_ist}|null,
 *                  campaign:{active,ends_at_ist}, whatsapp_url?}
 *                 whatsapp_url only after durable save + intent=whatsapp.
 *   native POST -> 303 /receipt/ with signed HttpOnly mt_receipt cookie
 *                  (intent + gift pack only, 30 days, so the gift stays
 *                  reopenable after the window closes).
 *   Errors -> 422/429/503 JSON {ok:false,error,message} or HTML form.
 *   Duplicate active/withdrawn/suppressed email -> same outward success,
 *   never reactivates, never leaks prior status or profile.
 */

declare(strict_types=1);

const MT_CAMPAIGNS = ['comeback'];
const MT_GIFT_CAMPAIGN = 'comeback-24h-v3';
const MT_NOTICE_VERSION = '2026-12-24-v3';
const MT_MAX_BODY = 16384;
const MT_RATE_WINDOW = 600;          // 10 minutes
const MT_RATE_IP_MAX = 20;           // generous: shared campus networks
const MT_RATE_EMAIL_MAX = 5;
const MT_GIFT_TITLES = [
    'a' => 'I have no experience. What goes on my résumé?',
    'b' => 'Should I apply?',
    'c' => 'Tomorrow’s test, one page.',
];
const MT_PREFERENCES = [
    'notes' => 'notes', 'class notes' => 'notes',
    'courses' => 'courses',
    'creator_batches' => 'creator_batches', 'creator batches' => 'creator_batches',
    'internships' => 'internships',
    'resume_tools' => 'resume_tools', 'résumé tools' => 'resume_tools',
    'resume tools' => 'resume_tools',
    'surprise_me' => 'surprise_me', 'surprise me' => 'surprise_me',
];

/* ---------- config ---------- */
function mt_config_candidates(): array
{
    $candidates = [];
    $explicit = getenv('MT_CONFIG_FILE');
    if ($explicit !== false && $explicit !== '') {
        $candidates[] = $explicit;
    }
    $candidates[] = dirname(__DIR__) . '/mt-waitlist-config.php'; // above docroot (primary)
    $candidates[] = __DIR__ . '/mt-waitlist-config.php';          // docroot fallback, .htaccess-denied
    return $candidates;
}

function mt_config_file(): ?string
{
    foreach (mt_config_candidates() as $path) {
        if (is_readable($path)) {
            return $path;
        }
    }
    return null;
}

/** Directory that holds config-adjacent state (campaign start, drafts). */
function mt_state_dir(): string
{
    $file = mt_config_file();
    if ($file !== null) {
        return dirname($file);
    }
    $explicit = getenv('MT_CONFIG_FILE');
    if ($explicit !== false && $explicit !== '') {
        return dirname($explicit);
    }
    return dirname(__DIR__); // above docroot even if config is env-only
}

function mt_config(string $name): ?string
{
    $v = getenv($name);
    if ($v !== false && $v !== '') {
        return $v;
    }
    static $fileConfig = null;
    if ($fileConfig === null) {
        $fileConfig = [];
        $path = mt_config_file();
        if ($path !== null) {
            $loaded = require $path;
            if (is_array($loaded)) {
                $fileConfig = $loaded;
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

function mt_truthy($v): bool
{
    return $v === true || $v === 1
        || (is_string($v) && in_array(strtolower(trim($v)), ['1', 'on', 'true', 'yes'], true));
}

/* ---------- gift campaign window ---------- */
function mt_campaign_file(): string
{
    return mt_state_dir() . '/mt-campaign-start.txt';
}

/** @return array{state:string,start:?int} state: absent|ok|invalid */
function mt_campaign_peek(): array
{
    $file = mt_campaign_file();
    if (!is_file($file)) {
        return ['state' => 'absent', 'start' => null];
    }
    $raw = @file_get_contents($file);
    $raw = is_string($raw) ? trim($raw) : '';
    if ($raw === '') {
        return ['state' => 'invalid', 'start' => null];
    }
    $ts = ctype_digit($raw) ? (int) $raw : strtotime($raw);
    if ($ts === false || $ts <= 0) {
        return ['state' => 'invalid', 'start' => null]; // fail closed, never overwrite
    }
    return ['state' => 'ok', 'start' => $ts];
}

/**
 * Create the start file once (atomic under lock) with $tentativeStart if
 * absent; otherwise return the existing start. Never resets an existing
 * or unreadable file. Returns start ts, or null if it could not be
 * established (gift then stays off; signup itself still succeeds).
 */
function mt_campaign_commit(int $tentativeStart): ?int
{
    $file = mt_campaign_file();
    $fh = @fopen($file, 'c+');
    if ($fh === false) {
        $peek = mt_campaign_peek();
        return $peek['state'] === 'ok' ? $peek['start'] : null;
    }
    flock($fh, LOCK_EX);
    $raw = trim((string) stream_get_contents($fh));
    $start = null;
    if ($raw === '') {
        $iso = gmdate('Y-m-d\TH:i:s\Z', $tentativeStart);
        fwrite($fh, $iso . "\n");
        fflush($fh);
        $start = $tentativeStart;
    } else {
        $ts = ctype_digit($raw) ? (int) $raw : strtotime($raw);
        $start = ($ts !== false && $ts > 0) ? $ts : null;
    }
    flock($fh, LOCK_UN);
    fclose($fh);
    return $start;
}

function mt_ist(int $ts): string
{
    return (new DateTimeImmutable('@' . $ts))
        ->setTimezone(new DateTimeZone('Asia/Kolkata'))
        ->format('Y-m-d\TH:i:sP');
}

function mt_gift_pack(string $emailNormalised): string
{
    $hash = hash('sha256', $emailNormalised . '|' . MT_GIFT_CAMPAIGN);
    return ['a', 'b', 'c'][hexdec(substr($hash, 0, 8)) % 3];
}

function mt_gift_payload(string $pack, int $endTs): array
{
    return [
        'pack' => strtoupper($pack),
        'title' => MT_GIFT_TITLES[$pack],
        'url' => '/gifts/pack-' . $pack . '.html',
        'pdf_url' => '/gifts/pack-' . $pack . '.pdf',
        'ends_at_ist' => mt_ist($endTs),
    ];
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

function mt_html_error(int $status, string $message, string $email, bool $adult, bool $launch, ?int $retryAfter = null): void
{
    mt_headers($status);
    if ($retryAfter !== null) {
        header('Retry-After: ' . $retryAfter);
    }
    header('Content-Type: text/html; charset=utf-8');
    $e = htmlspecialchars($email, ENT_QUOTES, 'UTF-8');
    $m = htmlspecialchars($message, ENT_QUOTES, 'UTF-8');
    $adultChecked = $adult ? ' checked' : '';
    $launchChecked = $launch ? ' checked' : '';
    echo '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        . '<meta name="viewport" content="width=device-width, initial-scale=1">'
        . '<meta name="referrer" content="no-referrer">'
        . '<title>MattrixToppers — We’re coming back.</title>'
        . '<link rel="stylesheet" href="/assets/css/main.css"></head><body>'
        . '<main class="paper"><div class="wrap"><section class="join" id="join">'
        . '<h2>Get the launch link</h2><p class="join-sub">For students aged 18 and over.</p>'
        . '<p class="error" role="alert">' . $m . '</p>'
        . '<form method="post" action="/waitlist-api.php" accept-charset="UTF-8">'
        . '<div class="field"><label for="email">Email address</label>'
        . '<input id="email" name="email" type="email" autocomplete="email" inputmode="email" maxlength="254" required value="' . $e . '"></div>'
        . '<div class="consent"><input id="adult-consent" name="adult_consent" type="checkbox" value="1" required' . $adultChecked . '>'
        . '<label for="adult-consent">I’m 14 or older.</label></div>'
        . '<div class="consent"><input id="launch-consent" name="launch_consent" type="checkbox" value="1"' . $launchChecked . '>'
        . '<label for="launch-consent">Email me once when MattrixToppers launches.</label></div>'
        . '<p class="fineprint">Read our <a href="/#privacy">privacy notice</a> before you submit.</p>'
        . '<div class="hp" aria-hidden="true"><label for="website">Website</label>'
        . '<input id="website" name="website" type="text" tabindex="-1" autocomplete="off"></div>'
        . '<input type="hidden" name="campaign" value="comeback">'
        . '<p class="wa-explain">We’ll save your place first. WhatsApp will ask whether you want to join.</p>'
        . '<div class="actions">'
        . '<button class="btn btn-secondary" type="submit" name="intent" value="email">Just join the waitlist</button>'
        . '<button class="btn btn-primary" type="submit" name="intent" value="whatsapp">Join &amp; open WhatsApp ↗</button>'
        . '</div><p class="promise">One launch email. No need to join a group.</p>'
        . '</form></section></div></main></body></html>';
    exit;
}

function mt_fail(int $status, string $code, string $message, string $email, bool $adult, bool $launch, ?int $retryAfter = null): void
{
    if (mt_is_json_request()) {
        $payload = ['ok' => false, 'error' => $code, 'message' => $message];
        if ($retryAfter !== null) {
            $payload['retry_after'] = $retryAfter;
        }
        mt_json($status, $payload, $retryAfter);
    }
    mt_html_error($status, $message, $email, $adult, $launch, $retryAfter);
}

/** Signed opaque receipt cookie: intent + gift pack only — never an email. */
function mt_set_receipt_cookie(string $intent, ?string $pack, ?int $giftEndTs): void
{
    $secret = mt_config('SUPABASE_SERVICE_ROLE_KEY') ?? 'mt-receipt';
    $exp = time() + 30 * 86400;
    $payload = rtrim(strtr(base64_encode(json_encode([
        'intent' => $intent,
        'gift_pack' => $pack !== null ? strtoupper($pack) : null,
        'gift_ends_at_ist' => $giftEndTs !== null ? mt_ist($giftEndTs) : null,
        'exp' => $exp,
    ])), '+/', '-_'), '=');
    $sig = hash_hmac('sha256', $payload, $secret);
    $secure = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off');
    setcookie('mt_receipt', $payload . '.' . $sig, [
        'expires' => $exp,
        'path' => '/',
        'secure' => $secure,
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

function mt_success(string $intent, ?array $gift, array $campaign): void
{
    if (mt_is_json_request()) {
        $payload = ['ok' => true, 'intent' => $intent, 'gift' => $gift, 'campaign' => $campaign];
        if ($intent === 'whatsapp') {
            $invite = mt_whatsapp_invite();
            if ($invite !== null) {
                $payload['whatsapp_url'] = $invite; // only after save, only on explicit choice
            }
        }
        mt_json(200, $payload);
    }
    $pack = $gift !== null ? strtolower($gift['pack']) : null;
    $endTs = $gift !== null ? strtotime($gift['ends_at_ist']) : null;
    mt_set_receipt_cookie($intent, $pack, $endTs !== false ? $endTs : null);
    mt_headers(303);
    header('Location: /receipt/');
    exit;
}

/* ---------- rate limiting (file-based, hashed keys, no raw IP/email) ---------- */
function mt_rate_limit(string $key, int $max): ?int
{
    $dir = mt_config('MT_RATE_LIMIT_DIR');
    if ($dir === null) {
        $above = mt_state_dir() . '/mt-waitlist-ratelimit';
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

/* ---------- Supabase (PostgREST, publishable key + RLS) ---------- */
/** @return array{0:int,1:string} [HTTP status, body] */
function mt_supabase_request(string $method, string $path, ?array $body, array $extraHeaders = []): array
{
    $base = mt_config('SUPABASE_URL');
    $key = mt_config('SUPABASE_SERVICE_ROLE_KEY');
    if ($base === null || $key === null) {
        return [0, ''];
    }
    $url = rtrim($base, '/') . '/rest/v1/' . $path;
    $headers = array_merge([
        'apikey: ' . $key,
        'Authorization: Bearer ' . $key,
        'Content-Type: application/json',
    ], $extraHeaders);
    $payload = $body !== null ? json_encode($body) : null;
    $status = 0;
    $responseBody = '';
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        curl_setopt_array($ch, [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_POSTFIELDS => $payload,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_TIMEOUT => 5,
            CURLOPT_CONNECTTIMEOUT => 3,
        ]);
        $result = curl_exec($ch);
        $responseBody = is_string($result) ? $result : '';
        $status = (int) curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        curl_close($ch);
    } else {
        $ctx = stream_context_create(['http' => [
            'method' => $method,
            'header' => implode("\r\n", $headers),
            'content' => $payload ?? '',
            'timeout' => 5,
            'ignore_errors' => true,
        ]]);
        $result = @file_get_contents($url, false, $ctx);
        $responseBody = is_string($result) ? $result : '';
        foreach ($http_response_header ?? [] as $line) {
            if (preg_match('#^HTTP/\S+ (\d{3})#', $line, $m)) {
                $status = (int) $m[1];
            }
        }
    }
    return [$status, $responseBody];
}

/**
 * Insert one waitlist row. Returns true on durable save (incl. duplicate),
 * false on DB failure. Optional v3/profile columns are stripped in tiers
 * on HTTP 400 so signup still works before supabase-v3.sql is applied;
 * the gift stays recomputable deterministically either way.
 */
function mt_supabase_insert(array $row): bool
{
    if (mt_config('SUPABASE_URL') === null || mt_config('SUPABASE_SERVICE_ROLE_KEY') === null) {
        return false; // unconfigured backend must never pose as success
    }
    $tiers = [
        $row,
        array_diff_key($row, array_flip(['preference', 'launch_consent', 'idempotency_key_hash'])),
        array_diff_key($row, array_flip(
            ['preference', 'launch_consent', 'idempotency_key_hash', 'gift_pack', 'gift_assigned_at'])),
        array_intersect_key($row, array_flip(
            ['email_normalised', 'campaign_id', 'adult_affirmed', 'consent_at', 'notice_version', 'state'])),
    ];
    $status = 0;
    foreach ($tiers as $i => $tier) {
        if ($i > 0 && $tier === $tiers[$i - 1]) {
            continue;
        }
        [$status] = mt_supabase_request('POST', 'mt_waitlist', [$tier], ['Prefer: return=minimal']);
        if ($status !== 400) {
            break;
        }
    }
    // 201 created, 409 duplicate (active/withdrawn/suppressed) — both
    // durable, never updated or reactivated, outwardly identical.
    return in_array($status, [200, 201, 204, 409], true);
}

/** Best-effort draft removal on completion (brief §09). Never blocks signup. */
function mt_delete_draft_on_completion(): void
{
    $token = $_COOKIE['mt_draft'] ?? '';
    if (!is_string($token) || !preg_match('/^[A-Za-z0-9_-]{32,128}$/', $token)) {
        return;
    }
    $hash = hash('sha256', $token);
    mt_supabase_request(
        'DELETE',
        'mt_waitlist_drafts?token_hash=eq.' . $hash,
        null,
        ['x-mt-draft-token: ' . $token, 'Prefer: return=minimal']
    );
    $file = mt_state_dir() . '/mt-drafts/' . $hash . '.json';
    if (is_file($file)) {
        @unlink($file);
    }
    setcookie('mt_draft', '', [
        'expires' => time() - 3600, 'path' => '/', 'secure' => true,
        'httponly' => true, 'samesite' => 'Lax',
    ]);
}

/* ---------- validation helpers ---------- */
function mt_valid_email(string $email): bool
{
    if ($email === '' || strlen($email) > 254 || preg_match('/\s/', $email)
        || filter_var($email, FILTER_VALIDATE_EMAIL) === false) {
        return false;
    }
    $at = strrpos($email, '@');
    $local = substr($email, 0, $at);
    $domain = substr($email, $at + 1);
    return strlen($local) <= 64
        && strpos($domain, '.') !== false
        && strlen(substr(strrchr($domain, '.'), 1)) >= 2;
}

/** E.164-ish: +<7-15 digits>; a bare 10-digit Indian number becomes +91…. */
function mt_normalise_phone(string $raw): ?string
{
    $clean = preg_replace('/[\s\-()]+/', '', trim($raw));
    if (!is_string($clean) || $clean === '') {
        return null;
    }
    if (preg_match('/^[6-9]\d{9}$/', $clean)) {
        $clean = '+91' . $clean;
    }
    return preg_match('/^\+[1-9]\d{7,14}$/', $clean) ? $clean : null;
}

/* ---------- request handling ---------- */
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'GET' && isset($_GET['campaign'])) {
    $peek = mt_campaign_peek();
    $now = time();
    $active = $peek['state'] === 'ok' && $now >= $peek['start'] && $now < $peek['start'] + 86400;
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: private, no-store');
    echo json_encode(['campaign' => ['active' => $active,
        'ends_at_ist' => $peek['state'] === 'ok' ? mt_ist($peek['start'] + 86400) : null]]);
    exit;
}
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    header('Allow: POST');
    mt_fail(405, 'method_not_allowed', 'Method not allowed.', '', false, false);
}
if ((int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > MT_MAX_BODY) {
    mt_fail(413, 'too_large', 'That submission was too large. Try again.', '', false, false);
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
            mt_fail(403, 'forbidden_origin', 'That submission could not be accepted.', '', false, false);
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
$adultConsent = mt_truthy($input['adult_consent'] ?? null);
$launchConsent = mt_truthy($input['launch_consent'] ?? null);
$intent = ($input['intent'] ?? 'email') === 'whatsapp' ? 'whatsapp' : 'email';
$campaign = in_array($input['campaign'] ?? '', MT_CAMPAIGNS, true) ? $input['campaign'] : 'comeback';

// Honeypot: neutral success-looking response, nothing saved, no gift,
// no invite, and the campaign clock is NOT started by a bot.
if (!empty($input['website'])) {
    mt_success('email', null, ['active' => false, 'ends_at_ist' => null]);
}

$ip = $_SERVER['REMOTE_ADDR'] ?? 'unknown';
$retry = mt_rate_limit('ip:' . $ip, MT_RATE_IP_MAX);
if ($retry !== null) {
    mt_fail(429, 'rate_limited', 'Please wait a moment, then try again.', $emailRaw, $adultConsent, $launchConsent, $retry);
}

if (!mt_valid_email($emailRaw)) {
    mt_fail(422, 'invalid_email', 'Check your email address. It looks like something’s missing.', $emailRaw, $adultConsent, $launchConsent);
}
if (!$adultConsent) {
    mt_fail(422, 'adult_consent_required', 'Please confirm you’re 14 or older to join this waitlist.', $emailRaw, $adultConsent, $launchConsent);
}

// Phone is draft-recovery only: validate if supplied, then discard it.
// It is never written to mt_waitlist, logs, or the response.
$phoneRaw = is_string($input['phone'] ?? null) ? trim($input['phone']) : '';
if ($phoneRaw !== '' && mt_normalise_phone($phoneRaw) === null) {
    mt_fail(422, 'invalid_phone', 'Check that phone number, including the country code.', $emailRaw, $adultConsent, $launchConsent);
}
unset($phoneRaw);

$idempotencyKey = is_string($input['idempotency_key'] ?? null) ? trim($input['idempotency_key']) : '';
if ($idempotencyKey !== '' && !preg_match('/^[A-Za-z0-9._-]{8,128}$/', $idempotencyKey)) {
    mt_fail(422, 'invalid_idempotency_key', 'That submission could not be accepted. Try again.', $emailRaw, $adultConsent, $launchConsent);
}

// Normalisation: trim + lowercase whole address; plus tags and dots preserved.
$emailNormalised = strtolower($emailRaw);

$retry = mt_rate_limit('email:' . $emailNormalised, MT_RATE_EMAIL_MAX);
if ($retry !== null) {
    mt_fail(429, 'rate_limited', 'Please wait a moment, then try again.', $emailRaw, $adultConsent, $launchConsent, $retry);
}

$clean = function ($v, int $max): string {
    $v = is_string($v) ? trim(strip_tags($v)) : '';
    return function_exists('mb_substr') ? mb_substr($v, 0, $max) : substr($v, 0, $max);
};
$preferenceRaw = is_string($input['preference'] ?? null)
    ? strtolower(trim($input['preference'])) : '';
$preference = MT_PREFERENCES[$preferenceRaw] ?? null; // unknown -> ignored, never blocks signup

/* Gift eligibility, decided before insert so the row can carry the pack.
   If the start file is absent this signup is the first eligible one:
   tentatively start now, but only commit the file AFTER a durable save,
   so a DB outage never starts the clock. */
$now = time();
$peek = mt_campaign_peek();
$tentativeStart = null;
$windowStart = null;
if ($peek['state'] === 'ok') {
    $windowStart = $peek['start'];
} elseif ($peek['state'] === 'absent') {
    $tentativeStart = $now;
    $windowStart = $now;
} // 'invalid' -> gift off, signup proceeds evergreen, file untouched
$inWindow = $windowStart !== null && $now >= $windowStart && $now < $windowStart + 86400;
$pack = $inWindow ? mt_gift_pack($emailNormalised) : null;

$row = [
    'email_normalised' => $emailNormalised,
    'campaign_id' => $campaign,
    'adult_affirmed' => true, // genuinely the 14+ affirmation in v3
    'consent_at' => gmdate('Y-m-d\TH:i:s\Z'),
    'notice_version' => MT_NOTICE_VERSION,
    'state' => 'active',
];
$name = $clean($input['name'] ?? '', 100);
$goal = $clean($input['goal'] ?? '', 160);
$about = $clean($input['about'] ?? '', 300);
if ($name !== '') {
    $row['name'] = $name;
}
if ($goal !== '') {
    $row['goal'] = $goal;
}
if ($about !== '') {
    $row['about'] = $about;
}
if ($preference !== null) {
    $row['preference'] = $preference;
}
$row['launch_consent'] = $launchConsent;
if ($pack !== null) {
    $row['gift_pack'] = strtoupper($pack);
    $row['gift_assigned_at'] = gmdate('Y-m-d\TH:i:s\Z', $now);
}
if ($idempotencyKey !== '') {
    $row['idempotency_key_hash'] = hash('sha256', $idempotencyKey);
}

if (!mt_supabase_insert($row)) {
    mt_fail(503, 'save_failed', 'We couldn’t confirm that save. Your email is still here. Try again.', $emailRaw, $adultConsent, $launchConsent, 30);
}

/* Durable save (fresh or fair repeat). Now commit the campaign start if
   this was the first eligible signup; a concurrent first signup may have
   committed an earlier start — adopt it (still inside its window). */
$gift = null;
$campaignOut = ['active' => false, 'ends_at_ist' => null];
if ($tentativeStart !== null) {
    $committed = mt_campaign_commit($tentativeStart);
    if ($committed !== null) {
        $windowStart = $committed;
    } else {
        $windowStart = null; // could not establish window: no gift promised
        $pack = null;
    }
}
if ($windowStart !== null) {
    $endTs = $windowStart + 86400;
    $active = $now >= $windowStart && $now < $endTs;
    $campaignOut = ['active' => $active, 'ends_at_ist' => mt_ist($endTs)];
    if ($active) {
        // Recompute from the committed start: same pack on every retry.
        $gift = mt_gift_payload(mt_gift_pack($emailNormalised), $endTs);
    }
}

mt_delete_draft_on_completion();
mt_success($intent, $gift, $campaignOut);
