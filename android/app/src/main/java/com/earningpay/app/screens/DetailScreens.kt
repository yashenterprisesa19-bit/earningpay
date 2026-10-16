package com.earningpay.app.screens

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Image
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.earningpay.app.data.Api
import com.earningpay.app.data.ApiException
import com.earningpay.app.data.AppState
import com.earningpay.app.ui.EpCard
import com.earningpay.app.ui.EpColors
import com.earningpay.app.ui.EpField
import com.earningpay.app.ui.EpTopBar
import com.earningpay.app.ui.ErrorBanner
import com.earningpay.app.ui.GradientButton
import com.earningpay.app.ui.LoadingBox
import com.earningpay.app.ui.SectionHeader
import com.earningpay.app.ui.StatusPill
import kotlinx.coroutines.launch
import java.io.ByteArrayOutputStream
import java.util.Locale

// ---------------------------------------------------------------- Purchase

@Composable
fun PurchaseScreen(app: AppState, packageIndex: Int, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    // Resolve against the SAME catalog the Products screen displayed
    // (admin-managed when reachable, built-in fallback otherwise).
    val catalog = app.catalog.ifEmpty { PACKAGES }
    val (name, amount, type) = catalog.getOrElse(packageIndex) { catalog.firstOrNull() ?: PACKAGES[0] }
    var busy by remember { mutableStateOf(false) }
    var done by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
    ) {
        EpTopBar("Deposit / Purchase", onBack = onBack)
        if (done) {
            Spacer(Modifier.height(30.dp))
            EpCard {
                Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
                    Icon(Icons.Filled.CheckCircle, contentDescription = null, tint = EpColors.Success, modifier = Modifier.size(56.dp))
                    Spacer(Modifier.height(12.dp))
                    Text("Payment Successful", color = EpColors.TextPrimary, fontSize = 22.sp, fontWeight = FontWeight.ExtraBold)
                }
            }
            Spacer(Modifier.height(16.dp))
            GradientButton(text = "Done", onClick = onBack)
            Spacer(Modifier.height(20.dp))
            return
        }

        EpCard {
            Column {
                SectionHeader("SELECTED PACKAGE")
                Text(name, color = EpColors.TextPrimary, fontSize = 22.sp, fontWeight = FontWeight.Black)
                Spacer(Modifier.height(4.dp))
                Text(
                    if (type == "USDT") "$$amount USDT" else "₹$amount",
                    color = EpColors.Sky, fontSize = 20.sp, fontWeight = FontWeight.Bold
                )
                if (type == "USDT") {
                    Text("INR value: ₹${amount * 100}", color = EpColors.TextMuted, fontSize = 12.sp)
                }
            }
        }
        Spacer(Modifier.height(12.dp))
        EpCard {
            Column {
                Text("Test Payment", color = EpColors.Warning, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(4.dp))
                Text(
                    "This TEST build uses the backend's existing test-mode settlement. Your package activates after the backend verifies the payment.",
                    color = EpColors.TextMuted, fontSize = 13.sp
                )
            }
        }
        error?.let { Spacer(Modifier.height(12.dp)); ErrorBanner(it) }
        Spacer(Modifier.height(16.dp))
        GradientButton(
            text = "Proceed to Pay",
            loading = busy,
            onClick = {
                error = null
                busy = true
                scope.launch {
                    try {
                        val ok = app.purchase(name, amount, type)
                        busy = false
                        if (ok) done = true else error = "Payment could not be verified. Please try again."
                    } catch (e: ApiException) {
                        busy = false
                        error = e.userMessage
                    } catch (e: Exception) {
                        busy = false
                        error = "Payment failed. Please retry."
                    }
                }
            }
        )
        Spacer(Modifier.height(24.dp))
    }
}

// ---------------------------------------------------------------- Withdrawal

