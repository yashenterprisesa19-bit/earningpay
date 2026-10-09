package com.earningpay.app.screens

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Mail
import androidx.compose.material.icons.filled.Phone
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.earningpay.app.data.ApiException
import com.earningpay.app.data.AppState
import com.earningpay.app.data.Countries
import com.earningpay.app.data.PhoneRules
import com.earningpay.app.ui.CountryPicker
import com.earningpay.app.ui.EpCard
import com.earningpay.app.ui.EpColors
import com.earningpay.app.ui.EpField
import com.earningpay.app.ui.EpLogo
import com.earningpay.app.ui.ErrorBanner
import com.earningpay.app.ui.GradientButton
import kotlinx.coroutines.launch
import kotlin.random.Random

// ---------------------------------------------------------------- Splash

@Composable
fun SplashScreen() {
    Column(
        modifier = Modifier.fillMaxSize(),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center
    ) {
        // Official EarningPay logo (supplied artwork, reproduced exactly).
        EpLogo(size = 128.dp)
        Spacer(Modifier.height(20.dp))
        Text(
            "Earn  •  Grow  •  Together",
            color = EpColors.Sky,
            fontSize = 13.sp,
            fontWeight = FontWeight.SemiBold,
            letterSpacing = 2.sp
        )
        Spacer(Modifier.height(40.dp))
        CircularProgressIndicator(color = EpColors.PurpleLight, strokeWidth = 3.dp)
        Spacer(Modifier.height(10.dp))
        Text("Starting securely…", color = EpColors.TextMuted, fontSize = 12.sp)
    }
}

// ---------------------------------------------------------------- Login

@Composable
fun LoginScreen(app: AppState, onNavigate: (String) -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var tab by remember { mutableIntStateOf(0) } // 0 = Mobile OTP, 1 = Email

    var countryIndex by remember { mutableIntStateOf(Countries.defaultIndex) }
    var phone by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val country = Countries.all.getOrNull(countryIndex)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Spacer(Modifier.height(32.dp))
        EpLogo(size = 84.dp)
        Spacer(Modifier.height(18.dp))
        Text("Welcome Back", color = EpColors.TextPrimary, fontSize = 30.sp, fontWeight = FontWeight.Black)
        Text("Login to your EarningPay account", color = EpColors.TextMuted, fontSize = 14.sp)
        Spacer(Modifier.height(24.dp))

        // Method tabs
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(Color(0x14FFFFFF), RoundedCornerShape(16.dp))
                .border(1.dp, EpColors.Stroke, RoundedCornerShape(16.dp))
                .padding(4.dp)
        ) {
            AuthTab("Mobile (OTP)", tab == 0, Modifier.weight(1f)) { tab = 0; error = null }
            AuthTab("Email (Password)", tab == 1, Modifier.weight(1f)) { tab = 1; error = null }
        }
        Spacer(Modifier.height(20.dp))

        if (tab == 0) {
            CountryPicker(
                selectedIndex = countryIndex,
                onSelect = { countryIndex = it; error = null },
                entries = Countries.all.map { it.label }
            )
            Spacer(Modifier.height(12.dp))
            EpField(
                value = phone,
                onChange = { phone = it.filter { c -> c.isDigit() }; error = null },
                label = "Mobile Number",
                placeholder = PhoneRules.placeholder(country),
                keyboardType = KeyboardType.Phone
            )
            Spacer(Modifier.height(18.dp))
            GradientButton(
                text = "Get OTP",
                loading = busy,
                onClick = {
                    val localError = PhoneRules.errorFor(country, phone)
                    if (localError != null) { error = localError; return@GradientButton }
                    error = null
                    busy = true
                    scope.launch {
                        try {
                            app.requestOtp(phone, country?.dial ?: "+91")
                            busy = false
                            onNavigate("otpVerify")
                        } catch (e: ApiException) {
                            busy = false
                            error = e.userMessage
                        } catch (e: Exception) {
                            busy = false
                            error = "Could not request OTP. Please retry."
                        }
                    }
                }
            )
        } else {
            EpField(
                value = email,
                onChange = { email = it.trim(); error = null },
                label = "Email Address",
                placeholder = "Enter your email address",
                keyboardType = KeyboardType.Email
            )
            Spacer(Modifier.height(12.dp))
            EpField(
                value = password,
                onChange = { password = it; error = null },
                label = "Password",
                placeholder = "Enter your password",
                password = true,
                keyboardType = KeyboardType.Password
            )
            Spacer(Modifier.height(18.dp))
            GradientButton(
                text = "Continue with Email",
                loading = busy,
                onClick = {
                    if (email.isBlank() || !email.contains("@")) { error = "Please enter a valid email address."; return@GradientButton }
                    if (password.length < 6) { error = "Password must be at least 6 characters long."; return@GradientButton }
                    error = null
                    busy = true
                    scope.launch {
                        try {
                            app.loginEmail(email, password)
                            busy = false
                        } catch (e: ApiException) {
                            busy = false
                            error = e.userMessage
                        } catch (e: Exception) {
                            busy = false
                            error = "Login failed. Please retry."
                        }
                    }
                }
            )
        }

        error?.let {
            Spacer(Modifier.height(14.dp))
            ErrorBanner(it)
        }

        Spacer(Modifier.height(22.dp))
        Text("OR", color = EpColors.TextMuted, fontSize = 12.sp, fontWeight = FontWeight.Bold)
        Spacer(Modifier.height(14.dp))
        Text("New here?", color = EpColors.TextMuted, fontSize = 14.sp)
        TextButton(onClick = { onNavigate("register") }) {
            Text("Create Account", color = EpColors.Sky, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(32.dp))
    }
}

