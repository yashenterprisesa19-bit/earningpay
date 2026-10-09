package com.earningpay.app

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.earningpay.app.data.AppState
import com.earningpay.app.screens.AddUpiScreen
import com.earningpay.app.screens.AgentScreen
import com.earningpay.app.screens.EarningsScreen
import com.earningpay.app.screens.HomeScreen
import com.earningpay.app.screens.LoginScreen
import com.earningpay.app.screens.NotificationsScreen
import com.earningpay.app.screens.OfflineScreen
import com.earningpay.app.screens.PaymentHistoryScreen
import com.earningpay.app.screens.ProductScreen
import com.earningpay.app.screens.ProfileScreen
import com.earningpay.app.screens.PurchaseScreen
import com.earningpay.app.screens.RegisterScreen
import com.earningpay.app.screens.SettingsScreen
import com.earningpay.app.screens.SplashScreen
import com.earningpay.app.screens.TeamScreen
import com.earningpay.app.screens.WithdrawalHistoryScreen
import com.earningpay.app.screens.WithdrawalScreen
import com.earningpay.app.screens.OtpVerifyScreen
import com.earningpay.app.ui.EarningPayTheme
import com.earningpay.app.ui.ParticleBackground

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            EarningPayTheme {
                val app: AppState = viewModel()
                AppRoot(app)
            }
        }
    }
}

@Composable
fun AppRoot(app: AppState) {
    val nav = rememberNavController()

    LaunchedEffect(Unit) { app.boot() }

    // Route based on session state: splash -> login/home, logout -> login.
    LaunchedEffect(app.booted, app.authorized) {
        if (!app.booted) return@LaunchedEffect
        val route = nav.currentBackStackEntry?.destination?.route
        if (app.authorized) {
            if (route == "splash" || route == "login" || route == "register" || route == "otpVerify") {
                nav.navigate("home") { popUpTo(0) { inclusive = true } }
            }
        } else if (route != "login") {
            nav.navigate("login") { popUpTo(0) { inclusive = true } }
        }
    }

    Box(modifier = Modifier.fillMaxSize()) {
        // Animated particle background sits BEHIND all UI content.
        ParticleBackground(modifier = Modifier.fillMaxSize())

        NavHost(
            navController = nav,
            startDestination = "splash",
            modifier = Modifier.fillMaxSize()
        ) {
            composable("splash") { SplashScreen() }
            composable("login") { LoginScreen(app) { nav.navigate(it) { launchSingleTop = true } } }
            composable("register") { RegisterScreen(app) { nav.navigate(it) { launchSingleTop = true } } }
            composable("otpVerify") { OtpVerifyScreen(app) { nav.navigate(it) { launchSingleTop = true } } }
            composable("home") { HomeScreen(app, "home") { nav.navigate(it) { launchSingleTop = true } } }
            composable("product") { ProductScreen(app, "product") { nav.navigate(it) { launchSingleTop = true } } }
            composable("team") { TeamScreen(app, "team") { nav.navigate(it) { launchSingleTop = true } } }
            composable("earnings") { EarningsScreen(app, "earnings") { nav.navigate(it) { launchSingleTop = true } } }
            composable("profile") { ProfileScreen(app, "profile") { nav.navigate(it) { launchSingleTop = true } } }
            composable(
                "purchase/{idx}",
                arguments = listOf(navArgument("idx") { type = NavType.StringType })
            ) { back ->
                PurchaseScreen(app, back.arguments?.getString("idx")?.toIntOrNull() ?: 0) {
                    nav.popBackStack()
                }
            }
            composable("withdrawal") { WithdrawalScreen(app) { nav.popBackStack() } }
            composable("addUpi") { AddUpiScreen(app) { nav.popBackStack() } }
            composable("whistory") { WithdrawalHistoryScreen(app) { nav.popBackStack() } }
            composable("phistory") { PaymentHistoryScreen(app) { nav.popBackStack() } }
            composable("agent") { AgentScreen(app) { nav.popBackStack() } }
            composable("notifications") { NotificationsScreen(app) { nav.popBackStack() } }
            composable("settings") { SettingsScreen(app) { nav.popBackStack() } }
            composable("offline") { OfflineScreen(app) }
        }
    }
}