@Composable
fun WithdrawalScreen(app: AppState, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    var methodIndex by remember { mutableStateOf(0) } // 0 UPI, 1 BANK, 2 USDT
    var amount by remember { mutableStateOf("") }
    var upiId by remember { mutableStateOf(app.jstr(app.user, "upi_id", "upiId")) }
    var bankName by remember { mutableStateOf("") }
    var bankAccount by remember { mutableStateOf("") }
    var bankIfsc by remember { mutableStateOf("") }
    var usdtAddress by remember { mutableStateOf(app.jstr(app.user, "usdt_address", "usdtAddress")) }
    var busy by remember { mutableStateOf(false) }
    var submitted by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val methods = listOf("UPI", "Bank Account", "USDT (TRC-20)")
    val isUsdt = methodIndex == 2
    val minAmt = if (isUsdt) 10.0 else 700.0
    val maxAmt = if (isUsdt) 500.0 else 50000.0

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
    ) {
        EpTopBar("Withdraw", onBack = onBack)

        if (submitted) {
            Spacer(Modifier.height(30.dp))
            EpCard {
                Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
                    Icon(Icons.Filled.CheckCircle, contentDescription = null, tint = EpColors.Success, modifier = Modifier.size(56.dp))
                    Spacer(Modifier.height(12.dp))
                    Text("WITHDRAWAL SUBMITTED", color = EpColors.TextPrimary, fontSize = 22.sp, fontWeight = FontWeight.ExtraBold)
                    Spacer(Modifier.height(6.dp))
                    Text("Your withdrawal request has been successfully submitted.", color = EpColors.TextMuted, fontSize = 13.sp)
                    Spacer(Modifier.height(4.dp))
                    Text("24 hour pending withdrawal", color = EpColors.TextMuted, fontSize = 13.sp)
                }
            }
            Spacer(Modifier.height(16.dp))
            GradientButton(text = "Done", onClick = onBack)
            Spacer(Modifier.height(20.dp))
            return
        }

        // All methods are always available — never restricted by activation currency.
        SectionHeader("WITHDRAWAL METHOD")
        methods.forEachIndexed { i, label ->
            val selected = i == methodIndex
            val shape = RoundedCornerShape(16.dp)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 5.dp)
                    .background(
                        if (selected) EpColors.PrimaryGradient else androidx.compose.ui.graphics.Brush.horizontalGradient(
                            listOf(EpColors.CardTop, EpColors.CardBottom)
                        ),
                        shape
                    )
                    .border(1.dp, if (selected) Color(0x88FFFFFF) else EpColors.Stroke, shape)
                    .clickable { methodIndex = i; error = null }
                    .padding(14.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Box(
                    modifier = Modifier.size(18.dp).background(Color(0x33FFFFFF), CircleShape),
                    contentAlignment = Alignment.Center
                ) {
                    if (selected) Box(modifier = Modifier.size(9.dp).background(Color.White, CircleShape))
                }
                Spacer(Modifier.width(12.dp))
                Text(label, color = if (selected) Color.White else EpColors.TextPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold)
            }
        }
        Spacer(Modifier.height(6.dp))
        Text(
            if (isUsdt) "Limits: $10 minimum · $500 maximum" else "Limits: ₹700 minimum · ₹50,000 maximum",
            color = EpColors.TextMuted, fontSize = 12.sp
        )
        Text(
            "All methods are available regardless of your activation currency.",
            color = EpColors.TextMuted, fontSize = 11.sp
        )
        Spacer(Modifier.height(14.dp))

        EpField(
            value = amount,
            onChange = { amount = it.filter { c -> c.isDigit() || c == '.' }; error = null },
            label = if (isUsdt) "Amount (USDT)" else "Amount (INR)",
            placeholder = if (isUsdt) "e.g. 10" else "e.g. 700",
            keyboardType = KeyboardType.Decimal
        )
        Spacer(Modifier.height(12.dp))

        when (methodIndex) {
            0 -> {
                EpField(value = upiId, onChange = { upiId = it; error = null }, label = "UPI ID", placeholder = "yourname@bank")
                Spacer(Modifier.height(8.dp))
                Text(
                    "QR upload is in Add UPI Details — not required in this form.",
                    color = EpColors.TextMuted, fontSize = 11.sp
                )
            }
            1 -> {
                EpField(value = bankName, onChange = { bankName = it; error = null }, label = "Bank Name")
                Spacer(Modifier.height(10.dp))
                EpField(value = bankAccount, onChange = { bankAccount = it.filter { c -> c.isDigit() }; error = null }, label = "Account Number", keyboardType = KeyboardType.Number)
                Spacer(Modifier.height(10.dp))
                EpField(value = bankIfsc, onChange = { bankIfsc = it.uppercase(); error = null }, label = "IFSC Code")
            }
            2 -> {
                EpField(value = usdtAddress, onChange = { usdtAddress = it; error = null }, label = "USDT TRC-20 Address", placeholder = "T...")
            }
        }

        error?.let { Spacer(Modifier.height(14.dp)); ErrorBanner(it) }
        Spacer(Modifier.height(18.dp))
        GradientButton(
            text = "Submit Withdrawal",
            loading = busy,
            onClick = {
                val amt = amount.toDoubleOrNull()
                if (amt == null || amt <= 0) { error = "Please enter a valid amount."; return@GradientButton }
                if (amt < minAmt || amt > maxAmt) {
                    error = if (isUsdt) "Withdrawal amount must be between $10 and $500."
                    else "Withdrawal amount must be between ₹700 and ₹50,000."
                    return@GradientButton
                }
                when (methodIndex) {
                    0 -> if (upiId.isBlank()) { error = "Please enter your UPI ID (or save it in Add UPI Details)."; return@GradientButton }
                    1 -> {
                        if (bankName.isBlank() || bankAccount.isBlank() || bankIfsc.isBlank()) {
                            error = "Please fill in bank name, account number and IFSC."
                            return@GradientButton
                        }
                    }
                    2 -> if (usdtAddress.isBlank()) { error = "Please enter your USDT TRC-20 address."; return@GradientButton }
                }
                error = null
                busy = true
                scope.launch {
                    try {
                        app.withdraw(
                            method = when (methodIndex) { 0 -> "UPI"; 1 -> "BANK"; else -> "USDT_TRC20" },
                            inrCurrency = methodIndex != 2,
                            amount = amt,
                            upiId = upiId.trim(),
                            bankName = bankName.trim(),
                            bankAccount = bankAccount.trim(),
                            bankIfsc = bankIfsc.trim(),
                            usdtAddress = usdtAddress.trim()
                        )
                        busy = false
                        submitted = true
                    } catch (e: ApiException) {
                        busy = false
                        error = e.userMessage
                    } catch (e: Exception) {
                        busy = false
                        error = "Withdrawal request failed. Please retry."
                    }
                }
            }
        )
        Spacer(Modifier.height(24.dp))
    }
}