@Composable
private fun AuthTab(text: String, selected: Boolean, modifier: Modifier = Modifier, onClick: () -> Unit) {
    Box(
        modifier = modifier
            .background(
                if (selected) EpColors.PrimaryGradient else androidx.compose.ui.graphics.Brush.horizontalGradient(
                    listOf(Color.Transparent, Color.Transparent)
                ),
                RoundedCornerShape(12.dp)
            )
            .clickable { onClick() }
            .padding(vertical = 12.dp),
        contentAlignment = Alignment.Center
    ) {
        Text(
            text,
            color = if (selected) Color.White else EpColors.TextMuted,
            fontSize = 13.sp,
            fontWeight = FontWeight.Bold
        )
    }
}

// ---------------------------------------------------------------- OTP verify

@Composable
fun OtpVerifyScreen(app: AppState, onNavigate: (String) -> Unit) {
    val scope = rememberCoroutineScope()
    var otp by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val dial = app.pendingOtpDial
    val phone = app.pendingOtpPhone

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Spacer(Modifier.height(48.dp))
        Text("Verify OTP", color = EpColors.TextPrimary, fontSize = 30.sp, fontWeight = FontWeight.Black)
        Spacer(Modifier.height(6.dp))
        Text(
            "We've sent a 6 digit code to\n$dial $phone",
            color = EpColors.TextMuted,
            fontSize = 14.sp,
            textAlign = TextAlign.Center
        )
        Spacer(Modifier.height(20.dp))

        if (app.lastOtp.isNotBlank()) {
            EpCard(contentPadding = 14) {
                Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
                    Text("TEST MODE", color = EpColors.Warning, fontSize = 11.sp, fontWeight = FontWeight.Black, letterSpacing = 2.sp)
                    Spacer(Modifier.height(4.dp))
                    Text("Your OTP: ${app.lastOtp}", color = EpColors.TextPrimary, fontSize = 24.sp, fontWeight = FontWeight.Black, letterSpacing = 6.sp)
                    Text(
                        "No SMS is sent in this TEST build — the code is shown here, like the website's test OTP.",
                        color = EpColors.TextMuted,
                        fontSize = 11.sp,
                        textAlign = TextAlign.Center
                    )
                }
            }
            Spacer(Modifier.height(16.dp))
        }

        EpField(
            value = otp,
            onChange = { otp = it.filter { c -> c.isDigit() }.take(6); error = null },
            label = "Enter 6-digit OTP",
            placeholder = "------",
            keyboardType = KeyboardType.NumberPassword
        )
        Spacer(Modifier.height(18.dp))
        GradientButton(
            text = "Verify",
            loading = busy,
            onClick = {
                if (otp.length != 6) { error = "Please enter the 6-digit OTP."; return@GradientButton }
                error = null
                busy = true
                scope.launch {
                    try {
                        app.verifyOtp(otp = otp, phone = phone, dial = dial)
                        busy = false
                    } catch (e: ApiException) {
                        busy = false
                        error = e.userMessage
                    } catch (e: Exception) {
                        busy = false
                        error = "OTP verification failed. Please retry."
                    }
                }
            }
        )
        error?.let { Spacer(Modifier.height(14.dp)); ErrorBanner(it) }
        Spacer(Modifier.height(14.dp))
        TextButton(onClick = {
            scope.launch {
                try {
                    app.requestOtp(phone, dial)
                    otp = ""
                    error = null
                } catch (e: Exception) {
                    error = (e as? ApiException)?.userMessage ?: "Could not resend OTP."
                }
            }
        }) { Text("Resend OTP", color = EpColors.Sky, fontWeight = FontWeight.Bold) }

        TextButton(onClick = { onNavigate("login") }) {
            Text("Back to Login", color = EpColors.TextMuted)
        }
    }
}

