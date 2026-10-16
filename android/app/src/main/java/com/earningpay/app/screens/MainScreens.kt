package com.earningpay.app.screens

import android.widget.Toast
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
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
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Groups
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.History
import androidx.compose.material.icons.filled.Logout
import androidx.compose.material.icons.filled.Notifications
import androidx.compose.material.icons.filled.Person
import androidx.compose.material.icons.filled.Receipt
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.ShoppingCart
import androidx.compose.material.icons.filled.SupportAgent
import androidx.compose.material.icons.filled.TrendingUp
import androidx.compose.material.icons.filled.Wallet
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.earningpay.app.data.AppState
import com.earningpay.app.data.LiveFeedRow
import com.earningpay.app.ui.EpCard
import com.earningpay.app.ui.EpColors
import com.earningpay.app.ui.EpTopBar
import com.earningpay.app.ui.ErrorBanner
import com.earningpay.app.ui.GradientButton
import com.earningpay.app.ui.LoadingBox
import com.earningpay.app.ui.SectionHeader
import com.earningpay.app.ui.StatTile
import com.earningpay.app.ui.StatusPill
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/** The existing EarningPay app sections. */
data class EpTab(val route: String, val label: String, val icon: ImageVector)

val EP_TABS = listOf(
    EpTab("home", "Home", Icons.Filled.Home),
    EpTab("team", "Team", Icons.Filled.Groups),
    EpTab("earnings", "Earnings", Icons.Filled.TrendingUp),
    EpTab("profile", "Profile", Icons.Filled.Person)
)

/** The existing package catalogue (identical names/prices to the website). */
val PACKAGES = listOf(
    Triple("Starter Pack", 100.0, "INR"),
    Triple("Basic Pack", 200.0, "INR"),
    Triple("USDT Starter", 10.0, "USDT"),
    Triple("USDT Pro", 20.0, "USDT")
)

val COMPLETED_WITHDRAWAL_STATUSES = setOf(
    "approved", "completed", "complete", "processed", "paid", "success", "successful", "sent", "done"
)

fun epochDate(ms: Double): String {
    if (ms <= 0) return "—"
    return SimpleDateFormat("dd MMM yyyy, HH:mm", Locale.US).format(Date(ms.toLong()))
}

@Composable
fun EpBottomBar(current: String, onNavigate: (String) -> Unit) {
    // Product/Purchase are reached from Home, so Home stays highlighted there.
    val selectedRoute = if (current == "product" || current.startsWith("purchase")) "home" else current
    NavigationBar(containerColor = Color(0xF2030B2A), tonalElevation = 4.dp) {
        EP_TABS.forEach { tab ->
            val selected = tab.route == selectedRoute
            NavigationBarItem(
                selected = selected,
                onClick = { if (!selected) onNavigate(tab.route) },
                icon = {
                    Icon(
                        tab.icon,
                        contentDescription = tab.label,
                        tint = if (selected) Color.White else EpColors.TextMuted,
                        modifier = Modifier.size(22.dp)
                    )
                },
                label = {
                    Text(
                        tab.label,
                        fontSize = 10.sp,
                        fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                        color = if (selected) Color.White else EpColors.TextMuted
                    )
                },
                colors = NavigationBarItemDefaults.colors(
                    selectedIconColor = Color.White,
                    selectedTextColor = Color.White,
                    unselectedIconColor = EpColors.TextMuted,
                    unselectedTextColor = EpColors.TextMuted,
                    indicatorColor = EpColors.RoyalPurple
                )
            )
        }
    }
}

/** Standard scaffold for the five main tabs. */
@Composable
fun TabScaffold(
    current: String,
    onNavigate: (String) -> Unit,
    content: @Composable (PaddingValues) -> Unit
) {
    Scaffold(
        containerColor = Color.Transparent,
        bottomBar = { EpBottomBar(current, onNavigate) },
        content = content
    )
}

// ---------------------------------------------------------------- Home