// ---------------------------------------------------------------- Add UPI details

private fun qrDataUrlFromUri(context: android.content.Context, uri: Uri): String? = try {
    val input = context.contentResolver.openInputStream(uri) ?: return null
    val bmp = BitmapFactory.decodeStream(input)
    input.close()
    if (bmp == null) null else {
        val maxDim = 640
        val scale = minOf(1f, maxDim.toFloat() / maxOf(bmp.width, bmp.height))
        val scaled = if (scale < 1f) {
            Bitmap.createScaledBitmap(bmp, (bmp.width * scale).toInt().coerceAtLeast(1), (bmp.height * scale).toInt().coerceAtLeast(1), true)
        } else bmp
        val out = ByteArrayOutputStream()
        scaled.compress(Bitmap.CompressFormat.JPEG, 70, out)
        "data:image/jpeg;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
    }
} catch (e: Exception) { null }

@Composable
private fun QrPreview(dataUrl: String, modifier: Modifier = Modifier) {
    val bmp = remember(dataUrl) {
        try {
            val b64 = dataUrl.substringAfter("base64,", "")
            if (b64.isEmpty()) null
            else BitmapFactory.decodeByteArray(Base64.decode(b64, Base64.DEFAULT), 0, Base64.decode(b64, Base64.DEFAULT).size)
        } catch (e: Exception) { null }
    }
    if (bmp != null) {
        androidx.compose.foundation.Image(
            bitmap = bmp.asImageBitmap(),
            contentDescription = "Your UPI QR",
            modifier = modifier.clip(RoundedCornerShape(12.dp)).border(1.dp, EpColors.Stroke, RoundedCornerShape(12.dp))
        )
    }
}

@Composable
fun AddUpiScreen(app: AppState, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var upiId by remember { mutableStateOf(app.jstr(app.user, "upi_id", "upiId")) }
    var qrDataUrl by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val savedQr = app.jstr(app.user, "upi_qr")

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.PickVisualMedia()) { uri ->
        if (uri != null) {
            val url = qrDataUrlFromUri(context, uri)
            if (url != null) qrDataUrl = url
            else Toast.makeText(context, "Could not read that image. Please pick another.", Toast.LENGTH_SHORT).show()
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
    ) {
        EpTopBar("Add UPI Details", onBack = onBack)
        EpCard {
            Column {
                Text("These details belong to your account only.", color = EpColors.TextMuted, fontSize = 12.sp)
                Spacer(Modifier.height(10.dp))
                EpField(value = upiId, onChange = { upiId = it; error = null }, label = "UPI ID", placeholder = "yourname@bank")
                Spacer(Modifier.height(14.dp))
                Text("UPI QR (optional)", color = EpColors.TextMuted, fontSize = 12.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(8.dp))
                Row(verticalAlignment = Alignment.CenterVertically) {
                    GradientButton(
                        text = "Upload QR",
                        onClick = {
                            picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                        },
                        modifier = Modifier.width(160.dp)
                    )
                    Spacer(Modifier.width(12.dp))
                    Text("Stored with your account for withdrawal verification.", color = EpColors.TextMuted, fontSize = 11.sp)
                }
                if (qrDataUrl.isNotBlank()) {
                    Spacer(Modifier.height(12.dp))
                    Text("Selected QR:", color = EpColors.TextMuted, fontSize = 11.sp)
                    Spacer(Modifier.height(6.dp))
                    QrPreview(qrDataUrl, modifier = Modifier.size(150.dp))
                } else if (savedQr.isNotBlank()) {
                    Spacer(Modifier.height(12.dp))
                    Text("Your saved QR on file:", color = EpColors.TextMuted, fontSize = 11.sp)
                    Spacer(Modifier.height(6.dp))
                    QrPreview(savedQr, modifier = Modifier.size(150.dp))
                }
            }
        }
        Spacer(Modifier.height(6.dp))
        Text(
            "Your QR never appears on other users' screens and is never faked — only your own uploaded QR is stored.",
            color = EpColors.TextMuted, fontSize = 11.sp
        )
        error?.let { Spacer(Modifier.height(12.dp)); ErrorBanner(it) }
        Spacer(Modifier.height(16.dp))
        GradientButton(
            text = "Save UPI Details",
            loading = busy,
            onClick = {
                if (upiId.isBlank() && qrDataUrl.isBlank()) {
                    error = "Please enter a UPI ID or upload a QR image."
                    return@GradientButton
                }
                error = null
                busy = true
                scope.launch {
                    try {
                        app.saveUpi(upiId.trim(), qrDataUrl)
                        busy = false
                        Toast.makeText(context, "UPI details saved", Toast.LENGTH_SHORT).show()
                        onBack()
                    } catch (e: ApiException) {
                        busy = false
                        error = e.userMessage
                    } catch (e: Exception) {
                        busy = false
                        error = "Could not save UPI details. Please retry."
                    }
                }
            }
        )
        Spacer(Modifier.height(24.dp))
    }
}

