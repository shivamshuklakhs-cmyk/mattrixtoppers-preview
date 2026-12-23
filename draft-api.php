<?php
/**
 * MattrixToppers waitlist drafts v3 — POST /draft-api.php (brief §09)
 *
 * A draft is ONLY a consented contact saved so the visitor can finish
 * within 24 hours on the same device. It is not a waitlist entry, never
 * counted as a lead, never used for outreach, push, or gifts. No free
 * text is accepted or stored. Drafts live in mt_waitlist_drafts (see
 * supabase-v3.sql), separate from subscribers.
 *
 * Actions (JSON or form POST, field `action`):
 *   save    Requires adult_consent=1 AND draft_optin=1 AND a valid email
 *           OR valid phone. Stores only contact + consent version +
 *           expiry (+ SHA-256 of the resume token). Sets opaque cookie
 *           mt_draft (HttpOnly, SameSite=Lax, Secure, 24h). Re-saving
 *           with an existing cookie replaces that draft (deliberate
 *           update) and restarts the 24h expiry — never silently.
 *           Response: {ok, expires_at_ist, storage:'supabase'|'file'}
 *   resume  Cookie-only. Returns {ok, draft:{email,phone,expires_at_ist}}
 *           for same-device prefill, or 404 {ok:false,error:'no_draft'} /
 *           410 'draft_expired' (expired drafts are deleted on sight).
 *           UI must mask the contact until the visitor taps continue.
 *   delete  Cookie-only. Deletes the draft and clears the cookie.
 *           Idempotent: {ok:true} even if nothing was stored. Turning
 *           the draft switch off in the UI must call this and cancel
 *           any pending save so a late write cannot recreate it.
 *
 * Storage: Supabase mt_waitlist_drafts via publishable key + RLS
 * (anon insert; select/delete only when the x-mt-draft-token header
 * hashes to the row's token_hash — see supabase-v3.sql). If the table
 * does not exist yet (migration not run), falls back to one JSON file
 * per draft in mt-drafts/ beside the config file (above docroot,
 * 0700 dir / 0600 files) and reports storage:'file' so the gap is
 * visible. Expired file drafts are swept opportunistically on save;
 * expired DB rows need the cleanup job in supabase-v3.sql.
 *
 * Note: Secure cookie means resume only works over HTTPS (production).
 * On plain-http local staging the cookie will not stick — by design.
 */

declare(strict_types=1);

const MT_DRAFT_NOTICE_VERSION = '2026-12-24-v3';
const MT_DRAFT_TTL = 86400; // 24 hours, never silently extended
const MT_DRAFT_MAX_BODY = 4096;
const MT_DRAFT_RATE_WINDOW = 600;
const MT_DRAFT_RATE_IP_MAX = 30;
const MT_DRAFT_RATE_CONTACT_MAX = 10;

/* ---------- config (same contract as waitlist-api.php) ---------- */
function mt_draft_config_file(): ?string
{
    $candidates = [];
    $explicit = getenv('MT_CONFIG_FILE');
    if ($explicit !== false && $explicit !== '') {
        $candidates[] = $explicit;
    }
    $candidates[] = dirname(__DIR__) . '/mt-waitlist-config.php';
    $candidates[] = __DIR__ . '/mt-waitlist-config.php';
    foreach ($candidates as $path) {
        if (is_readable($path)) {
            return $path;
        }
    }
    return null;
}

function mt_draft_state_dir(): string
{
    $file = mt_draft_config_file();
    if ($file !== null) {
        return dirname($file);
    }
    $explicit = getenv('MT_CONFIG_FILE');
    if ($explicit !== false && $explicit !== '') {
        return dirname($explicit);
    }
    return dirname(__DIR__);
}