@Composable
fun HomeScreen(app: AppState, current: String, onNavigate: (String) -> Unit) {
    LaunchedEffect(Unit) {
        if (app.user == null) app.refreshAll()
        app.startLiveFeeds()
    }
    val context = LocalContext.current

    TabScaffold(current, onNavigate) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
        ) {
            if (app.user == null && app.offline) {
                Spacer(Modifier.height(40.dp))
                OfflineContent(onRetry = { app.refreshAll() }, message = app.errorMessage)
                return@Column
            }
            if (app.user == null) {
                Spacer(Modifier.height(40.dp))
                LoadingBox("Loading your dashboard…")
                app.errorMessage?.let { Spacer(Modifier.height(12.dp)); ErrorBanner(it) { app.refreshAll() } }
                return@Column
            }

            // Greeting + notifications bell
            Row(modifier = Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        "Hello, ${app.session.name.ifBlank { app.jstr(app.user, "name") }.substringBefore(' ').ifBlank { "there" }}",
                        color = EpColors.TextPrimary, fontSize = 22.sp, fontWeight = FontWeight.ExtraBold
                    )
                    Text("Welcome back to EarningPay", color = EpColors.TextMuted, fontSize = 12.sp)
                }
                BadgedBox(badge = {
                    if (app.notifications.isNotEmpty()) {
                        Badge { Text("${app.notifications.size}") }
                    }
                }) {
                    Icon(
                        Icons.Filled.Notifications,
                        contentDescription = "Notifications",
                        tint = EpColors.TextPrimary,
                        modifier = Modifier
                            .size(40.dp)
                            .background(Color(0x14FFFFFF), CircleShape)
                            .padding(9.dp)
                            .clickable { onNavigate("notifications") }
                    )
                }
            }
            Spacer(Modifier.height(14.dp))

            // Total balance card (effectiveBalanceInr — backend's own rule)
            val shape = RoundedCornerShape(22.dp)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(brush = EpColors.PrimaryGradient, shape = shape)
                    .border(1.dp, Color(0x66FFFFFF), shape)
                    .padding(18.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        modifier = Modifier.size(38.dp).background(Color(0x33FFFFFF), RoundedCornerShape(12.dp)),
                        contentAlignment = Alignment.Center
                    ) { Icon(Icons.Filled.Wallet, contentDescription = null, tint = Color.White, modifier = Modifier.size(20.dp)) }
                    Spacer(Modifier.width(10.dp))
                    Text("Total Balance", color = Color(0xE6FFFFFF), fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                }
                Spacer(Modifier.height(10.dp))
                Text(
                    app.displayAmount(app.effectiveBalanceInr),
                    color = Color.White, fontSize = 32.sp, fontWeight = FontWeight.Black
                )
                Spacer(Modifier.height(4.dp))
                Text(
                    "↑ ${app.displayAmount(app.jnum(app.user, "today_earning", "todayEarning"))} today",
                    color = Color(0xFFBBF7D0), fontSize = 13.sp, fontWeight = FontWeight.Bold
                )
            }
            Spacer(Modifier.height(14.dp))

            // Quick actions
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                QuickAction("Purchase", "Buy Package", Modifier.weight(1f)) { onNavigate("product") }
                QuickAction("Team", "Your Network", Modifier.weight(1f)) { onNavigate("team") }
            }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                QuickAction("Withdraw", "Request Payout", Modifier.weight(1f)) { onNavigate("withdrawal") }
                QuickAction("Add UPI", "UPI Details", Modifier.weight(1f)) { onNavigate("addUpi") }
            }
            Spacer(Modifier.height(16.dp))

            // Genuine live feeds — the same backend data and refresh timings
            // as the website homepage (withdrawals 5s, deposits 8s).
            LiveFeedSection("LIVE WITHDRAWALS", app.liveWithdrawals, app.feedLoading, "No completed withdrawals yet")
            LiveFeedSection("LIVE DEPOSITS", app.liveDeposits, app.feedLoading, "No deposits yet")
            app.feedError?.let { msg ->
                ErrorBanner(msg) { app.retryLiveFeeds() }
                Spacer(Modifier.height(12.dp))
            }

            // Authoritative stats
            SectionHeader("YOUR STATISTICS")
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                StatTile("Total Deposit", app.displayAmount(app.jnum(app.user, "totaldeposit", "total_deposit", "totalDeposit")), Modifier.weight(1f))
                StatTile("Total Earning", app.displayAmount(app.jnum(app.user, "total_earning", "totalEarning")), Modifier.weight(1f))
            }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                StatTile("Today Earning", app.displayAmount(app.jnum(app.user, "today_earning", "todayEarning")), Modifier.weight(1f))
                StatTile("Monthly Earning", app.displayAmount(app.jnum(app.user, "monthly_earning", "monthlyEarning")), Modifier.weight(1f))
            }
            Spacer(Modifier.height(16.dp))

            // Platform Highlights — authoritative database values only
            // (Active Users + completed-only Total Withdrawals, the same
            // figures the website homepage shows; Team stays in its tab).
            SectionHeader("PLATFORM HIGHLIGHTS")
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                StatTile("Active Users", "%,d".format(app.activeUsers), Modifier.weight(1f))
                StatTile("Total Withdrawals", app.displayAmount(app.platformTotalWithdrawals), Modifier.weight(1f))
            }
            Spacer(Modifier.height(16.dp))

            // Activation / package info
            val activation = app.jstr(app.user, "activation_status", "activationStatus").ifBlank { "inactive" }
            val pkgName = app.jstr(app.user, "activation_package_name", "activationPackageName", "activation_package").ifBlank { "No package yet" }
            EpCard {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Package & Activation", color = EpColors.TextMuted, fontSize = 12.sp)
                        Spacer(Modifier.height(3.dp))
                        Text(pkgName, color = EpColors.TextPrimary, fontSize = 15.sp, fontWeight = FontWeight.Bold)
                        Spacer(Modifier.height(3.dp))
                        Text(
                            if (activation.equals("active", true)) "Status: Active" else "Status: ${activation.replaceFirstChar { it.uppercase() }}",
                            color = if (activation.equals("active", true)) EpColors.Success else EpColors.Warning,
                            fontSize = 12.sp, fontWeight = FontWeight.SemiBold
                        )
                    }
                    StatusPill(
                        if (activation.equals("active", true)) "ACTIVE" else "INACTIVE",
                        if (activation.equals("active", true)) EpColors.Success else EpColors.Warning
                    )
                }
            }
            Spacer(Modifier.height(14.dp))

            // Latest notification preview
            app.notifications.firstOrNull()?.let { n ->
                SectionHeader("LATEST NOTIFICATION")
                EpCard {
                    Column {
                        Text(app.jstr(n, "title").ifBlank { "Notification" }, color = EpColors.TextPrimary, fontSize = 14.sp, fontWeight = FontWeight.Bold)
                        Spacer(Modifier.height(4.dp))
                        Text(app.jstr(n, "message"), color = EpColors.TextMuted, fontSize = 13.sp)
                        Spacer(Modifier.height(6.dp))
                        Text(epochDate(app.jnum(n, "timestamp", "createdAt")), color = EpColors.TextMuted, fontSize = 11.sp)
                    }
                }
                Spacer(Modifier.height(14.dp))
            }

            app.errorMessage?.let { ErrorBanner(it) { app.refreshAll() }; Spacer(Modifier.height(12.dp)) }
            if (app.offline) {
                ErrorBanner("Offline — showing last saved data. Retry when your connection returns.") { app.refreshAll() }
                Spacer(Modifier.height(12.dp))
            }
            Spacer(Modifier.height(8.dp))
            Text(
                "Data from the EarningPay backend · ${if (app.currency == "USDT") "USDT" else "INR"} view",
                color = EpColors.TextMuted, fontSize = 10.sp, modifier = Modifier.fillMaxWidth().padding(bottom = 14.dp)
            )
        }
    }
}