// ---------------------------------------------------------------- Withdrawal history

@Composable
fun WithdrawalHistoryScreen(app: AppState, onBack: () -> Unit) {
    LaunchedEffect(Unit) { if (app.withdrawals.isEmpty()) app.refreshAll() }
    val completed = app.withdrawals.filter { app.jstr(it, "status").lowercase(Locale.US) in COMPLETED_WITHDRAWAL_STATUSES }
    val inrCompleted = completed.filter { !app.jstr(it, "currency").equals("USDT", true) }.sumOf { app.jnum(it, "amount") }
    val usdtCompleted = completed.filter { app.jstr(it, "currency").equals("USDT", true) }.sumOf { app.jnum(it, "amount") }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
    ) {
        EpTopBar("Withdrawal History", onBack = onBack)
        EpCard {
            Column {
                SectionHeader("TOTAL WITHDRAWALS (COMPLETED ONLY)")
                Text("₹" + String.format(Locale.US, "%,.2f", inrCompleted), color = EpColors.TextPrimary, fontSize = 24.sp, fontWeight = FontWeight.Black)
                Text("$" + String.format(Locale.US, "%.2f", usdtCompleted) + " USDT", color = EpColors.Sky, fontSize = 15.sp, fontWeight = FontWeight.Bold)
                Spacer(Modifier.height(6.dp))
                Text(
                    "Pending / rejected / cancelled / failed requests are NOT counted.",
                    color = EpColors.TextMuted, fontSize = 11.sp
                )
            }
        }
        Spacer(Modifier.height(14.dp))
        if (app.withdrawals.isEmpty()) {
            EpCard { Text("No withdrawal requests yet.", color = EpColors.TextMuted, fontSize = 13.sp) }
        }
        app.withdrawals.forEach { w ->
            val amount = app.jnum(w, "amount")
            val currency = app.jstr(w, "currency").ifBlank { "INR" }
            val method = app.jstr(w, "method").ifBlank { "—" }
            val status = app.jstr(w, "status").ifBlank { "pending" }
            val date = epochDate(app.jnum(w, "created_at", "createdAt", "timestamp"))
            val reference = app.jstr(w, "id", "withdrawalId")
            EpCard(contentPadding = 13) {
                Column {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                (if (currency.equals("USDT", true)) "$" + String.format(Locale.US, "%.2f", amount) else "₹" + String.format(Locale.US, "%,.2f", amount)),
                                color = EpColors.TextPrimary, fontSize = 17.sp, fontWeight = FontWeight.ExtraBold
                            )
                            Text("$method · $currency", color = EpColors.TextMuted, fontSize = 12.sp)
                        }
                        StatusPill(status.replaceFirstChar { it.uppercase() }, statusColor(status))
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(date, color = EpColors.TextMuted, fontSize = 11.sp)
                    if (reference.isNotBlank()) {
                        Text("Ref: $reference", color = EpColors.TextMuted, fontSize = 10.sp, fontFamily = FontFamily.Monospace, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
        }
        app.errorMessage?.let { ErrorBanner(it) { app.refreshAll() } }
        Spacer(Modifier.height(20.dp))
    }
}

// ---------------------------------------------------------------- Payment history

@Composable
fun PaymentHistoryScreen(app: AppState, onBack: () -> Unit) {
    LaunchedEffect(Unit) { if (app.payments.isEmpty()) app.refreshAll() }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
    ) {
        EpTopBar("Payment History", onBack = onBack)
        if (app.payments.isEmpty()) {
            EpCard { Text("No purchases yet.", color = EpColors.TextMuted, fontSize = 13.sp) }
        }
        app.payments.forEach { p ->
            val label = paymentLabel(app, p)
            val amount = app.jnum(p, "package_amount", "packageAmount")
            val currency = app.jstr(p, "currency").ifBlank { "INR" }
            val status = app.jstr(p, "status").ifBlank { "—" }
            val date = epochDate(app.jnum(p, "created_at", "createdAt", "settled_at"))
            val tx = app.jstr(p, "transaction_id", "payment_id", "transactionId", "paymentId")
            EpCard(contentPadding = 13) {
                Column {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(label, color = EpColors.TextPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold)
                            Text(
                                (if (currency.equals("USDT", true)) "$" + String.format(Locale.US, "%.2f", amount) else "₹" + String.format(Locale.US, "%,.2f", amount)),
                                color = EpColors.Sky, fontSize = 14.sp, fontWeight = FontWeight.SemiBold
                            )
                        }
                        StatusPill(status.replaceFirstChar { it.uppercase() }, statusColor(status))
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(date, color = EpColors.TextMuted, fontSize = 11.sp)
                    if (tx.isNotBlank()) Text("TX: $tx", color = EpColors.TextMuted, fontSize = 10.sp, fontFamily = FontFamily.Monospace, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            Spacer(Modifier.height(8.dp))
        }
        app.errorMessage?.let { ErrorBanner(it) { app.refreshAll() } }
        Spacer(Modifier.height(20.dp))
    }
}

/** Formats settlement/salary amounts without stray decimals (display only). */
private fun fmtNum(v: Double): String =
    if (v.isFinite() && v == Math.floor(v)) String.format("%,.0f", v) else String.format("%,.2f", v)

private fun paymentLabel(app: AppState, p: org.json.JSONObject): String {
    val direct = app.jstr(p, "packageName", "package_name")
    if (direct.isNotBlank()) return direct
    val extra = app.jstr(p, "extra_data")
    if (extra.isNotBlank()) {
        try {
            val name = org.json.JSONObject(extra).optString("packageName")
            if (name.isNotBlank()) return name
        } catch (e: Exception) { /* fall through */ }
    }
    return "Package"
}

// ---------------------------------------------------------------- Agent

@Composable
fun AgentScreen(app: AppState, onBack: () -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    LaunchedEffect(Unit) { if (app.user == null) app.refreshAll() }
    val u = app.user
    val status = app.jstr(u, "agent_status", "agentStatus").ifBlank { "not applied" }
    val agentId = app.jstr(u, "agent_id", "agentId")
    var phone by remember { mutableStateOf(app.session.phone.ifBlank { app.jstr(u, "phone") }) }
    var note by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }

    // Today's salary — always computed by the backend from the EXISTING
    // agent_salary_rules and the agent's approved capacity. Never invented
    // on the client.
    var salaryData by remember { mutableStateOf<org.json.JSONObject?>(null) }
    var salaryHistory by remember { mutableStateOf<List<org.json.JSONObject>>(emptyList()) }
    var salaryRules by remember { mutableStateOf<List<org.json.JSONObject>>(emptyList()) }
    var salaryLoading by remember { mutableStateOf(false) }
    LaunchedEffect(status) {
        if (status.equals("approved", true) && app.session.token.isNotBlank()) {
            salaryLoading = true
            try {
                val r = Api.agentStatus(app.session.token)
                salaryData = r.optJSONObject("data")
                salaryHistory = buildList {
                    val arr = r.optJSONArray("history")
                    if (arr != null) for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { add(it) }
                }
                salaryRules = buildList {
                    val arr = r.optJSONArray("rules")
                    if (arr != null) for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { add(it) }
                }
            } catch (e: Exception) {
                salaryData = null
            }
            salaryLoading = false
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
    ) {
        EpTopBar("Agent Center", onBack = onBack)
        EpCard {
            Column {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Agent Status", color = EpColors.TextMuted, fontSize = 12.sp)
                        Text(status.replaceFirstChar { it.uppercase() }, color = EpColors.TextPrimary, fontSize = 18.sp, fontWeight = FontWeight.ExtraBold)
                    }
                    StatusPill(status.replaceFirstChar { it.uppercase() }, statusColor(status))
                }
                if (agentId.isNotBlank()) {
                    Spacer(Modifier.height(8.dp))
                    Row {
                        Text("Agent ID: ", color = EpColors.TextMuted, fontSize = 13.sp)
                        Text(agentId, color = EpColors.Sky, fontSize = 13.sp, fontWeight = FontWeight.Bold, fontFamily = FontFamily.Monospace)
                    }
                }
            }
        }
        Spacer(Modifier.height(14.dp))

        if (status.equals("not applied", true) || status.equals("rejected", true)) {
            SectionHeader("APPLY TO BE AN AGENT")
            EpCard {
                Column {
                    EpField(value = phone, onChange = { phone = it; error = null }, label = "Phone Number", keyboardType = KeyboardType.Phone)
                    Spacer(Modifier.height(10.dp))
                    EpField(value = note, onChange = { note = it }, label = "Note (optional)")
                    Spacer(Modifier.height(14.dp))
                    GradientButton(
                        text = "Apply Now",
                        loading = busy,
                        onClick = {
                            if (phone.isBlank()) { error = "Please enter your phone number."; return@GradientButton }
                            error = null
                            busy = true
                            scope.launch {
                                try {
                                    app.applyAgent(phone.trim(), note.trim())
                                    busy = false
                                    Toast.makeText(context, "Application submitted", Toast.LENGTH_SHORT).show()
                                } catch (e: ApiException) {
                                    busy = false
                                    error = e.userMessage
                                } catch (e: Exception) {
                                    busy = false
                                    error = "Could not submit. Please retry."
                                }
                            }
                        }
                    )
                }
            }
        } else {
            EpCard {
                Text(
                    when {
                        status.equals("pending", true) -> "Your agent application is pending review by the admin."
                        status.equals("approved", true) -> "You are an approved agent. Today's salary is calculated automatically from the existing salary rules."
                        else -> "Agent status: $status"
                    },
                    color = EpColors.TextMuted, fontSize = 13.sp
                )
            }

            if (status.equals("approved", true)) {
                Spacer(Modifier.height(14.dp))
                SectionHeader("DAILY SALARY — TODAY")
                when {
                    salaryLoading -> EpCard { LoadingBox("Calculating today's salary…") }
                    salaryData == null -> EpCard {
                        Text(
                            "Salary status is unavailable right now. Reopen this screen to retry.",
                            color = EpColors.TextMuted, fontSize = 13.sp
                        )
                    }
                    else -> {
                        val sd = salaryData!!
                        val cur = app.jstr(sd, "currency").ifBlank { "INR" }
                        val prefix = if (cur.equals("USDT", true)) "$" else "₹"
                        val capacity = app.jnum(sd, "approvedLevel").toInt()
                        val members = app.jnum(sd, "members").toInt()
                        val targetMembers = app.jnum(sd, "targetMembers").toInt()
                        val teamDeposit = app.jnum(sd, "teamDeposit")
                        val targetDeposit = app.jnum(sd, "targetDeposit")
                        val salary = app.jnum(sd, "salary")
                        val eligible = sd.optBoolean("eligible")
                        val paid = sd.optBoolean("alreadyPaid")
                        val remainMembers = (targetMembers - members).coerceAtLeast(0)
                        val remainDeposit = (targetDeposit - teamDeposit).coerceAtLeast(0.0)

                        EpCard {
                            Column {
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text("Approved daily capacity", color = EpColors.TextMuted, fontSize = 12.sp)
                                        Text(
                                            "$capacity members / day",
                                            color = EpColors.TextPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold
                                        )
                                    }
                                    StatusPill(
                                        if (paid) "PAID TODAY" else if (eligible) "ELIGIBLE" else "NOT ELIGIBLE",
                                        if (paid) EpColors.Success else if (eligible) EpColors.SuccessBright else EpColors.Warning
                                    )
                                }
                                Spacer(Modifier.height(12.dp))
                                Text("Today's target", color = EpColors.TextMuted, fontSize = 12.sp)
                                Spacer(Modifier.height(2.dp))
                                Text(
                                    "$targetMembers members  ·  $prefix${fmtNum(targetDeposit)} deposit",
                                    color = EpColors.TextPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold
                                )
                                Spacer(Modifier.height(10.dp))
                                Text("Today's achievement", color = EpColors.TextMuted, fontSize = 12.sp)
                                Spacer(Modifier.height(2.dp))
                                Text(
                                    "$members / $targetMembers members  ·  $prefix${fmtNum(teamDeposit)} / $prefix${fmtNum(targetDeposit)}",
                                    color = if (members >= targetMembers && teamDeposit >= targetDeposit) EpColors.Success else EpColors.TextPrimary,
                                    fontSize = 14.sp, fontWeight = FontWeight.SemiBold
                                )
                                Spacer(Modifier.height(10.dp))
                                Text("Remaining target", color = EpColors.TextMuted, fontSize = 12.sp)
                                Spacer(Modifier.height(2.dp))
                                Text(
                                    "$remainMembers members  ·  $prefix${fmtNum(remainDeposit)} deposit",
                                    color = EpColors.TextPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold
                                )
                                Spacer(Modifier.height(12.dp))
                                Text("Today's salary", color = EpColors.TextMuted, fontSize = 12.sp)
                                Text(
                                    "$prefix${fmtNum(salary)}",
                                    color = EpColors.SuccessBright, fontSize = 22.sp, fontWeight = FontWeight.ExtraBold
                                )
                                Spacer(Modifier.height(4.dp))
                                Text(
                                    when {
                                        paid -> "Salary already credited today — duplicate payment is blocked."
                                        eligible -> "All daily targets completed — payable now."
                                        else -> "Complete every daily target to activate today's salary."
                                    },
                                    color = EpColors.TextMuted, fontSize = 12.sp
                                )
                            }
                        }

                        if (salaryRules.isNotEmpty()) {
                            Spacer(Modifier.height(14.dp))
                            SectionHeader("SALARY CHART (EXISTING RULES)")
                            EpCard {
                                Column {
                                    Row {
                                        Text("Level", modifier = Modifier.weight(1f), color = EpColors.Muted, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                                        Text("Target", modifier = Modifier.weight(2f), color = EpColors.Muted, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                                        Text("Salary", color = EpColors.Muted, fontSize = 11.sp, fontWeight = FontWeight.Bold)
                                    }
                                    Spacer(Modifier.height(6.dp))
                                    salaryRules.forEach { rule ->
                                        val rPrefix = if (app.jstr(rule, "currency").equals("USDT", true)) "$" else "₹"
                                        Row(modifier = Modifier.padding(vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
                                            Text(
                                                "${app.jnum(rule, "target_members").toInt()}",
                                                modifier = Modifier.weight(1f),
                                                color = EpColors.TextPrimary, fontSize = 12.sp, fontWeight = FontWeight.Bold
                                            )
                                            Text(
                                                "${app.jnum(rule, "target_members").toInt()} members · $rPrefix${fmtNum(app.jnum(rule, "target_deposit"))}",
                                                modifier = Modifier.weight(2f),
                                                color = EpColors.TextMuted, fontSize = 12.sp
                                            )
                                            Text(
                                                "$rPrefix${fmtNum(app.jnum(rule, "salary"))}",
                                                color = EpColors.Success, fontSize = 12.sp, fontWeight = FontWeight.Bold
                                            )
                                        }
                                    }
                                }
                            }
                        }

                        if (salaryHistory.isNotEmpty()) {
                            Spacer(Modifier.height(14.dp))
                            SectionHeader("SALARY HISTORY")
                            salaryHistory.forEach { h ->
                                val hPrefix = if (app.jstr(h, "currency").equals("USDT", true)) "$" else "₹"
                                val hDate = app.jstr(h, "salary_date").substringBefore('T')
                                EpCard(contentPadding = 12) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(hDate, color = EpColors.TextPrimary, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                                            Text(
                                                "Members ${app.jnum(h, "members").toInt()} · Deposit $hPrefix${fmtNum(app.jnum(h, "team_deposit"))}",
                                                color = EpColors.TextMuted, fontSize = 11.sp
                                            )
                                        }
                                        Text(
                                            "$hPrefix${fmtNum(app.jnum(h, "salary"))}",
                                            color = EpColors.Success, fontSize = 14.sp, fontWeight = FontWeight.ExtraBold
                                        )
                                        Spacer(Modifier.width(8.dp))
                                        StatusPill(
                                            app.jstr(h, "status").ifBlank { "paid" }.uppercase(Locale.ROOT),
                                            EpColors.Success
                                        )
                                    }
                                }
                                Spacer(Modifier.height(8.dp))
                            }
                        }
                    }
                }
            }
        }
        message?.let { Spacer(Modifier.height(12.dp)); com.earningpay.app.ui.SuccessBanner(it) }
        error?.let { Spacer(Modifier.height(12.dp)); ErrorBanner(it) }
        Spacer(Modifier.height(24.dp))
    }
}

