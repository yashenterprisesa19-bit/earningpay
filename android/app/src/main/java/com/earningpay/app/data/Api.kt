package com.earningpay.app.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException

/**
 * Network failure carrying only a safe, user-facing message.
 * Server output is trimmed to its first line so SQL/stack traces can never
 * reach the UI (requirement: never expose server internals).
 */
class ApiException(val userMessage: String, val offline: Boolean = false, val status: Int = 0) : Exception(userMessage)

/**
 * Thin client for the EXISTING EarningPay backend. Every call maps 1:1 to a
 * route the website already uses — no new business logic lives in the app.
 */
object Api {
    const val DEFAULT_BASE_URL = "https://3000-igwkj7pc1u9wwjdrajyjm.e2b.app"
    @Volatile
    var baseUrl: String = DEFAULT_BASE_URL

    suspend fun get(path: String, token: String? = null): JSONObject = request("GET", path, null, token)

    suspend fun post(path: String, body: JSONObject = JSONObject(), token: String? = null): JSONObject =
        request("POST", path, body, token)

    private suspend fun request(method: String, path: String, body: JSONObject?, token: String?): JSONObject =
        withContext(Dispatchers.IO) {
            try {
                val conn = (URL(baseUrl + path).openConnection() as HttpURLConnection)
                conn.requestMethod = method
                conn.connectTimeout = 15_000
                conn.readTimeout = 25_000
                conn.setRequestProperty("Accept", "application/json")
                conn.setRequestProperty("Content-Type", "application/json")
                if (!token.isNullOrBlank()) conn.setRequestProperty("Authorization", "Bearer $token")
                if (body != null) {
                    conn.doOutput = true
                    conn.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
                }
                val code = conn.responseCode
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val text = try {
                    stream?.bufferedReader()?.use { r -> r.readText() } ?: ""
                } catch (e: Exception) { "" }
                val json = try {
                    if (text.isBlank()) JSONObject() else JSONObject(text)
                } catch (e: Exception) { JSONObject() }
                if (code in 200..299) return@withContext json
                val raw = json.optString("error").ifBlank { json.optString("message") }
                val clean = (if (raw.isBlank()) "Request failed. Please try again." else raw)
                    .lineSequence().first().take(240)
                throw ApiException(clean, status = code)
            } catch (e: ApiException) {
                throw e
            } catch (e: UnknownHostException) {
                throw ApiException("You appear to be offline. Check your connection and retry.", offline = true)
            } catch (e: ConnectException) {
                throw ApiException("Cannot reach EarningPay servers. Check your connection and retry.", offline = true)
            } catch (e: SocketTimeoutException) {
                throw ApiException("Connection timed out. Please retry.", offline = false)
            } catch (e: IOException) {
                throw ApiException("Network error. Please check your connection and retry.", offline = true)
            }
        }

    // ---------------- existing backend routes ----------------

    /** POST /api/auth/register — existing registration rules, referral code from backend. */
    suspend fun register(email: String, password: String, name: String, phone: String, referral: String): JSONObject {
        val body = JSONObject()
            .put("email", email)
            .put("password", password)
            .put("name", name)
            .put("phone", phone)
        if (referral.isNotBlank()) body.put("referralCode", referral)
        return post("/api/auth/register", body)
    }

    /** POST /api/auth/login — accepts email (or uid) + password. */
    suspend fun login(identifier: String, password: String): JSONObject =
        post("/api/auth/login", JSONObject().put("email", identifier).put("password", password))

    /** GET /api/auth/me — validates the stored session against the backend. */
    suspend fun me(token: String): JSONObject = get("/api/auth/me", token)

    suspend fun logout(token: String): JSONObject = post("/api/auth/logout", JSONObject(), token)

    /** POST /api/auth/otp/request — TEST-mode OTP (no SMS), backend-generated. */
    suspend fun otpRequest(phone: String, dial: String): JSONObject =
        post("/api/auth/otp/request", JSONObject().put("phone", phone).put("countryCode", dial))

    /** POST /api/auth/otp/verify — verifies OTP and creates the backend session. */
    suspend fun otpVerify(phone: String, dial: String, otp: String): JSONObject =
        post("/api/auth/otp/verify", JSONObject().put("phone", phone).put("countryCode", dial).put("otp", otp))

    /** GET /api/local/node?path=... — the same data bridge the website pages use. */
    suspend fun readNode(path: String, token: String): JSONObject =
        get("/api/local/node?path=" + java.net.URLEncoder.encode(path, "UTF-8"), token)

    /** GET /api/team/:uid — database-backed team statistics. */
    suspend fun team(uid: String, token: String): JSONObject =
        get("/api/team/" + java.net.URLEncoder.encode(uid, "UTF-8"), token)

    /**
     * GET /api/home/live-feed?kind=... — the SAME genuine live feed the
     * website homepage uses: completed withdrawals (5s refresh) and settled
     * deposits (8s refresh), masked server-side. Never fabricated data.
     */
    suspend fun liveFeed(kind: String, token: String): JSONObject =
        get("/api/home/live-feed?kind=" + java.net.URLEncoder.encode(kind, "UTF-8"), token)