/** Relative-time label identical to the website feed (Just now / min / hr / days). */
fun feedTimeLabel(ts: Long): String {
    if (ts <= 0L) return ""
    val mins = (System.currentTimeMillis() - ts) / 60_000L
    return when {
        mins < 1 -> "Just now"
        mins < 60 -> "$mins min ago"
        mins < 1440 -> "${mins / 60} hr ago"
        else -> "${mins / 1440} days ago"
    }
}

/** Amount label with the row's OWN currency — INR stays ₹, USDT stays $ USDT (never converted or mixed). */
fun feedAmountLabel(row: LiveFeedRow): String =
    if (row.currency == "USDT") String.format(Locale.US, "$%.2f USDT", row.amount)
    else String.format(Locale.US, "₹%,.2f", row.amount)

/**
 * Genuine database-backed live feed section (website parity): server-masked
 * phone, relative time and per-row currency, with loading + honest empty
 * states. Rows come straight from /api/home/live-feed — never fabricated.
 */
@Composable
private fun LiveFeedSection(
    title: String,
    rows: List<LiveFeedRow>,
    loading: Boolean,
    emptyText: String
) {
    SectionHeader(title)
    when {
        rows.isNotEmpty() -> EpCard {
            Column {
                rows.forEachIndexed { index, row ->
                    if (index > 0) {
                        Box(
                            Modifier
                                .fillMaxWidth()
                                .height(1.dp)
                                .background(Color(0x22164B9B))
                        )
                        Spacer(Modifier.height(10.dp))
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Box(
                            modifier = Modifier
                                .size(38.dp)
                                .background(Color(0x14FFFFFF), CircleShape),
                            contentAlignment = Alignment.Center
                        ) {
                            Text(
                                row.code.removePrefix("+").take(2),
                                color = EpColors.Sky,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Bold
                            )
                        }
                        Spacer(Modifier.width(10.dp))
                        Column(Modifier.weight(1f)) {
                            Text(
                                row.code + row.num,
                                color = EpColors.TextPrimary,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                            Text(feedTimeLabel(row.ts), color = EpColors.TextMuted, fontSize = 11.sp)
                        }
                        Text(
                            feedAmountLabel(row),
                            color = EpColors.Success,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Bold
                        )
                    }
                }
            }
        }
        loading -> EpCard {
            Row(verticalAlignment = Alignment.CenterVertically) {
                CircularProgressIndicator(
                    color = EpColors.Sky,
                    strokeWidth = 2.dp,
                    modifier = Modifier.size(16.dp)
                )
                Spacer(Modifier.width(10.dp))
                Text("Loading live data…", color = EpColors.TextMuted, fontSize = 12.sp)
            }
        }
        else -> EpCard {
            Text(emptyText, color = EpColors.TextMuted, fontSize = 13.sp)
        }
    }
    Spacer(Modifier.height(14.dp))
}

@Composable
private fun QuickAction(title: String, subtitle: String, modifier: Modifier = Modifier, onClick: () -> Unit) {
    val shape = RoundedCornerShape(18.dp)
    Row(
        modifier = modifier
            .background(brush = EpColors.CardGradient, shape = shape)
            .border(1.dp, EpColors.Stroke, shape)
            .clickable { onClick() }
            .padding(14.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Column {
            Text(title, color = EpColors.TextPrimary, fontSize = 14.sp, fontWeight = FontWeight.Bold)
            Text(subtitle, color = EpColors.TextMuted, fontSize = 11.sp)
        }
    }
}

// ---------------------------------------------------------------- Product

@Composable
fun ProductScreen(app: AppState, current: String, onNavigate: (String) -> Unit) {
    TabScaffold(current, onNavigate) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
        ) {
            EpTopBar("Products")
            Text("Choose a package — prices and rules are handled by the backend.", color = EpColors.TextMuted, fontSize = 13.sp)
            Spacer(Modifier.height(8.dp))
            // Admin-managed catalog when reachable (same rows the website
            // shows); the built-in list is the offline fallback.
            val catalog = app.catalog.ifEmpty { PACKAGES }
            catalog.forEachIndexed { index, (name, amount, type) ->
                val shape = RoundedCornerShape(20.dp)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 6.dp)
                        .background(brush = EpColors.CardGradient, shape = shape)
                        .border(1.dp, EpColors.Stroke, shape)
                        .padding(16.dp)
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(name, color = EpColors.TextPrimary, fontSize = 17.sp, fontWeight = FontWeight.ExtraBold)
                            Spacer(Modifier.height(2.dp))
                            Text(
                                if (type == "USDT") "$$amount USDT" else "₹$amount",
                                color = EpColors.Sky, fontSize = 15.sp, fontWeight = FontWeight.Bold
                            )
                            if (type == "USDT") Text("INR value: ₹${amount * 100}", color = EpColors.TextMuted, fontSize = 11.sp)
                        }
                        GradientButton(
                            text = "BUY",
                            onClick = { onNavigate("purchase/$index") },
                            modifier = Modifier.width(110.dp)
                        )
                    }
                }
            }
            Spacer(Modifier.height(20.dp))
        }
    }
}