function mt_draft_config(string $name): ?string
{
    $v = getenv($name);
    if ($v !== false && $v !== '') {
        return $v;
    }
    static $fileConfig = null;
    if ($fileConfig === null) {
        $fileConfig = [];
        $path = mt_draft_config_file();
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

function mt_draft_truthy($v): bool
{
    return $v === true || $v === 1
        || (is_string($v) && in_array(strtolower(trim($v)), ['1', 'on', 'true', 'yes'], true));
}

/* ---------- responses ---------- */
function mt_draft_json(int $status, array $payload, ?int $retryAfter = null): void
{
    http_response_code($status);
    header('Cache-Control: private, no-store');
    header('X-Content-Type-Options: nosniff');
    header('Referrer-Policy: no-referrer');
    if ($retryAfter !== null) {
        header('Retry-After: ' . $retryAfter);
    }
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode($payload);
    exit;
}

function mt_draft_fail(int $status, string $code, string $message, ?int $retryAfter = null): void
{
    $payload = ['ok' => false, 'error' => $code, 'message' => $message];
    if ($retryAfter !== null) {
        $payload['retry_after'] = $retryAfter;
    }
    mt_draft_json($status, $payload, $retryAfter);
}

function mt_draft_ist(int $ts): string
{
    return (new DateTimeImmutable('@' . $ts))
        ->setTimezone(new DateTimeZone('Asia/Kolkata'))
        ->format('Y-m-d\TH:i:sP');
}

function mt_draft_set_cookie(string $token, int $expiresTs): void
{
    setcookie('mt_draft', $token, [
        'expires' => $expiresTs,
        'path' => '/',
        'secure' => true, // HTTPS only, per brief
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
}

function mt_draft_clear_cookie(): void
{
    setcookie('mt_draft', '', [
        'expires' => time() - 3600, 'path' => '/', 'secure' => true,
        'httponly' => true, 'samesite' => 'Lax',
    ]);
}

function mt_draft_cookie_token(): ?string
{
    $token = $_COOKIE['mt_draft'] ?? '';
    return is_string($token) && preg_match('/^[A-Za-z0-9_-]{32,128}$/', $token) ? $token : null;
}

/* ---------- rate limiting (hashed keys, no raw IP/contact) ---------- */
function mt_draft_rate_limit(string $key, int $max): ?int
{
    $dir = mt_draft_config('MT_RATE_LIMIT_DIR');
    if ($dir === null) {
        $above = mt_draft_state_dir() . '/mt-waitlist-ratelimit';
        $dir = is_dir($above) || @mkdir($above, 0700, true) ? $above : sys_get_temp_dir() . '/mt-waitlist-ratelimit';
    }
    if (!is_dir($dir)) {
        @mkdir($dir, 0700, true);
    }
    $file = $dir . '/' . hash('sha256', 'draft:' . $key) . '.json';
    $fh = @fopen($file, 'c+');
    if ($fh === false) {
        return null;
    }
    flock($fh, LOCK_EX);
    $raw = stream_get_contents($fh);
    $now = time();
    $hits = [];
    if (is_string($raw) && $raw !== '') {
        $decoded = json_decode($raw, true);
        if (is_array($decoded)) {
            foreach ($decoded as $t) {
                if (is_int($t) && $t > $now - MT_DRAFT_RATE_WINDOW) {
                    $hits[] = $t;
                }
            }
        }
    }
    $retry = null;
    if (count($hits) >= $max) {
        $retry = max(1, (min($hits) + MT_DRAFT_RATE_WINDOW) - $now);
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

/* ---------- Supabase ---------- */
/** @return array{0:int,1:string} */
function mt_draft_supabase(string $method, string $path, ?array $body, array $extraHeaders = []): array
{
    $base = mt_draft_config('SUPABASE_URL');
    $key = mt_draft_config('SUPABASE_SERVICE_ROLE_KEY');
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

/** True when the response says the drafts table simply is not there yet. */
function mt_draft_table_missing(int $status, string $body): bool
{
    if ($status === 404) {
        return true;
    }
    return $status === 400 && (strpos($body, 'PGRST205') !== false
        || strpos($body, '42P01') !== false
        || stripos($body, 'mt_waitlist_drafts') !== false);
}

/* ---------- file fallback (above docroot, beside config) ---------- */
function mt_draft_file_dir(): string
{
    return mt_draft_state_dir() . '/mt-drafts';
}

function mt_draft_file_path(string $tokenHash): string
{
    return mt_draft_file_dir() . '/' . $tokenHash . '.json';
}

function mt_draft_file_save(string $tokenHash, array $record): bool
{
    $dir = mt_draft_file_dir();
    if (!is_dir($dir) && !@mkdir($dir, 0700, true)) {
        return false;
    }
    @chmod($dir, 0700);
    // Opportunistic expiry sweep, bounded so save stays fast.
    $now = time();
    $files = glob($dir . '/*.json') ?: [];
    foreach (array_slice($files, 0, 200) as $f) {
        $data = json_decode((string) @file_get_contents($f), true);
        if (!is_array($data) || (int) ($data['expires_at_ts'] ?? 0) <= $now) {
            @unlink($f);
        }
    }
    $path = mt_draft_file_path($tokenHash);
    $ok = @file_put_contents($path, json_encode($record), LOCK_EX) !== false;
    if ($ok) {
        @chmod($path, 0600);
    }
    return $ok;
}

function mt_draft_file_load(string $tokenHash): ?array
{
    $path = mt_draft_file_path($tokenHash);
    if (!is_file($path)) {
        return null;
    }
    $data = json_decode((string) @file_get_contents($path), true);
    return is_array($data) ? $data : null;
}

function mt_draft_delete_everywhere(string $token): void
{
    $hash = hash('sha256', $token);
    mt_draft_supabase(
        'DELETE',
        'mt_waitlist_drafts?token_hash=eq.' . $hash,
        null,
        ['x-mt-draft-token: ' . $token, 'Prefer: return=minimal']
    );
    $path = mt_draft_file_path($hash);
    if (is_file($path)) {
        @unlink($path);
    }
}

/* ---------- validation ---------- */
function mt_draft_valid_email(string $email): bool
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

function mt_draft_normalise_phone(string $raw): ?string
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
if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'POST') {
    header('Allow: POST');
    mt_draft_fail(405, 'method_not_allowed', 'Method not allowed.');
}
if ((int) ($_SERVER['CONTENT_LENGTH'] ?? 0) > MT_DRAFT_MAX_BODY) {
    mt_draft_fail(413, 'too_large', 'That submission was too large. Try again.');
}

$host = strtolower($_SERVER['HTTP_HOST'] ?? '');
foreach (['HTTP_ORIGIN', 'HTTP_REFERER'] as $headerName) {
    $value = $_SERVER[$headerName] ?? '';
    if ($value !== '') {
        $originHost = strtolower((string) parse_url($value, PHP_URL_HOST));
        $originPort = parse_url($value, PHP_URL_PORT);
        $expected = $originPort ? $originHost . ':' . $originPort : $originHost;
        if ($expected !== $host && $originHost !== $host) {
            mt_draft_fail(403, 'forbidden_origin', 'That submission could not be accepted.');
        }
        break;
    }
}

$input = $_POST;
if (stripos($_SERVER['CONTENT_TYPE'] ?? '', 'application/json') !== false) {
    $raw = file_get_contents('php://input', false, null, 0, MT_DRAFT_MAX_BODY + 1);
    $decoded = is_string($raw) ? json_decode($raw, true) : null;
    $input = is_array($decoded) ? $decoded : [];
}
$action = is_string($input['action'] ?? null) ? strtolower(trim($input['action'])) : '';
if (!in_array($action, ['save', 'resume', 'delete'], true)) {
    mt_draft_fail(422, 'invalid_action', 'That submission could not be accepted.');
}

$ip = $_SERVER['REMOTE_ADDR'] ?? 'unknown';
$retry = mt_draft_rate_limit('ip:' . $ip, MT_DRAFT_RATE_IP_MAX);
if ($retry !== null) {
    mt_draft_fail(429, 'rate_limited', 'Please wait a moment, then try again.', $retry);
}

/* ----- delete ----- */
if ($action === 'delete') {
    $token = mt_draft_cookie_token();
    if ($token !== null) {
        mt_draft_delete_everywhere($token);
    }
    mt_draft_clear_cookie();
    mt_draft_json(200, ['ok' => true, 'deleted' => true]);
}

/* ----- resume ----- */
if ($action === 'resume') {
    $token = mt_draft_cookie_token();
    if ($token === null) {
        mt_draft_fail(404, 'no_draft', 'No saved draft on this device.');
    }
    $hash = hash('sha256', $token);
    $record = null;

    [$status, $body] = mt_draft_supabase(
        'GET',
        'mt_waitlist_drafts?token_hash=eq.' . $hash
            . '&select=contact_email,contact_phone,consent_version,expires_at&limit=1',
        null,
        ['x-mt-draft-token: ' . $token]
    );
    if ($status === 200) {
        $rows = json_decode($body, true);
        if (is_array($rows) && isset($rows[0]) && is_array($rows[0])) {
            $exp = strtotime((string) ($rows[0]['expires_at'] ?? ''));
            $record = [
                'email' => $rows[0]['contact_email'] ?? null,
                'phone' => $rows[0]['contact_phone'] ?? null,
                'expires_at_ts' => $exp !== false ? $exp : 0,
            ];
        }
    }
    if ($record === null) {
        $file = mt_draft_file_load($hash);
        if ($file !== null) {
            $record = [
                'email' => $file['contact_email'] ?? null,
                'phone' => $file['contact_phone'] ?? null,
                'expires_at_ts' => (int) ($file['expires_at_ts'] ?? 0),
            ];
        }
    }
    if ($record === null) {
        mt_draft_clear_cookie();
        mt_draft_fail(404, 'no_draft', 'No saved draft on this device.');
    }
    if ($record['expires_at_ts'] <= time()) {
        mt_draft_delete_everywhere($token);
        mt_draft_clear_cookie();
        mt_draft_fail(410, 'draft_expired', 'That saved draft has expired. You can start again.');
    }
    mt_draft_json(200, [
        'ok' => true,
        'draft' => [
            'email' => $record['email'],
            'phone' => $record['phone'],
            'expires_at_ist' => mt_draft_ist($record['expires_at_ts']),
        ],
    ]);
}

/* ----- save ----- */
if (!mt_draft_truthy($input['adult_consent'] ?? null)) {
    mt_draft_fail(422, 'adult_consent_required', 'Please confirm you’re 14 or older first.');
}
if (!mt_draft_truthy($input['draft_optin'] ?? null)) {
    mt_draft_fail(422, 'draft_optin_required', 'Turn on “Save my draft” if you want us to keep this for 24 hours.');
}
// ONLY contact fields are read. Any name/goal/about in the payload is
// ignored by design — free text never enters a draft.
$emailRaw = is_string($input['email'] ?? null) ? trim($input['email']) : '';
$phoneRaw = is_string($input['phone'] ?? null) ? trim($input['phone']) : '';
$email = null;
$phone = null;
if ($emailRaw !== '') {
    if (!mt_draft_valid_email($emailRaw)) {
        mt_draft_fail(422, 'invalid_email', 'Check your email address. It looks like something’s missing.');
    }
    $email = strtolower($emailRaw);
}
if ($phoneRaw !== '') {
    $phone = mt_draft_normalise_phone($phoneRaw);
    if ($phone === null) {
        mt_draft_fail(422, 'invalid_phone', 'Check that phone number, including the country code.');
    }
}
if ($email === null && $phone === null) {
    mt_draft_fail(422, 'contact_required', 'Add a complete email or phone number to save a draft.');
}

$retry = mt_draft_rate_limit('contact:' . ($email ?? $phone), MT_DRAFT_RATE_CONTACT_MAX);
if ($retry !== null) {
    mt_draft_fail(429, 'rate_limited', 'Please wait a moment, then try again.', $retry);
}

// Deliberate update replaces the previous draft on this device.
$oldToken = mt_draft_cookie_token();
if ($oldToken !== null) {
    mt_draft_delete_everywhere($oldToken);
}

$token = rtrim(strtr(base64_encode(random_bytes(32)), '+/', '-_'), '=');
$tokenHash = hash('sha256', $token);
$expiresTs = time() + MT_DRAFT_TTL;
$record = [
    'token_hash' => $tokenHash,
    'contact_email' => $email,
    'contact_phone' => $phone,
    'consent_version' => MT_DRAFT_NOTICE_VERSION,
    'expires_at' => gmdate('Y-m-d\TH:i:s\Z', $expiresTs),
];

[$status, $body] = mt_draft_supabase('POST', 'mt_waitlist_drafts', [$record], ['Prefer: return=minimal']);
$storage = null;
if (in_array($status, [200, 201, 204], true)) {
    $storage = 'supabase';
} elseif (mt_draft_table_missing($status, $body) || $status === 0) {
    // Migration not run yet (or Supabase unconfigured): file fallback
    // above docroot, flagged in the response and BACKEND-README.md.
    $fileRecord = $record + ['expires_at_ts' => $expiresTs];
    if (mt_draft_file_save($tokenHash, $fileRecord)) {
        $storage = 'file';
    }
}
if ($storage === null) {
    // Never claim a draft was saved when it was not.
    mt_draft_fail(503, 'save_failed', 'We couldn’t save that draft. Nothing was stored — try again.', 30);
}

mt_draft_set_cookie($token, $expiresTs);
mt_draft_json(200, [
    'ok' => true,
    'expires_at_ist' => mt_draft_ist($expiresTs),
    'storage' => $storage,
]);
