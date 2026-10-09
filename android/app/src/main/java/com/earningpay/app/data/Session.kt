package com.earningpay.app.data

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.json.JSONObject

/**
 * Secure, persistent session storage. Tokens live in EncryptedSharedPreferences
 * (Android Keystore, AES-256). Passwords are NEVER stored.
 */
class Session(context: Context) {

    private val prefs: SharedPreferences = try {
        val masterKey = MasterKey.Builder(context)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        EncryptedSharedPreferences.create(
            context,
            "earningpay_secure_session",
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    } catch (e: Exception) {
        // Keystore unavailable (rare): fall back to private prefs — token only, still no passwords.
        context.getSharedPreferences("earningpay_session_fallback", Context.MODE_PRIVATE)
    }

    val token: String get() = prefs.getString(KEY_TOKEN, "") ?: ""
    val uid: String get() = prefs.getString(KEY_UID, "") ?: ""
    val authUid: String get() = prefs.getString(KEY_AUTH_UID, "") ?: ""
    val email: String get() = prefs.getString(KEY_EMAIL, "") ?: ""
    val name: String get() = prefs.getString(KEY_NAME, "") ?: ""
    val phone: String get() = prefs.getString(KEY_PHONE, "") ?: ""
    val referralCode: String get() = prefs.getString(KEY_REF, "") ?: ""

    var currency: String
        get() = prefs.getString(KEY_CURRENCY, "INR") ?: "INR"
        set(value) { prefs.edit().putString(KEY_CURRENCY, value).apply() }

    var baseUrl: String
        get() = prefs.getString(KEY_BASE, Api.DEFAULT_BASE_URL) ?: Api.DEFAULT_BASE_URL
        set(value) { prefs.edit().putString(KEY_BASE, value.trim().trimEnd('/')).apply() }

    fun hasSession(): Boolean = token.isNotBlank() && uid.isNotBlank()

    /** Saves the login/register/OTP-verify response (all share the same shape). */
    fun save(auth: JSONObject) {
        prefs.edit()
            .putString(KEY_TOKEN, auth.optString("token"))
            .putString(KEY_UID, auth.optString("uid"))
            .putString(KEY_AUTH_UID, auth.optString("authUid"))
            .putString(KEY_EMAIL, auth.optString("email"))
            .putString(KEY_NAME, auth.optString("name"))
            .putString(KEY_PHONE, auth.optString("phone"))
            .putString(KEY_REF, auth.optString("referralCode"))
            .apply()
    }

    fun clear() {
        prefs.edit().clear().apply()
    }

    private companion object {
        const val KEY_TOKEN = "token"
        const val KEY_UID = "uid"
        const val KEY_AUTH_UID = "authUid"
        const val KEY_EMAIL = "email"
        const val KEY_NAME = "name"
        const val KEY_PHONE = "phone"
        const val KEY_REF = "referralCode"
        const val KEY_CURRENCY = "currency"
        const val KEY_BASE = "baseUrl"
    }
}