// ---------------------------------------------------------------- Team

@Composable
fun TeamScreen(app: AppState, current: String, onNavigate: (String) -> Unit) {
    val clipboard = LocalClipboardManager.current
    val context = LocalContext.current
    LaunchedEffect(Unit) { if (app.teamStats == null) app.refreshAll() }

    TabScaffold(current, onNavigate) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
        ) {
            EpTopBar("My Team")
            if (app.teamStats == null && !app.offline) {
                LoadingBox("Loading team statistics…")
                return@Column
            }
            val t = app.teamStats
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                StatTile("Direct Users", app.jnum(t, "directTotal", "directTeam").toInt().toString(), Modifier.weight(1f))
                StatTile("Direct Active", app.jnum(t, "directActive", "activeDirectCount").toInt().toString(), Modifier.weight(1f))
            }
            Spacer(Modifier.height(10.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                StatTile("Indirect Team", app.jnum(t, "indirectTotal", "indirectTeam").toInt().toString(), Modifier.weight(1f))
                StatTile("Total Team", app.jnum(t, "teamTotal", "totalTeam").toInt().toString(), Modifier.weight(1f))
            }
            Spacer(Modifier.height(16.dp))

            SectionHeader("REFERRAL")
            EpCard {
                Column {
                    Text("Referral ID", color = EpColors.TextMuted, fontSize = 11.sp)
                    Text(
                        app.referralCodeDisplay.ifBlank { "—" },
                        color = EpColors.Sky, fontSize = 24.sp, fontWeight = FontWeight.Black,
                        fontFamily = FontFamily.Monospace
                    )
                    Spacer(Modifier.height(8.dp))
                    Text("Referral Link", color = EpColors.TextMuted, fontSize = 11.sp)
                    Text(
                        app.referralLink.ifBlank { "—" },
                        color = EpColors.TextPrimary, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis
                    )
                    Spacer(Modifier.height(12.dp))
                    GradientButton(
                        text = "COPY",
                        onClick = {
                            if (app.referralCodeDisplay.isNotBlank()) {
                                clipboard.setText(AnnotatedString(app.referralCodeDisplay))
                                Toast.makeText(context, "Referral code copied", Toast.LENGTH_SHORT).show()
                            }
                        }
                    )
                }
            }
            Spacer(Modifier.height(16.dp))

            SectionHeader("TEAM OVERVIEW")
            EpCard {
                Column {
                    OverviewRow("Direct Referrals", app.jnum(t, "directTotal", "directReferrals").toInt().toString())
                    OverviewRow("Direct Active Users", app.jnum(t, "directActive", "activeDirectCount").toInt().toString())
                    OverviewRow("Indirect Referrals", app.jnum(t, "indirectTotal", "indirectReferrals").toInt().toString())
                    OverviewRow("Total Team Size", app.jnum(t, "teamTotal", "totalTeamSize").toInt().toString())
                }
            }
            app.errorMessage?.let { Spacer(Modifier.height(12.dp)); ErrorBanner(it) { app.refreshAll() } }
            Spacer(Modifier.height(20.dp))
        }
    }
}

