package com.earningpay.app.data

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * One genuine live-feed row exactly as the backend returns it — masked
 * phone (country code + first two digits + last four), amount, the row's
 * OWN currency (INR or USDT, never converted) and the DB timestamp.
 */
data class LiveFeedRow(
    val code: String,
    val num: String,
    val amount: Double,
    val currency: String,
    val ts: Long
)

/**
 * Single shared app state: session, authoritative backend data, and the
 * actions the UI can perform. All numbers shown by the app come from the
 * existing backend — no client-side financial calculations beyond display
 * conversion (INR <-> USDT at the platform rate of 100, same as the site).
 */
class AppState(app: Application) : AndroidViewModel(app) {

    val session = Session(app)

    private val connectivityManager =
        app.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var realtimeJob: kotlinx.coroutines.Job? = null
    @Volatile private var lastRealtimeRefreshAt = 0L

    var booted by mutableStateOf(false)
    var authorized by mutableStateOf(false)
    var refreshing by mutableStateOf(false)
    var offline by mutableStateOf(false)
    var errorMessage by mutableStateOf<String?>(null)

    var user by mutableStateOf<JSONObject?>(null)
    var platform by mutableStateOf<JSONObject?>(null)
    var teamStats by mutableStateOf<JSONObject?>(null)
    /**
     * Admin-managed catalog from /api/packages (name, amount, currency) — the
     * SAME rows the website Product page shows. Empty until loaded; screens
     * fall back to the built-in list so an unreachable server never blanks
     * the Products page.
     */
    var catalog by mutableStateOf<List<Triple<String, Double, String>>>(emptyList())
    /** Authoritative support/contact links from /api/support-settings. */
    var support by mutableStateOf<Map<String, String>>(emptyMap())
    var notifications by mutableStateOf<List<JSONObject>>(emptyList())
    var withdrawals by mutableStateOf<List<JSONObject>>(emptyList())
    var payments by mutableStateOf<List<JSONObject>>(emptyList())

    // Genuine homepage live feeds — /api/home/live-feed, the exact same
    // backend endpoint the website uses (completed withdrawals / settled
    // deposits only, server-masked phones). Refreshed every 5s / 8s while
    // the app is in the foreground; never fabricated locally.
    var liveWithdrawals by mutableStateOf<List<LiveFeedRow>>(emptyList())
    var liveDeposits by mutableStateOf<List<LiveFeedRow>>(emptyList())
    var feedLoading by mutableStateOf(true)
    var feedError by mutableStateOf<String?>(null)
    private var feedsStarted = false

    var currency by mutableStateOf(session.currency)
        private set

    // OTP login (TEST mode — no SMS; mirrors the website's existing test-mode OTP)
    var pendingOtpPhone by mutableStateOf("")
    var pendingOtpDial by mutableStateOf("+91")
    var lastOtp by mutableStateOf("")

    init {
        Api.baseUrl = session.baseUrl
        observeConnectivity()
    }

    /**
     * Live connectivity watch: flips the offline state the moment the
     * internet drops or returns (instead of only after a failed call), so
     * the custom offline states/alerts appear immediately. Coming back
     * online automatically refreshes the stored session's data.
     */
    private fun observeConnectivity() {
        offline = !isCurrentlyOnline()
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val wasOffline = offline
                offline = false
                if (wasOffline && session.hasSession()) {
                    refreshAll()
                    startRealtime()
                }
            }