// ---------------------------------------------------------------- Register

@Composable
fun RegisterScreen(app: AppState, onNavigate: (String) -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current

    var countryIndex by remember { mutableIntStateOf(Countries.defaultIndex) }
    var firstName by remember { mutableStateOf("") }
    var lastName by remember { mutableStateOf("") }
    var phone by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf("") }
    var joinCode by remember { mutableStateOf("") }
    var generatedOtp by remember { mutableStateOf<String?>(null) }
    var otpInput by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val country = Countries.all.getOrNull(countryIndex)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Spacer(Modifier.height(36.dp))
        Text("Create Account", color = EpColors.TextPrimary, fontSize = 28.sp, fontWeight = FontWeight.Black)
        Text("Join EarningPay in a minute", color = EpColors.TextMuted, fontSize = 13.sp)
        Spacer(Modifier.height(18.dp))

        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            EpField(value = firstName, onChange = { firstName = it }, label = "First Name", modifier = Modifier.weight(1f))
            EpField(value = lastName, onChange = { lastName = it }, label = "Last Name", modifier = Modifier.weight(1f))
        }
        Spacer(Modifier.height(10.dp))

        CountryPicker(
            selectedIndex = countryIndex,
            onSelect = { countryIndex = it; error = null },
            entries = Countries.all.map { it.label }
        )
        Spacer(Modifier.height(10.dp))
        EpField(
            value = phone,
            onChange = { phone = it.filter { c -> c.isDigit() }; error = null },
            label = "Mobile Number",
            placeholder = PhoneRules.placeholder(country),
            keyboardType = KeyboardType.Phone
        )
        Spacer(Modifier.height(10.dp))
        EpField(
            value = email,
            onChange = { email = it.trim().lowercase(); error = null },
            label = "Email Address",
            placeholder = "Enter your email address",
            keyboardType = KeyboardType.Email
        )
        Spacer(Modifier.height(10.dp))
        EpField(value = password, onChange = { password = it; error = null }, label = "Password", password = true, keyboardType = KeyboardType.Password)
        Spacer(Modifier.height(10.dp))
        EpField(value = confirm, onChange = { confirm = it; error = null }, label = "Confirm Password", password = true, keyboardType = KeyboardType.Password)
        Spacer(Modifier.height(10.dp))
        EpField(
            value = joinCode,
            onChange = { joinCode = it.trim().uppercase(); error = null },
            label = "Referral / Join Code",
            placeholder = "e.g. MU48271A",
            keyboardType = KeyboardType.Text
        )
        Spacer(Modifier.height(14.dp))

        // Email OTP — TEST mode, exactly like the website (generated on device, no email sent)
        EpCard(contentPadding = 14) {
            Column {
                Text("Email OTP Verification", color = EpColors.TextMuted, fontSize = 12.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(8.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    EpField(
                        value = otpInput,
                        onChange = { otpInput = it.filter { c -> c.isDigit() }.take(6) },
                        label = "Enter Email OTP",
                        keyboardType = KeyboardType.NumberPassword,
                        modifier = Modifier.weight(1f)
                    )
                    Spacer(Modifier.width(8.dp))
                    GradientButton(
                        text = "Send OTP",
                        onClick = {
                            if (!email.contains("@")) {
                                Toast.makeText(context, "Please enter your email address first.", Toast.LENGTH_SHORT).show()
                                return@GradientButton
                            }
                            generatedOtp = (100000..999999).random().toString()
                            Toast.makeText(
                                context,
                                "TEST MODE: OTP for $email is $generatedOtp (shown here like the website test OTP).",
                                Toast.LENGTH_LONG
                            ).show()
                        },
                        modifier = Modifier.width(140.dp)
                    )
                }
                if (generatedOtp != null) {
                    Text(
                        "TEST MODE OTP: $generatedOtp",
                        color = EpColors.Warning,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Bold
                    )
                }
            }
        }
        Spacer(Modifier.height(16.dp))

        GradientButton(
            text = "Create Account",
            loading = busy,
            onClick = {
                val name = (firstName.trim() + " " + lastName.trim()).trim()
                if (name.isEmpty()) { error = "Please enter your full name."; return@GradientButton }
                val phoneError = PhoneRules.errorFor(country, phone)
                if (phoneError != null) { error = phoneError; return@GradientButton }
                if (!Regex("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$").matches(email)) { error = "Please enter a valid email address."; return@GradientButton }
                if (password.length < 6) { error = "Password must be at least 6 characters long."; return@GradientButton }
                if (password != confirm) { error = "Passwords do not match."; return@GradientButton }
                if (generatedOtp == null || otpInput != generatedOtp) {
                    error = "Invalid or missing OTP. Click Send OTP and enter the generated testing OTP."
                    return@GradientButton
                }
                error = null
                busy = true
                scope.launch {
                    try {
                        app.register(email, password, name, phone, joinCode)
                        Toast.makeText(
                            context,
                            "REGISTRATION SUCCESSFUL\nYour account has been created successfully.",
                            Toast.LENGTH_LONG
                        ).show()
                        busy = false
                    } catch (e: ApiException) {
                        busy = false
                        error = e.userMessage
                    } catch (e: Exception) {
                        busy = false
                        error = "Registration failed. Please retry."
                    }
                }
            }
        )
        error?.let { Spacer(Modifier.height(14.dp)); ErrorBanner(it) }
        Spacer(Modifier.height(12.dp))
        TextButton(onClick = { onNavigate("login") }) {
            Text("Already have an account? Login", color = EpColors.Sky, fontWeight = FontWeight.Bold)
        }
        Spacer(Modifier.height(30.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Filled.Phone, contentDescription = null, tint = EpColors.TextMuted, modifier = Modifier.size(14.dp))
            Spacer(Modifier.width(6.dp))
            Text("Country-specific phone validation is active", color = EpColors.TextMuted, fontSize = 11.sp)
        }
        Spacer(Modifier.height(4.dp))
        Row(verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Filled.Mail, contentDescription = null, tint = EpColors.TextMuted, modifier = Modifier.size(14.dp))
            Spacer(Modifier.width(6.dp))
            Text("TEST build: OTP is shown on-screen, no email/SMS is sent", color = EpColors.TextMuted, fontSize = 11.sp)
        }
        Spacer(Modifier.height(30.dp))
    }
}