@Composable
private fun OverviewRow(label: String, value: String) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Text(label, color = EpColors.TextMuted, fontSize = 13.sp, modifier = Modifier.weight(1f))
        Text(value, color = EpColors.TextPrimary, fontSize = 14.sp, fontWeight = FontWeight.Bold)
    }
}

// ---------------------------------------------------------------- Earnings

@Composable
fun EarningsScreen(app: AppState, current: String, onNavigate: (String) -> Unit) {
    LaunchedEffect(Unit) { if (app.user == null) app.refreshAll() }
    val completedWithdrawals = app.withdrawals.filter {
        app.jstr(it, "status").lowercase(Locale.US) in COMPLETED_WITHDRAWAL_STATUSES
    }
    val pendingWithdrawals = app.withdrawals.size - completedWithdrawals.size

    TabScaffold(current, onNavigate) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
        ) {
            EpTopBar("Earnings")
            if (app.user == null && !app.offline) { LoadingBox("Loading earnings…"); return@Column }

            val shape = RoundedCornerShape(22.dp)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(brush = EpColors.PrimaryGradient, shape = shape)
                    .border(1.dp, Color(0x66FFFFFF), shape)
                    .padding(18.dp)
            ) {
                Text("Total Earnings", color = Color(0xE6FFFFFF), fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                Text(
                    app.displayAmount(app.jnum(app.user, "total_earning", "totalEarning")),
                    color = Color.White, fontSize = 30.sp, fontWeight = FontWeight.Black
                )
                Spacer(Modifier.height(6.dp))
                Text(
                    "Balance ${app.displayAmount(app.effectiveBalanceInr)}",
                    color = Color(0xFFBBF7D0), fontSize = 13.sp, fontWeight = FontWeight.Bold
                )
            }
            Spacer(Modifier.height(12.dp))

            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                StatTile("Today", app.displayAmount(app.jnum(app.user, "today_earning", "todayEarning")), Modifier.weight(1f))
                StatTile("Yesterday", app.displayAmount(app.jnum(app.user, "yesterday_earning", "yesterdayEarning")), Modifier.weight(1f))
                StatTile("This Month", app.displayAmount(app.jnum(app.user, "monthly_earning", "monthlyEarning")), Modifier.weight(1f))
            }
            Spacer(Modifier.height(16.dp))

            SectionHeader("WITHDRAWAL SUMMARY")
            EpCard {
                Column {
                    OverviewRow(
                        "Total Withdrawals (completed)",
                        app.displayAmount(completedWithdrawals.sumOf { app.jnum(it, "amount") })
                    )
                    OverviewRow("Pending requests", pendingWithdrawals.toString())
                    OverviewRow("All withdrawal requests", app.withdrawals.size.toString())
                }
            }
            Spacer(Modifier.height(16.dp))

            SectionHeader("EARNING HISTORY")
            if (app.payments.isEmpty()) {
                EpCard {
                    Text("No earning records yet. Purchases and referral earnings appear here.", color = EpColors.TextMuted, fontSize = 13.sp)
                }
            } else {
                app.payments.take(20).forEach { p ->
                    HistoryRow(
                        title = app.jstr(p, "packageName", "package_name").ifBlank {
                            val extra = app.jstr(p, "extra_data")
                            if (extra.isNotBlank()) {
                                try { org.json.JSONObject(extra).optString("packageName").ifBlank { "Package" } } catch (e: Exception) { "Package" }
                            } else "Package"
                        },
                        subtitle = epochDate(app.jnum(p, "created_at", "createdAt", "settled_at")),
                        amount = app.jnum(p, "package_amount", "packageAmount"),
                        currency = app.jstr(p, "currency").ifBlank { "INR" },
                        status = app.jstr(p, "status").ifBlank { "—" },
                        app = app
                    )
                    Spacer(Modifier.height(8.dp))
                }
            }
            app.errorMessage?.let { Spacer(Modifier.height(12.dp)); ErrorBanner(it) { app.refreshAll() } }
            Spacer(Modifier.height(20.dp))
        }
    }
}