// ---------------------------------------------------------------- Notifications

@Composable
fun NotificationsScreen(app: AppState, onBack: () -> Unit) {
    LaunchedEffect(Unit) { if (app.notifications.isEmpty()) app.refreshAll() }
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
    ) {
        EpTopBar("Notifications", onBack = onBack)
        if (app.notifications.isEmpty()) {
            EpCard { Text("No notifications yet.", color = EpColors.TextMuted, fontSize = 13.sp) }
        }
        app.notifications.forEach { n ->
            EpCard(contentPadding = 13) {
                Column {
                    Text(app.jstr(n, "title").ifBlank { "Notification" }, color = EpColors.TextPrimary, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                    Spacer(Modifier.height(4.dp))
                    Text(app.jstr(n, "message"), color = EpColors.TextMuted, fontSize = 13.sp)
                    Spacer(Modifier.height(5.dp))
                    Text(epochDate(app.jnum(n, "timestamp", "createdAt")), color = EpColors.TextMuted, fontSize = 11.sp)
                }
            }
            Spacer(Modifier.height(8.dp))
        }
        app.errorMessage?.let { ErrorBanner(it) { app.refreshAll() } }
        Spacer(Modifier.height(20.dp))
    }
}

// ---------------------------------------------------------------- Settings

@Composable
fun SettingsScreen(app: AppState, onBack: () -> Unit) {
    val context = LocalContext.current
    var baseUrl by remember { mutableStateOf(app.session.baseUrl) }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp)
    ) {
        EpTopBar("Settings", onBack = onBack)

        SectionHeader("CURRENCY")
        EpCard {
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                listOf("INR", "USDT").forEach { cur ->
                    val selected = app.currency == cur
                    val shape = RoundedCornerShape(14.dp)
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .background(
                                if (selected) EpColors.PrimaryGradient else androidx.compose.ui.graphics.Brush.horizontalGradient(
                                    listOf(EpColors.CardTop, EpColors.CardBottom)
                                ),
                                shape
                            )
                            .border(1.dp, if (selected) Color(0x88FFFFFF) else EpColors.Stroke, shape)
                            .clickable { app.setCurrencyMode(cur) }
                            .padding(vertical = 14.dp),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            if (cur == "INR") "INR (₹)" else "USDT ($)",
                            color = if (selected) Color.White else EpColors.TextMuted,
                            fontWeight = FontWeight.Bold, fontSize = 14.sp
                        )
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
            Text(
                "Same switch as the website: values convert at the platform rate of 100 INR = 1 USDT.",
                color = EpColors.TextMuted, fontSize = 11.sp
            )
        }
        Spacer(Modifier.height(16.dp))

        SectionHeader("SUPPORT & CONTACT")
        EpCard {
            Column {
                // Authoritative links from /api/support-settings — the SAME
                // row the Admin Panel edits. Built-in defaults stay as the
                // offline fallback, matching the website's markup.
                val waNumber = (app.support["whatsappSupport"] ?: "819056050721")
                    .replace(Regex("[^0-9]"), "")
                val links = listOf(
                    "WhatsApp Support" to "https://wa.me/$waNumber",
                    "WhatsApp Channel" to (app.support["whatsappChannel"] ?: "https://whatsapp.com/channel/0029Vb83jtg42Dch8OMtEi2z"),
                    "Telegram Support" to (app.support["telegramSupport"] ?: "https://t.me/EarningPayService1"),
                    "Telegram Channel" to (app.support["telegramChannel"] ?: "https://t.me/EarningPay20")
                )
                links.forEach { (label, url) ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable {
                                try {
                                    context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                                } catch (e: Exception) {
                                    Toast.makeText(context, "No app available to open this link.", Toast.LENGTH_SHORT).show()
                                }
                            }
                            .padding(vertical = 10.dp)
                    ) {
                        Text(label, color = EpColors.TextPrimary, fontSize = 13.sp, fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                        Text("Open ›", color = EpColors.Sky, fontSize = 12.sp, fontWeight = FontWeight.Bold)
                    }
                }
                Spacer(Modifier.height(4.dp))
                Text(
                    "These links follow the same support settings the Admin Panel manages — updates appear here automatically.",
                    color = EpColors.TextMuted, fontSize = 10.sp
                )
            }
        }
        Spacer(Modifier.height(16.dp))

        SectionHeader("BACKEND (TEST)")
        EpCard {
            Column {
                EpField(value = baseUrl, onChange = { baseUrl = it }, label = "Backend URL", keyboardType = KeyboardType.Uri)
                Spacer(Modifier.height(10.dp))
                GradientButton(
                    text = "Save Backend URL",
                    onClick = {
                        app.setBaseUrl(baseUrl)
                        Toast.makeText(context, "Backend URL saved — data will reload.", Toast.LENGTH_SHORT).show()
                        app.refreshAll()
                    }
                )
            }
        }
        Spacer(Modifier.height(16.dp))

        SectionHeader("ABOUT")
        EpCard {
            Column {
                Row {
                    Text("App", color = EpColors.TextMuted, fontSize = 13.sp, modifier = Modifier.weight(1f))
                    Text("EarningPay TEST v1.0.0", color = EpColors.TextPrimary, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                }
                Spacer(Modifier.height(4.dp))
                Row {
                    Text("Build", color = EpColors.TextMuted, fontSize = 13.sp, modifier = Modifier.weight(1f))
                    Text("TEST — " + com.earningpay.app.BuildConfig.BUILD_LABEL, color = EpColors.Warning, fontSize = 13.sp, fontWeight = FontWeight.Bold)
                }
                Spacer(Modifier.height(4.dp))
                Row {
                    Text("Account", color = EpColors.TextMuted, fontSize = 13.sp, modifier = Modifier.weight(1f))
                    Text(app.session.uid, color = EpColors.TextPrimary, fontSize = 13.sp, fontFamily = FontFamily.Monospace)
                }
            }
        }
        Spacer(Modifier.height(16.dp))
        GradientButton(text = "Logout", onClick = { app.logout() })
        Spacer(Modifier.height(24.dp))
    }
}

// ---------------------------------------------------------------- Offline route

@Composable
fun OfflineScreen(app: AppState) {
    Column(
        modifier = Modifier.fillMaxSize().padding(16.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Spacer(Modifier.height(60.dp))
        OfflineContent(onRetry = { app.refreshAll() }, message = app.errorMessage)
        TextButton(onClick = { app.refreshAll() }) { Text("Refresh data", color = EpColors.Sky, fontWeight = FontWeight.Bold) }
    }
}
