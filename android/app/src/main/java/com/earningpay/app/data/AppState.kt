package com.earningpay.app.data

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.launch
import org.json.JSONObject

/**
 * Single shared app state: session, authoritative backend data, and the
 * actions the UI can perform. All numbers shown by the app come from the
 * existing backend — no client-side financial calculations beyond display
 * conversion (INR <-> USDT at the platform rate of 100, same as the site).
 */
class AppState(app: Application) : AndroidViewModel(app) {

    val session = Session(app)

    var booted by mutableStateOf(false)
    var authorized by mutableStateOf(false)
    var refreshing by mutableStateOf(false)
    var offline by mutableStateOf(false)
    var errorMessage by mutableStateOf<String?>(null)

    var user by mutableStateOf<JSONObject?>(null)
    var platform by mutableStateOf<JSONObject?>(null)
    var teamStats by mutableStateOf<JSONObject?>(null)
    var notifications by mutableStateOf<List<JSONObject>>(emptyList())
    var withdrawals by mutableStateOf<List<JSONObject>>(emptyList())
    var payments by mutableStateOf<List<JSONObject>>(emptyList())

    var currency by mutableStateOf(session.currency)
        private set

    // OTP login (TEST mode — no SMS; mirrors the website's existing test-mode OTP)
    var pendingOtpPhone by mutableStateOf("")
    var pendingOtpDial by mutableStateOf("+91")
    var lastOtp by mutableStateOf("")

    init {
        Api.baseUrl = session.baseUrl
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
            if (out === notifications) true
            else target.isBlank() || target == session.uid || target == session.authUid ||
                // other collections are already owner-scoped server-side; keep all their rows
                n.opt("user_id") == null && n.opt("title") == null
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
        refreshAll()
    }

    fun logout() {
        val token = session.token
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