@Composable
fun HistoryRow(
    title: String,
    subtitle: String,
    amount: Double,
    currency: String,
    status: String,
    app: AppState
) {
    EpCard(contentPadding = 13) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(modifier = Modifier.weight(1f)) {
                Text(title, color = EpColors.TextPrimary, fontSize = 14.sp, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.height(2.dp))
                Text(subtitle, color = EpColors.TextMuted, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.height(5.dp))
                StatusPill(
                    status.replaceFirstChar { it.uppercase() },
                    statusColor(status)
                )
            }
            Spacer(Modifier.width(8.dp))
            Text(
                (if (currency.equals("USDT", true)) "$" + String.format(Locale.US, "%.2f", amount) else "₹" + String.format(Locale.US, "%,.2f", amount)),
                color = EpColors.TextPrimary, fontSize = 15.sp, fontWeight = FontWeight.ExtraBold
            )
        }
    }
}

fun statusColor(status: String): Color = when (status.lowercase(Locale.US)) {
    "approved", "completed", "complete", "paid", "processed", "success", "successful", "sent", "done", "active" -> EpColors.Success
    "pending", "processing" -> EpColors.Warning
    "rejected", "failed", "cancelled", "canceled" -> EpColors.Danger
    else -> EpColors.Sky
}

// ---------------------------------------------------------------- Profile