            override fun onLost(network: Network) {
                offline = true
            }
        }
        try {
            connectivityManager.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        } catch (e: Exception) {
            // Callback registration is best-effort; call-level offline
            // detection in Api still covers every request.
        }
    }

    private fun isCurrentlyOnline(): Boolean = try {
        connectivityManager.getNetworkCapabilities(connectivityManager.activeNetwork)
            ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
    } catch (e: Exception) {
        true
    }

    override fun onCleared() {
        networkCallback?.let {
            try { connectivityManager.unregisterNetworkCallback(it) } catch (e: Exception) { }
        }
        realtimeJob?.cancel()
        realtimeJob = null
        Api.closeRealtime()
        super.onCleared()
    }

    // ---------------------------------------------------------------- real-time (SSE)

    /**
     * Subscribes to the EXISTING backend SSE stream (/api/realtime/stream,
     * the same one the Admin Panel uses). The stream is only a NUDGE: every
     * relevant event triggers a debounced re-fetch of authoritative data via
     * refreshAll(), so no financial value is ever read from an event itself
     * and duplicate events collapse into a single refresh. If the stream
     * drops it reconnects with capped backoff, and the existing fallbacks
     * (per-action refreshAll + connectivity-callback refresh) keep working
     * while it is down.
     */
    private fun startRealtime() {
        if (!session.hasSession()) return
        realtimeJob?.cancel()
        realtimeJob = viewModelScope.launch {
            var backoffMs = 1_000L
            while (true) {
                if (!session.hasSession()) break
                try {
                    Api.realtimeEvents(
                        token = session.token,
                        isActive = { session.hasSession() }
                    ) { event ->
                        val type = event.optString("type")
                        if (type.isBlank() || type == "connected") return@realtimeEvents
                        // Debounce: bursts of events (e.g. several writes in
                        // one settlement) cause ONE authoritative refresh.
                        val now = System.currentTimeMillis()
                        if (now - lastRealtimeRefreshAt < 1_500L) return@realtimeEvents
                        lastRealtimeRefreshAt = now
                        refreshAll()
                    }
                    // Stream ended cleanly (server closed / timeout): reconnect
                    // quickly but not instantly.
                    backoffMs = 1_000L
                } catch (e: Exception) {
                    // Offline or server unreachable: keep last genuine data,
                    // retry with capped exponential backoff.
                }
                if (offline) {
                    // While offline there is nothing to stream; the
                    // connectivity callback restarts us on reconnect.
                    break
                }
                delay(backoffMs)
                backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
            }
        }
    }

    /** Stops the SSE subscription (logout / session end). */
    private fun stopRealtime() {
        realtimeJob?.cancel()
        realtimeJob = null
        Api.closeRealtime()
    }

    // ---------------------------------------------------------------- boot / session

    fun boot() {
        if (booted) return
        viewModelScope.launch {
            if (!session.hasSession()) {
                booted = true
                authorized = false
                return@launch
            }
            try {
                Api.me(session.token)
                authorized = true
                refreshAll()
                startRealtime()
            } catch (e: ApiException) {
                if (e.status == 401 || e.status == 403) {
                    // Backend session invalid/expired — clear and require login.
                    session.clear()
                    authorized = false
                } else {
                    // Offline or server hiccup: keep the stored session so the user
                    // is not forced to log in again; surface the offline state.
                    authorized = true
                    offline = e.offline
                    errorMessage = e.userMessage
                }
            } finally {
                booted = true
            }
        }
    }

    /**
     * Public, unauthenticated config: the package catalog and support links.
     * Called from refreshAll (which the realtime stream also triggers), so an
     * admin change reaches open apps without a restart. Failures keep the
     * built-in fallbacks — never an error state for the user.
     */
    @Volatile private var loadingPublicConfig = false
    fun loadPublicConfig() {
        if (loadingPublicConfig) return
        loadingPublicConfig = true
        viewModelScope.launch {
            try {
                val rows = Api.packages().optJSONArray("data")
                val out = ArrayList<Triple<String, Double, String>>()
                if (rows != null) for (i in 0 until rows.length()) {
                    val p = rows.optJSONObject(i) ?: continue
                    if (jnum(p, "active", "enabled") != 1.0) continue
                    val name = jstr(p, "name")
                    val amount = jnum(p, "amount", "price", "packageAmount")
                    val currency = jstr(p, "currency").ifBlank { "INR" }.uppercase()
                    if (name.isNotBlank() && amount > 0) out.add(Triple(name, amount, currency))
                }
                if (out.isNotEmpty()) catalog = out
            } catch (e: Exception) { /* keep built-in catalog */ }
            try {
                val d = Api.supportSettings().optJSONObject("data")
                if (d != null) {
                    val m = HashMap<String, String>()
                    listOf("whatsappSupport", "whatsappChannel", "telegramSupport", "telegramChannel").forEach { k ->
                        val v = d.optString(k).trim()
                        if (v.isNotBlank()) m[k] = v
                    }
                    if (m.isNotEmpty()) support = m
                }
            } catch (e: Exception) { /* keep defaults */ }
            loadingPublicConfig = false
        }
    }

    fun refreshAll() {
        if (!session.hasSession()) return
        viewModelScope.launch {
            refreshing = true
            try {
                val me = Api.me(session.token)
                val meUser = me.optJSONObject("user")
                if (meUser != null) user = meUser

                val row = Api.readNode("users/${session.uid}", session.token).optJSONObject("value")
                if (row != null) user = row

                platform = Api.readNode("platformStats", session.token).optJSONObject("value")

                notifications = ownList(Api.readNode("notifications", session.token).optJSONObject("value"))
                    .sortedByDescending { jnum(it, "timestamp", "createdAt", "id").toLong() }
                withdrawals = ownList(Api.readNode("withdrawals", session.token).optJSONObject("value"))
                    .sortedByDescending { jnum(it, "created_at", "createdAt", "timestamp").toLong() }
                payments = ownList(Api.readNode("payments", session.token).optJSONObject("value"))
                    .sortedByDescending { jnum(it, "created_at", "createdAt", "settled_at").toLong() }

                try {
                    val t = Api.team(session.uid, session.token)
                    if (t.optBoolean("success", true)) teamStats = t
                } catch (e: ApiException) {
                    if (!e.offline) throw e
                }

                // Public catalog + support links ride along with every refresh
                // (realtime events included) so admin changes propagate live.
                loadPublicConfig()

                offline = false
                errorMessage = null
            } catch (e: ApiException) {
                offline = e.offline
                errorMessage = e.userMessage
                if (e.status == 401 || e.status == 403) logout()
            } finally {
                refreshing = false
            }
        }
    }

    /** Keeps only this user's notifications (website applies the same filter). */
    private fun ownList(map: JSONObject?): List<JSONObject> {
        if (map == null) return emptyList()
        val out = ArrayList<JSONObject>(map.length())
        for (key in map.keys()) {
            val obj = map.optJSONObject(key) ?: continue
            out.add(obj)
        }
        if (out.isEmpty()) return out
        // notifications are not owner-scoped server-side; filter like the website does
        return out.filter { n ->
            val target = jstr(n, "user_id", "userId", "uid", "auth_id", "authUid")
            // Channel rule: website-only admin announcements never render in
            // the app (shared/legacy/system rows do — same as the website).
            val channel = jstr(n, "type", "channel")
            if (channel.equals("website", ignoreCase = true)) return@filter false
            if (out === notifications) true
            else target.isBlank() || target == session.uid || target == session.authUid ||
                // other collections are already owner-scoped server-side; keep all their rows
                n.opt("user_id") == null && n.opt("title") == null
        }
    }

    // ---------------------------------------------------------------- live feeds

    /**
     * Starts the two genuine homepage feed loops (exact website timings):
     * Live Withdrawals every 5 seconds, Live Deposits every 8 seconds.
     * The loops live for the ViewModel's lifetime and are no-ops while
     * logged out; a failed tick keeps the last genuine rows and surfaces
     * the error state instead of inventing data.
     */
    fun startLiveFeeds() {
        if (feedsStarted) return
        feedsStarted = true
        viewModelScope.launch {
            while (true) {
                fetchLiveFeed("withdrawals")
                delay(5_000L)
            }
        }
        viewModelScope.launch {
            while (true) {
                fetchLiveFeed("deposits")
                delay(8_000L)
            }
        }
    }

    private suspend fun fetchLiveFeed(kind: String) {
        if (!session.hasSession()) {
            liveWithdrawals = emptyList()
            liveDeposits = emptyList()
            return
        }
        try {
            val resp = Api.liveFeed(kind, session.token)
            val rows = resp.optJSONArray("rows")
            val out = ArrayList<LiveFeedRow>(rows?.length() ?: 0)
            if (rows != null) {
                for (i in 0 until rows.length()) {
                    val r = rows.optJSONObject(i) ?: continue
                    out.add(
                        LiveFeedRow(
                            code = jstr(r, "code"),
                            num = jstr(r, "num"),
                            amount = jnum(r, "amount"),
                            currency = jstr(r, "currency").ifBlank { "INR" }
                                .uppercase(java.util.Locale.US),
                            ts = jnum(r, "ts").toLong()
                        )
                    )
                }
            }
            // Display cap: exactly 5 rows per section, matching the
            // website's own slice(0, 5). Rows stay genuine — fewer than 5
            // is shown as-is (the API never fabricates entries).
            val capped = if (out.size > 5) out.take(5) else out
            if (kind == "deposits") liveDeposits = capped else liveWithdrawals = capped
            feedLoading = false
            feedError = null
            offline = false
        } catch (e: ApiException) {
            // Keep the last genuine rows; just surface the error state.
            feedLoading = false
            feedError = e.userMessage
            if (e.offline) offline = true
        }
    }

    /** Immediate retry after a feed error (the 5s/8s loops keep running). */
    fun retryLiveFeeds() {
        feedError = null
        viewModelScope.launch {
            fetchLiveFeed("withdrawals")
            fetchLiveFeed("deposits")
        }
    }

    // ---------------------------------------------------------------- auth actions

    suspend fun loginEmail(identifier: String, password: String) {
        afterAuth(Api.login(identifier, password))
    }

    suspend fun requestOtp(phone: String, dial: String): JSONObject {
        val resp = Api.otpRequest(phone, dial)
        pendingOtpPhone = phone
        pendingOtpDial = dial
        // TEST mode: backend returns the generated code so it can be displayed
        // on screen (no SMS is sent) — same pattern as the website's test OTP.
        lastOtp = resp.optString("otp")
        return resp
    }

    suspend fun verifyOtp(phone: String, dial: String, otp: String) {
        val resp = Api.otpVerify(phone, dial, otp)
        lastOtp = ""
        afterAuth(resp)
    }

    suspend fun register(email: String, password: String, name: String, phone: String, referral: String) {
        afterAuth(Api.register(email, password, name, phone, referral))
    }

    private suspend fun afterAuth(resp: JSONObject) {
        session.save(resp)
        currency = session.currency
        user = null
        teamStats = null
        notifications = emptyList()
        withdrawals = emptyList()
        payments = emptyList()
        authorized = true
        offline = false
        errorMessage = null
        feedLoading = true
        feedError = null
        refreshAll()
        startRealtime()
    }

    fun logout() {
        val token = session.token
        stopRealtime()
        viewModelScope.launch {
            try { if (token.isNotBlank()) Api.logout(token) } catch (e: Exception) { /* best effort */ }
        }
        session.clear()
        authorized = false
        user = null
        platform = null
        teamStats = null
        notifications = emptyList()
        withdrawals = emptyList()
        payments = emptyList()
        lastOtp = ""
        offline = false
        errorMessage = null
        liveWithdrawals = emptyList()
        liveDeposits = emptyList()
        feedLoading = true
        feedError = null
        currency = "INR"
        booted = true
    }

    fun setCurrencyMode(value: String) {
        currency = value
        session.currency = value
    }

    fun setBaseUrl(value: String) {
        session.baseUrl = value
        Api.baseUrl = session.baseUrl
    }

    // ---------------------------------------------------------------- display helpers

    fun jnum(o: JSONObject?, vararg keys: String): Double {
        if (o == null) return 0.0
        for (k in keys) {
            if (!o.has(k) || o.isNull(k)) continue
            when (val v = o.opt(k)) {
                is Number -> return v.toDouble()
                is String -> {
                    val d = v.toDoubleOrNull()
                    if (d != null) return d
                }
                is Boolean -> return if (v) 1.0 else 0.0
            }
        }
        return 0.0
    }

    fun jstr(o: JSONObject?, vararg keys: String): String {
        if (o == null) return ""
        for (k in keys) {
            if (!o.has(k) || o.isNull(k)) continue
            val v = o.opt(k)?.toString() ?: continue
            if (v.isNotBlank() && v != "null") return v
        }
        return ""
    }

    /**
     * Same rule as the backend's effectiveBalanceInr(): the larger of
     * `balance` and the USDT columns (rate 100) — so a real USDT balance is
     * never displayed as 0 when `balance` is empty, and money is never
     * double counted.
     */
    val effectiveBalanceInr: Double
        get() {
            val u = user ?: return 0.0
            val base = jnum(u, "balance")
            val usdt = (jnum(u, "balance_usdt", "balanceUsdt") + jnum(u, "usdt_balance", "usdtBalance")) * 100.0
            return if (usdt > base) usdt else base
        }

    /** INR->USDT display conversion at the platform rate (site uses USDT_RATE=100). */
    fun displayAmount(inrValue: Double): String = when (currency) {
        "USDT" -> String.format(java.util.Locale.US, "$%.2f", inrValue / 100.0)
        else -> String.format(java.util.Locale.US, "₹%,.2f", inrValue)
    }

    fun displayPlain(inrValue: Double): String = when (currency) {
        "USDT" -> String.format(java.util.Locale.US, "%.2f", inrValue / 100.0)
        else -> String.format(java.util.Locale.US, "%.2f", inrValue)
    }

    val currencySymbol: String get() = if (currency == "USDT") "$" else "₹"

    val activeUsers: Long get() = jnum(platform, "activeUsers", "active_users").toLong()

    /** Authoritative platform total — the backend counts ONLY completed
     *  withdrawals (pending/rejected/failed are never included). */
    val platformTotalWithdrawals: Double
        get() = jnum(platform, "total_withdrawals", "totalWithdrawals")

    val referralLink: String
        get() {
            val code = jstr(user, "referral_code", "referralCode").ifBlank { session.referralCode }
            return if (code.isBlank()) "" else Api.baseUrl + "/?ref=" + code
        }

    val referralCodeDisplay: String
        get() = jstr(user, "referral_code", "referralCode").ifBlank { session.referralCode }

    // ---------------------------------------------------------------- actions

    /** Real purchase through the existing settlement callable. */
    suspend fun purchase(packageName: String, amount: Double, type: String): Boolean {
        val id = "APK" + System.currentTimeMillis() + (1000..9999).random()
        val data = JSONObject()
            .put("paymentId", id)
            .put("transactionId", id)
            .put("paymentStatus", "successful")
            .put("currency", type)
            .put("packageAmount", amount)
            .put("packageName", packageName)
        val resp = Api.callable("settleSuccessfulPayment", data, session.token)
        val d = resp.optJSONObject("data")
        refreshAll()
        return d != null && (d.optBoolean("settled") || d.optBoolean("duplicate"))
    }

    /** Real withdrawal through the existing callable. All methods always available. */
    suspend fun withdraw(
        method: String,
        inrCurrency: Boolean,
        amount: Double,
        upiId: String,
        bankName: String,
        bankAccount: String,
        bankIfsc: String,
        usdtAddress: String
    ) {
        val data = JSONObject()
            .put("currency", if (inrCurrency) "INR" else "USDT")
            .put("method", method)
            .put("amount", amount)
        if (method == "UPI") data.put("upiId", upiId)
        if (method == "BANK") {
            data.put("bankName", bankName)
            data.put("bankAccount", bankAccount)
            data.put("bankIfsc", bankIfsc)
        }
        if (method == "USDT_TRC20") data.put("usdtWallet", usdtAddress)
        Api.callable("requestWithdrawal", data, session.token)
        refreshAll()
    }

    /** Saves this user's own UPI details (id + QR image as data URL). */
    suspend fun saveUpi(upiId: String, qrDataUrl: String) {
        val value = JSONObject()
        if (upiId.isNotBlank()) value.put("upi_id", upiId)
        if (qrDataUrl.isNotBlank()) value.put("upi_qr", qrDataUrl)
        if (value.length() > 0) {
            Api.writeOwnUser(session.uid, value, session.token)
            refreshAll()
        }
    }

    /** Agent application through the existing endpoint. */
    suspend fun applyAgent(phone: String, note: String) {
        val payload = JSONObject().put("name", session.name).put("phone", phone)
        if (note.isNotBlank()) payload.put("note", note)
        Api.agentApply(payload, session.token)
        refreshAll()
    }

    fun clearError() { errorMessage = null }
}