    /** POST /api/callable/:name — settleSuccessfulPayment / requestWithdrawal / getTeamStats. */
    suspend fun callable(name: String, data: JSONObject, token: String): JSONObject =
        post("/api/callable/$name", JSONObject().put("data", data), token)

    suspend fun agentApply(payload: JSONObject, token: String): JSONObject =
        post("/api/agent/apply", payload, token)

    /**
     * GET /api/packages — the ADMIN-MANAGED package catalog. The website's
     * Product page reads the same endpoint, so both frontends always show the
     * same rows; the app falls back to its built-in list when unreachable.
     */
    suspend fun packages(): JSONObject = get("/api/packages")

    /**
     * GET /api/support-settings — authoritative support/contact links (public,
     * read-only). The Admin Panel edits the same row, so a support change made
     * there reaches every screen without an app update.
     */
    suspend fun supportSettings(): JSONObject = get("/api/support-settings")

    /** POST /api/agent/status — approved capacity, today's target/achievement,
     *  salary eligibility and salary history from the EXISTING salary rules. */
    suspend fun agentStatus(token: String): JSONObject =
        post("/api/agent/status", JSONObject(), token)

    /** PUT /api/local/node?path=users/<uid> — own profile only (server enforces ownership). */
    suspend fun writeOwnUser(uid: String, value: JSONObject, token: String): JSONObject =
        request2("PUT", "/api/local/node?path=" + java.net.URLEncoder.encode("users/$uid", "UTF-8"), value, token)

    // ---------------- real-time updates (existing backend SSE stream) ----------------

    @Volatile
    private var realtimeConn: HttpURLConnection? = null

    /**
     * Closes the active SSE connection (logout / ViewModel clear) so the
     * blocking read exits immediately instead of waiting for its timeout.
     */
    fun closeRealtime() {
        realtimeConn?.let { c -> try { c.disconnect() } catch (e: Exception) { } }
        realtimeConn = null
    }

    /**
     * GET /api/realtime/stream — the EXISTING backend Server-Sent Events
     * stream the admin panel already uses. Reads events until the connection
     * drops or [isActive] returns false, calling [onEvent] with each event's
     * JSON payload (including the server's own 'connected' and heartbeat
     * framing, which callers may ignore). Returns normally when the stream
     * ends so the caller can reconnect with its own backoff. The stream is a
     * notification only — every consumer re-fetches authoritative data from
     * the normal API; no financial value is ever taken from an event.
     */
    suspend fun realtimeEvents(
        token: String,
        isActive: () -> Boolean,
        onEvent: (JSONObject) -> Unit
    ) = withContext(Dispatchers.IO) {
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(
                baseUrl + "/api/realtime/stream?token=" +
                    java.net.URLEncoder.encode(token, "UTF-8")
            ).openConnection() as HttpURLConnection)
            realtimeConn = conn
            conn.connectTimeout = 10_000
            // The server heartbeats every 20s, so a live stream never hits
            // this; it only bounds how long a cancelled job can stay blocked.
            conn.readTimeout = 90_000
            conn.setRequestProperty("Accept", "text/event-stream")
            conn.inputStream.bufferedReader().use { reader ->
                var line: String? = null
                while (isActive() && reader.readLine().also { line = it } != null) {
                    val l = line ?: continue
                    if (!l.startsWith("data:")) continue
                    try { onEvent(JSONObject(l.removePrefix("data:").trim())) }
                    catch (e: Exception) { /* malformed event ignored */ }
                }
            }
        } finally {
            try { conn?.disconnect() } catch (e: Exception) { }
            if (realtimeConn === conn) realtimeConn = null
        }
    }

    private suspend fun request2(method: String, path: String, value: JSONObject, token: String?): JSONObject =
        withContext(Dispatchers.IO) {
            try {
                val conn = (URL(baseUrl + path).openConnection() as HttpURLConnection)
                conn.requestMethod = method
                conn.connectTimeout = 15_000
                conn.readTimeout = 25_000
                conn.setRequestProperty("Accept", "application/json")
                conn.setRequestProperty("Content-Type", "application/json")
                if (!token.isNullOrBlank()) conn.setRequestProperty("Authorization", "Bearer $token")
                val payload = JSONObject().put("value", value)
                conn.doOutput = true
                conn.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
                val code = conn.responseCode
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val text = try { stream?.bufferedReader()?.use { r -> r.readText() } ?: "" } catch (e: Exception) { "" }
                val json = try { if (text.isBlank()) JSONObject() else JSONObject(text) } catch (e: Exception) { JSONObject() }
                if (code in 200..299) json
                else {
                    val raw = json.optString("error").ifBlank { json.optString("message") }
                    throw ApiException(
                        (if (raw.isBlank()) "Request failed. Please try again." else raw).lineSequence().first().take(240),
                        status = code
                    )
                }
            } catch (e: ApiException) {
                throw e
            } catch (e: UnknownHostException) {
                throw ApiException("You appear to be offline. Check your connection and retry.", offline = true)
            } catch (e: ConnectException) {
                throw ApiException("Cannot reach EarningPay servers. Check your connection and retry.", offline = true)
            } catch (e: SocketTimeoutException) {
                throw ApiException("Connection timed out. Please retry.")
            } catch (e: IOException) {
                throw ApiException("Network error. Please check your connection and retry.", offline = true)
            }
        }
}