@Composable
fun ProfileScreen(app: AppState, current: String, onNavigate: (String) -> Unit) {
    LaunchedEffect(Unit) { if (app.user == null) app.refreshAll() }
    val u = app.user
    val name = app.session.name.ifBlank { app.jstr(u, "name") }
    val uid = app.session.uid
    val phone = app.session.phone.ifBlank { app.jstr(u, "phone", "mobile") }
    val agentStatus = app.jstr(u, "agent_status", "agentStatus")
    val agentId = app.jstr(u, "agent_id", "agentId")

    TabScaffold(current, onNavigate) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
        ) {
            EpTopBar("Profile")

            EpCard {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Box(
                        modifier = Modifier.size(64.dp).background(EpColors.PrimaryGradient, CircleShape),
                        contentAlignment = Alignment.Center
                    ) {
                        Text(
                            name.split(" ").mapNotNull { it.firstOrNull() }.take(2).joinToString("").ifBlank { "U" },
                            color = Color.White, fontSize = 22.sp, fontWeight = FontWeight.Black
                        )
                    }
                    Spacer(Modifier.width(14.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(name.ifBlank { "EarningPay User" }, color = EpColors.TextPrimary, fontSize = 18.sp, fontWeight = FontWeight.ExtraBold)
                        Text(uid, color = EpColors.Sky, fontSize = 13.sp, fontFamily = FontFamily.Monospace)
                        if (phone.isNotBlank()) Text(phone, color = EpColors.TextMuted, fontSize = 12.sp)
                        if (agentStatus.isNotBlank()) {
                            Spacer(Modifier.height(4.dp))
                            StatusPill("Agent: ${agentStatus.replaceFirstChar { it.uppercase() }}", statusColor(agentStatus))
                        }
                    }
                }
                if (agentId.isNotBlank()) {
                    Spacer(Modifier.height(10.dp))
                    OverviewRow("Agent ID", agentId)
                }
            }
            Spacer(Modifier.height(14.dp))

            SectionHeader("ACCOUNT")
            EpCard(contentPadding = 6) {
                Column {
                    MenuRow("My Withdrawals", Icons.Filled.History) { onNavigate("whistory") }
                    MenuRow("Payment History", Icons.Filled.Receipt) { onNavigate("phistory") }
                    MenuRow("Withdraw", Icons.Filled.Wallet) { onNavigate("withdrawal") }
                    MenuRow("Add UPI Details", Icons.Filled.Wallet) { onNavigate("addUpi") }
                    MenuRow("Agent Center", Icons.Filled.SupportAgent) { onNavigate("agent") }
                    MenuRow("Notifications", Icons.Filled.Notifications) { onNavigate("notifications") }
                    MenuRow("Settings", Icons.Filled.Settings) { onNavigate("settings") }
                }
            }
            Spacer(Modifier.height(16.dp))

            GradientButton(
                text = "Logout",
                onClick = { app.logout() },
                modifier = Modifier
                    .fillMaxWidth()
                    .background(Color(0x33F43F5E), RoundedCornerShape(16.dp))
                    .border(1.dp, Color(0x66F43F5E), RoundedCornerShape(16.dp))
            )
            Spacer(Modifier.height(20.dp))
        }
    }
}

@Composable
fun MenuRow(label: String, icon: ImageVector, onClick: () -> Unit) {
    Row(
        modifier = Modifier.fillMaxWidth().clickable { onClick() }.padding(horizontal = 10.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(icon, contentDescription = null, tint = EpColors.PurpleLight, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(12.dp))
        Text(label, color = EpColors.TextPrimary, fontSize = 14.sp, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
        Text("›", color = EpColors.TextMuted, fontSize = 18.sp)
    }
}

// ---------------------------------------------------------------- Offline

@Composable
fun OfflineContent(onRetry: () -> Unit, message: String?) {
    Column(
        modifier = Modifier.fillMaxWidth().padding(8.dp),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        EpCard {
            Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.fillMaxWidth()) {
                Text("📡", fontSize = 40.sp)
                Spacer(Modifier.height(8.dp))
                Text("You're offline", color = EpColors.TextPrimary, fontSize = 20.sp, fontWeight = FontWeight.ExtraBold)
                Spacer(Modifier.height(6.dp))
                Text(
                    message ?: "Check your internet connection. Your session is safe — data will refresh automatically.",
                    color = EpColors.TextMuted, fontSize = 13.sp, textAlign = androidx.compose.ui.text.style.TextAlign.Center
                )
                Spacer(Modifier.height(14.dp))
                GradientButton(text = "Retry", onClick = onRetry)
            }
        }
        Spacer(Modifier.height(10.dp))
        Text("No financial data is shown while offline.", color = EpColors.TextMuted, fontSize = 11.sp)
    }
}
