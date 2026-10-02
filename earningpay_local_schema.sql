-- MySQL dump 10.13  Distrib 26.7.0, for Win64 (x86_64)
--
-- Host: localhost    Database: earningpay_local
-- ------------------------------------------------------
-- Server version	26.7.0

/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
/*!40101 SET @OLD_CHARACTER_SET_RESULTS=@@CHARACTER_SET_RESULTS */;
/*!40101 SET @OLD_COLLATION_CONNECTION=@@COLLATION_CONNECTION */;
/*!50503 SET NAMES utf8mb4 */;
/*!40103 SET @OLD_TIME_ZONE=@@TIME_ZONE */;
/*!40103 SET TIME_ZONE='+00:00' */;
/*!40014 SET @OLD_UNIQUE_CHECKS=@@UNIQUE_CHECKS, UNIQUE_CHECKS=0 */;
/*!40014 SET @OLD_FOREIGN_KEY_CHECKS=@@FOREIGN_KEY_CHECKS, FOREIGN_KEY_CHECKS=0 */;
/*!40101 SET @OLD_SQL_MODE=@@SQL_MODE, SQL_MODE='NO_AUTO_VALUE_ON_ZERO' */;
/*!40111 SET @OLD_SQL_NOTES=@@SQL_NOTES, SQL_NOTES=0 */;

--
-- Table structure for table `admin_action_ledger_v2`
--

DROP TABLE IF EXISTS `admin_action_ledger_v2`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `admin_action_ledger_v2` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `admin_uid` varchar(255) NOT NULL,
  `action` varchar(80) NOT NULL,
  `target_uid` varchar(255) DEFAULT NULL,
  `reference_id` varchar(160) DEFAULT NULL,
  `amount` decimal(18,8) DEFAULT NULL,
  `metadata_json` longtext,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`id`),
  KEY `admin_uid` (`admin_uid`),
  KEY `target_uid` (`target_uid`),
  KEY `created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `admin_actions`
--

DROP TABLE IF EXISTS `admin_actions`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `admin_actions` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `type` varchar(80) COLLATE utf8mb4_unicode_ci NOT NULL,
  `user_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `userId` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` varchar(40) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `target_field` varchar(80) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `targetField` varchar(80) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `action` varchar(40) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `currency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `amount` decimal(20,4) DEFAULT NULL,
  `date_value` date DEFAULT NULL,
  `date` date DEFAULT NULL,
  `package_amount` decimal(20,4) DEFAULT NULL,
  `package` decimal(20,4) DEFAULT NULL,
  `members` int unsigned DEFAULT NULL,
  `team_deposit` decimal(20,4) DEFAULT NULL,
  `teamDeposit` decimal(20,4) DEFAULT NULL,
  `salary` decimal(20,4) DEFAULT NULL,
  `admin_uid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `adminUid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `admin_email` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `adminEmail` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `metadata` json DEFAULT NULL,
  `timestamp` bigint DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_admin_actions_user` (`user_id`),
  KEY `idx_admin_actions_type` (`type`),
  KEY `idx_admin_actions_timestamp` (`timestamp`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `admin_users`
--

DROP TABLE IF EXISTS `admin_users`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `admin_users` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `user_id` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
  `password_hash` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `name` varchar(150) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `role` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT 'admin',
  `active` tinyint(1) DEFAULT '1',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `user_id` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `agent_applications`
--

DROP TABLE IF EXISTS `agent_applications`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `agent_applications` (
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `userId` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `agent_status` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agentStatus` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `user_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `name` varchar(150) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `phone` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `activation_currency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `activation_package` decimal(20,4) DEFAULT NULL,
  `applied_at` bigint DEFAULT NULL,
  `appliedAt` bigint DEFAULT NULL,
  `updated_at` bigint DEFAULT NULL,
  `updatedAt` bigint DEFAULT NULL,
  PRIMARY KEY (`uid`),
  KEY `idx_agent_app_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `agent_applications_v2`
--

DROP TABLE IF EXISTS `agent_applications_v2`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `agent_applications_v2` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `application_id` varchar(80) NOT NULL,
  `uid` varchar(255) NOT NULL,
  `currency` varchar(16) NOT NULL,
  `package_amount` decimal(18,8) NOT NULL,
  `capacity` int NOT NULL,
  `status` varchar(24) NOT NULL DEFAULT 'pending',
  `agent_id` varchar(32) DEFAULT NULL,
  `reason` varchar(500) DEFAULT NULL,
  `created_at` datetime NOT NULL,
  `updated_at` datetime NOT NULL,
  `approved_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `application_id` (`application_id`),
  UNIQUE KEY `agent_id` (`agent_id`),
  KEY `uid` (`uid`),
  KEY `status` (`status`),
  KEY `created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `agent_daily_stats`
--

DROP TABLE IF EXISTS `agent_daily_stats`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `agent_daily_stats` (
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `stat_date` date NOT NULL,
  `date` date DEFAULT NULL,
  `currency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `package_amount` decimal(20,4) DEFAULT NULL,
  `package` decimal(20,4) DEFAULT NULL,
  `members` int unsigned NOT NULL DEFAULT '0',
  `team_deposit` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `teamDeposit` decimal(20,4) DEFAULT NULL,
  `counted_users` json DEFAULT NULL,
  `countedUsers` json DEFAULT NULL,
  `updated_at` bigint DEFAULT NULL,
  `updatedAt` bigint DEFAULT NULL,
  PRIMARY KEY (`uid`,`stat_date`),
  KEY `idx_agent_daily_date` (`stat_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `agent_ids`
--

DROP TABLE IF EXISTS `agent_ids`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `agent_ids` (
  `agent_id` varchar(20) COLLATE utf8mb4_unicode_ci NOT NULL,
  `reserved` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` bigint DEFAULT NULL,
  `createdAt` bigint DEFAULT NULL,
  PRIMARY KEY (`agent_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `agent_requests`
--

DROP TABLE IF EXISTS `agent_requests`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `agent_requests` (
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `userId` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `agent_status` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agentStatus` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `user_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `name` varchar(150) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `phone` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `activation_currency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `activation_package` decimal(20,4) DEFAULT NULL,
  `agent_id` varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agentId` varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `applied_at` bigint DEFAULT NULL,
  `updated_at` bigint DEFAULT NULL,
  `reviewed_at` bigint DEFAULT NULL,
  `reviewedAt` bigint DEFAULT NULL,
  `reviewed_by` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `reviewedBy` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`uid`),
  KEY `idx_agent_req_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `agent_salary_backup`
--

DROP TABLE IF EXISTS `agent_salary_backup`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `agent_salary_backup` (
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `salary_date` date NOT NULL,
  `date` date DEFAULT NULL,
  `status` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL,
  `currency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `package_amount` decimal(20,4) DEFAULT NULL,
  `package` decimal(20,4) DEFAULT NULL,
  `members` int unsigned DEFAULT NULL,
  `team_deposit` decimal(20,4) DEFAULT NULL,
  `teamDeposit` decimal(20,4) DEFAULT NULL,
  `salary` decimal(20,4) DEFAULT NULL,
  `paid_at` bigint DEFAULT NULL,
  `paidAt` bigint DEFAULT NULL,
  `paid_by` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `paidBy` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  PRIMARY KEY (`uid`,`salary_date`),
  KEY `idx_salary_backup_date` (`salary_date`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `agent_salary_history`
--

DROP TABLE IF EXISTS `agent_salary_history`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `agent_salary_history` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `salary_date` date NOT NULL,
  `currency` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL,
  `package_amount` decimal(20,4) NOT NULL,
  `members` int unsigned NOT NULL DEFAULT '0',
  `team_deposit` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `target_members` int unsigned NOT NULL DEFAULT '0',
  `target_deposit` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `salary` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `status` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'paid',
  `paid_by` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `paid_at` bigint DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_agent_salary_history` (`uid`,`salary_date`),
  KEY `idx_agent_salary_history_date` (`salary_date`),
  KEY `idx_agent_salary_history_uid` (`uid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `agent_salary_payouts_v2`
--

DROP TABLE IF EXISTS `agent_salary_payouts_v2`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `agent_salary_payouts_v2` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `payout_key` varchar(160) NOT NULL,
  `uid` varchar(255) NOT NULL,
  `agent_id` varchar(32) DEFAULT NULL,
  `salary_date` date NOT NULL,
  `currency` varchar(16) NOT NULL,
  `package_amount` decimal(18,8) NOT NULL,
  `capacity` int NOT NULL,
  `sales_amount` decimal(18,8) NOT NULL,
  `salary_amount` decimal(18,8) NOT NULL,
  `status` varchar(24) NOT NULL DEFAULT 'paid',
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `payout_key` (`payout_key`),
  KEY `uid` (`uid`),
  KEY `salary_date` (`salary_date`),
  KEY `agent_id` (`agent_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `agent_salary_rules`
--

DROP TABLE IF EXISTS `agent_salary_rules`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `agent_salary_rules` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `currency` enum('INR','USDT') COLLATE utf8mb4_unicode_ci NOT NULL,
  `package_amount` decimal(20,4) NOT NULL,
  `target_members` int unsigned NOT NULL,
  `target_deposit` decimal(20,4) NOT NULL,
  `salary` decimal(20,4) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_agent_rule` (`currency`,`package_amount`,`target_members`)
) ENGINE=InnoDB AUTO_INCREMENT=37 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `auth_accounts`
--

DROP TABLE IF EXISTS `auth_accounts`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `auth_accounts` (
  `uid` varchar(64) NOT NULL,
  `email` varchar(255) NOT NULL,
  `password_hash` varchar(255) NOT NULL,
  `created_at` datetime NOT NULL,
  `updated_at` datetime NOT NULL,
  PRIMARY KEY (`uid`),
  UNIQUE KEY `email` (`email`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `auth_sessions`
--

DROP TABLE IF EXISTS `auth_sessions`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `auth_sessions` (
  `token_hash` char(64) NOT NULL,
  `uid` varchar(64) NOT NULL,
  `expires_at` datetime NOT NULL,
  `created_at` datetime NOT NULL,
  `last_seen_at` datetime NOT NULL,
  PRIMARY KEY (`token_hash`),
  KEY `uid` (`uid`),
  KEY `expires_at` (`expires_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `company_settlements`
--

DROP TABLE IF EXISTS `company_settlements`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `company_settlements` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `payment_id` varchar(255) NOT NULL,
  `buyer_uid` varchar(255) NOT NULL,
  `currency` varchar(16) NOT NULL,
  `package_amount` decimal(18,8) NOT NULL,
  `deposit_value_inr` decimal(18,2) NOT NULL,
  `commission` decimal(18,2) NOT NULL DEFAULT '0.00',
  `settled_at` datetime NOT NULL,
  `company_gross_inr` decimal(18,2) NOT NULL DEFAULT '0.00',
  `company_net_inr` decimal(18,2) NOT NULL DEFAULT '0.00',
  `commission_rate` decimal(8,4) NOT NULL DEFAULT '0.0000',
  PRIMARY KEY (`id`),
  UNIQUE KEY `payment_id` (`payment_id`),
  KEY `buyer_uid` (`buyer_uid`),
  KEY `settled_at` (`settled_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `counters`
--

DROP TABLE IF EXISTS `counters`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `counters` (
  `counter_name` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
  `counter_value` bigint unsigned DEFAULT '0',
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`counter_name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `course_email_logs`
--

DROP TABLE IF EXISTS `course_email_logs`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `course_email_logs` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `payment_id` varchar(150) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `currency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `package_amount` decimal(18,8) DEFAULT NULL,
  `course_name` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `course_file` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT 'pending',
  `error_message` text COLLATE utf8mb4_unicode_ci,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `sent_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_course_email_uid` (`uid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `deposits`
--

DROP TABLE IF EXISTS `deposits`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `deposits` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `deposit_id` varchar(150) COLLATE utf8mb4_unicode_ci NOT NULL,
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `currency` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL,
  `amount` decimal(18,8) NOT NULL,
  `status` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT 'pending',
  `payment_method` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `transaction_id` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `gateway_reference` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `successful_at` datetime DEFAULT NULL,
  `extra_data` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `deposit_id` (`deposit_id`),
  KEY `idx_deposits_uid` (`uid`),
  KEY `idx_deposits_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `notifications`
--

DROP TABLE IF EXISTS `notifications`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `notifications` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `user_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `title` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `message` text COLLATE utf8mb4_unicode_ci,
  `status` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `type` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `timestamp` bigint DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_notifications_user` (`user_id`),
  KEY `idx_notifications_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `packages`
--

DROP TABLE IF EXISTS `packages`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `packages` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `code` varchar(40) COLLATE utf8mb4_unicode_ci NOT NULL,
  `name` varchar(100) COLLATE utf8mb4_unicode_ci NOT NULL,
  `currency` enum('INR','USDT') COLLATE utf8mb4_unicode_ci NOT NULL,
  `amount` decimal(20,4) NOT NULL,
  `commission_rate` decimal(5,4) NOT NULL,
  `course_file` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` bigint DEFAULT NULL,
  `updated_at` bigint DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_packages_code` (`code`),
  UNIQUE KEY `uq_packages_currency_amount` (`currency`,`amount`)
) ENGINE=InnoDB AUTO_INCREMENT=5 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `password_reset_tokens`
--

DROP TABLE IF EXISTS `password_reset_tokens`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `password_reset_tokens` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `uid` varchar(64) NOT NULL,
  `token_hash` char(64) NOT NULL,
  `expires_at` datetime NOT NULL,
  `used_at` datetime DEFAULT NULL,
  `created_at` datetime NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `token_hash` (`token_hash`),
  KEY `uid` (`uid`),
  KEY `expires_at` (`expires_at`)
) ENGINE=InnoDB AUTO_INCREMENT=3 DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `payment_settlement_guard`
--

DROP TABLE IF EXISTS `payment_settlement_guard`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `payment_settlement_guard` (
  `payment_id` varchar(255) NOT NULL,
  `buyer_uid` varchar(255) NOT NULL,
  `status` varchar(24) NOT NULL DEFAULT 'pending',
  `created_at` datetime NOT NULL,
  `updated_at` datetime NOT NULL,
  PRIMARY KEY (`payment_id`),
  KEY `status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `payments`
--

DROP TABLE IF EXISTS `payments`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `payments` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `payment_id` varchar(150) COLLATE utf8mb4_unicode_ci NOT NULL,
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `currency` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL,
  `package_amount` decimal(18,8) NOT NULL,
  `status` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT 'pending',
  `transaction_id` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `gateway_reference` varchar(200) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `commission` decimal(18,8) DEFAULT '0.00000000',
  `commission_rate` decimal(8,4) DEFAULT '0.0000',
  `referrer_uid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referrer_rate` decimal(8,4) DEFAULT '0.0000',
  `deposit_value_inr` decimal(18,2) DEFAULT '0.00',
  `active_direct_users` int DEFAULT '0',
  `principal_unlocked` tinyint(1) DEFAULT '0',
  `principal_unlock_amount` decimal(18,8) DEFAULT '0.00000000',
  `created_at` datetime DEFAULT CURRENT_TIMESTAMP,
  `settled_at` datetime DEFAULT NULL,
  `extra_data` json DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `payment_id` (`payment_id`),
  KEY `idx_payments_uid` (`uid`),
  KEY `idx_payments_status` (`status`),
  KEY `idx_payments_referrer` (`referrer_uid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `platform_stats`
--

DROP TABLE IF EXISTS `platform_stats`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `platform_stats` (
  `id` tinyint unsigned NOT NULL,
  `active_users` int unsigned NOT NULL DEFAULT '0',
  `activeUsers` int unsigned NOT NULL DEFAULT '0',
  `total_withdrawals` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `totalWithdrawals` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `total_withdrawal_count` int unsigned NOT NULL DEFAULT '0',
  `totalWithdrawalCount` int unsigned NOT NULL DEFAULT '0',
  `total_usdt_withdrawals` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `updated_at` bigint DEFAULT NULL,
  `updatedAt` bigint DEFAULT NULL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `processed_payments`
--

DROP TABLE IF EXISTS `processed_payments`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `processed_payments` (
  `payment_id` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `paymentId` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `buyer_uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `buyerUid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `currency` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL,
  `package_amount` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `packageAmount` decimal(20,4) DEFAULT NULL,
  `status` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL,
  `commission` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `referrer_rate` decimal(5,4) NOT NULL DEFAULT '0.0000',
  `referrerRate` decimal(5,4) DEFAULT NULL,
  `principal_unlocked` tinyint(1) NOT NULL DEFAULT '0',
  `principalUnlocked` tinyint(1) DEFAULT NULL,
  `principal_unlock_amount` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `principalUnlockAmount` decimal(20,4) DEFAULT NULL,
  `referrer_principal_unlocked` tinyint(1) NOT NULL DEFAULT '0',
  `referrerPrincipalUnlocked` tinyint(1) DEFAULT NULL,
  `error_message` text COLLATE utf8mb4_unicode_ci,
  `error` text COLLATE utf8mb4_unicode_ci,
  `created_at` bigint DEFAULT NULL,
  `createdAt` bigint DEFAULT NULL,
  `retry_at` bigint DEFAULT NULL,
  `retryAt` bigint DEFAULT NULL,
  `settled_at` bigint DEFAULT NULL,
  `settledAt` bigint DEFAULT NULL,
  `failed_at` bigint DEFAULT NULL,
  `failedAt` bigint DEFAULT NULL,
  PRIMARY KEY (`payment_id`),
  KEY `idx_processed_buyer` (`buyer_uid`),
  KEY `idx_processed_status` (`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `referral_commissions`
--

DROP TABLE IF EXISTS `referral_commissions`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `referral_commissions` (
  `id` bigint unsigned NOT NULL AUTO_INCREMENT,
  `referrer_uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `payment_id` varchar(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  `paymentId` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `buyer_uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `buyerUid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `currency` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL,
  `package_amount` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `packageAmount` decimal(20,4) DEFAULT NULL,
  `deposit_value_inr` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `depositValueInr` decimal(20,4) DEFAULT NULL,
  `commission_rate` decimal(5,4) NOT NULL DEFAULT '0.0000',
  `commissionRate` decimal(5,4) DEFAULT NULL,
  `commission` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `direct` tinyint(1) NOT NULL DEFAULT '1',
  `indirect` tinyint(1) NOT NULL DEFAULT '0',
  `bip_admin_direct` tinyint(1) NOT NULL DEFAULT '0',
  `bipAdminDirect` tinyint(1) DEFAULT NULL,
  `created_at` bigint DEFAULT NULL,
  `createdAt` bigint DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_referrer_payment` (`referrer_uid`,`payment_id`),
  KEY `idx_referral_buyer` (`buyer_uid`),
  KEY `idx_referral_payment` (`payment_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `referral_stats`
--

DROP TABLE IF EXISTS `referral_stats`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `referral_stats` (
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `direct_users` int DEFAULT '0',
  `active_direct_users` int DEFAULT '0',
  `total_team_users` int DEFAULT '0',
  `today_direct_users` int DEFAULT '0',
  `monthly_direct_users` int DEFAULT '0',
  `total_commission_inr` decimal(18,2) DEFAULT '0.00',
  `total_commission_usdt` decimal(18,8) DEFAULT '0.00000000',
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`uid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `support_settings`
--

DROP TABLE IF EXISTS `support_settings`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `support_settings` (
  `id` tinyint unsigned NOT NULL,
  `whatsapp` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `telegram` varchar(100) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `support_message` text COLLATE utf8mb4_unicode_ci,
  `updated_at` datetime DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `user_team_stats`
--

DROP TABLE IF EXISTS `user_team_stats`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `user_team_stats` (
  `uid` varchar(64) NOT NULL,
  `direct_total` int NOT NULL DEFAULT '0',
  `direct_active` int NOT NULL DEFAULT '0',
  `indirect_total` int NOT NULL DEFAULT '0',
  `team_total` int NOT NULL DEFAULT '0',
  `updated_at` datetime NOT NULL,
  PRIMARY KEY (`uid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `users`
--

DROP TABLE IF EXISTS `users`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `users` (
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `user_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `userId` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `custom_uid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `customUid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `name` varchar(150) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `full_name` varchar(150) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `fullName` varchar(150) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `display_name` varchar(150) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `displayName` varchar(150) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `email` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `phone` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `mobile` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `phone_number` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `phoneNumber` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referral_code` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referralCode` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referral_uid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referralUid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referred_by` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referral_code_used` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referralCodeUsed` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referred_by_user_id` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referredByUserId` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referrer_uid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `referrerUid` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `balance` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `balance_inr` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `balance_usdt` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `usdt_balance` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `usdtBalance` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `totalbalance` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `totaldeposit` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `total_deposit` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `total_usdt_deposit` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `total_earning` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `totalEarning` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `monthly_earning` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `monthlyEarning` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `previous_monthly_earning` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `previousMonthlyEarning` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `monthly_earning_month` char(7) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `monthlyEarningMonth` char(7) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `today_earning` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `todayEarning` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `today_earning_date` date DEFAULT NULL,
  `todayEarningDate` date DEFAULT NULL,
  `yesterday_earning` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `yesterdayEarning` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `yesterday_earning_date` date DEFAULT NULL,
  `yesterdayEarningDate` date DEFAULT NULL,
  `activation_currency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `activationCurrency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `activation_package` decimal(20,4) DEFAULT NULL,
  `activationPackage` decimal(20,4) DEFAULT NULL,
  `activation_status` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `activationStatus` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `payment_status` varchar(40) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `paymentStatus` varchar(40) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `activation_date` date DEFAULT NULL,
  `activationDate` date DEFAULT NULL,
  `permanent_commission_rate` decimal(5,4) DEFAULT NULL,
  `permanentCommissionRate` decimal(5,4) DEFAULT NULL,
  `commission_tier_locked` tinyint(1) NOT NULL DEFAULT '0',
  `commissionTierLocked` tinyint(1) NOT NULL DEFAULT '0',
  `principal_unlocked` tinyint(1) NOT NULL DEFAULT '0',
  `principalUnlocked` tinyint(1) NOT NULL DEFAULT '0',
  `principal_unlock_amount` decimal(20,4) DEFAULT NULL,
  `principalUnlockAmount` decimal(20,4) DEFAULT NULL,
  `principal_unlock_currency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `principalUnlockCurrency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `principal_unlock_date` bigint DEFAULT NULL,
  `principalUnlockDate` bigint DEFAULT NULL,
  `principal_unlock_30_directs` int unsigned DEFAULT NULL,
  `direct_referrals` int unsigned NOT NULL DEFAULT '0',
  `directReferrals` int unsigned NOT NULL DEFAULT '0',
  `direct_active_users` int unsigned NOT NULL DEFAULT '0',
  `directActiveUsers` int unsigned NOT NULL DEFAULT '0',
  `active_deposited_referrals` int unsigned NOT NULL DEFAULT '0',
  `activeDepositedReferrals` int unsigned NOT NULL DEFAULT '0',
  `indirect_referrals` int unsigned NOT NULL DEFAULT '0',
  `indirectReferrals` int unsigned NOT NULL DEFAULT '0',
  `total_team_size` int unsigned NOT NULL DEFAULT '0',
  `totalTeamSize` int unsigned NOT NULL DEFAULT '0',
  `directTeam` int unsigned NOT NULL DEFAULT '0',
  `totalTeam` int unsigned NOT NULL DEFAULT '0',
  `indirectTeam` int unsigned NOT NULL DEFAULT '0',
  `direct_active_count` int unsigned NOT NULL DEFAULT '0',
  `activeDirectCount` int unsigned NOT NULL DEFAULT '0',
  `activeDirect` int unsigned NOT NULL DEFAULT '0',
  `principal_unlock_eligible` tinyint(1) NOT NULL DEFAULT '0',
  `principalUnlockEligible` tinyint(1) NOT NULL DEFAULT '0',
  `lastTransactionId` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `lastPaymentId` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `lastPaymentStatus` varchar(40) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `last_referral_commission` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `last_referral_commission_rate` decimal(5,4) DEFAULT NULL,
  `last_referral_payment_id` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `withdrawal_last_debit_inr` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `total_withdrawals` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `totalWithdrawals` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `total_withdrawal_count` int unsigned NOT NULL DEFAULT '0',
  `totalWithdrawalCount` int unsigned NOT NULL DEFAULT '0',
  `total_usdt_withdrawals` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `agent_approved` tinyint(1) NOT NULL DEFAULT '0',
  `agentApproved` tinyint(1) NOT NULL DEFAULT '0',
  `is_agent` tinyint(1) NOT NULL DEFAULT '0',
  `isAgent` tinyint(1) NOT NULL DEFAULT '0',
  `agent_status` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agentStatus` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agent_id` varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agentId` varchar(20) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agent_currency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agentCurrency` varchar(10) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agent_package` decimal(20,4) DEFAULT NULL,
  `agentPackage` decimal(20,4) DEFAULT NULL,
  `agent_application_status` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agentApplicationStatus` varchar(30) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agent_approved_at` bigint DEFAULT NULL,
  `agentApprovedAt` bigint DEFAULT NULL,
  `agent_approved_by` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agentApprovedBy` varchar(128) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `agent_daily_members` int unsigned NOT NULL DEFAULT '0',
  `agentDailyMembers` int unsigned NOT NULL DEFAULT '0',
  `agent_daily_deposit` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `agentDailyDeposit` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `created_at` bigint DEFAULT NULL,
  `createdAt` bigint DEFAULT NULL,
  `updatedAt` bigint DEFAULT NULL,
  `last_seen_at` bigint DEFAULT NULL,
  PRIMARY KEY (`uid`),
  UNIQUE KEY `uq_users_custom_uid` (`custom_uid`),
  UNIQUE KEY `uq_users_referral_code` (`referral_code`),
  UNIQUE KEY `uq_users_agent_id` (`agent_id`),
  KEY `idx_users_referrer` (`referred_by_user_id`),
  KEY `idx_users_activation` (`activation_status`,`activation_currency`,`activation_package`),
  KEY `idx_users_agent` (`agent_approved`,`agent_status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `withdrawal_requests_v2`
--

DROP TABLE IF EXISTS `withdrawal_requests_v2`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `withdrawal_requests_v2` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `request_id` varchar(80) NOT NULL,
  `uid` varchar(255) NOT NULL,
  `currency` varchar(16) NOT NULL,
  `amount` decimal(18,8) NOT NULL,
  `method` varchar(32) DEFAULT NULL,
  `address` varchar(255) DEFAULT NULL,
  `details_json` text,
  `status` varchar(32) NOT NULL DEFAULT 'pending',
  `reason` varchar(500) DEFAULT NULL,
  `created_at` datetime NOT NULL,
  `updated_at` datetime NOT NULL,
  `processed_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `request_id` (`request_id`),
  KEY `uid` (`uid`),
  KEY `status` (`status`),
  KEY `created_at` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;

--
-- Table structure for table `withdrawals`
--

DROP TABLE IF EXISTS `withdrawals`;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `withdrawals` (
  `id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `uid` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `user_id` varchar(128) COLLATE utf8mb4_unicode_ci NOT NULL,
  `amount` decimal(20,4) NOT NULL DEFAULT '0.0000',
  `currency` varchar(10) COLLATE utf8mb4_unicode_ci NOT NULL,
  `method` varchar(30) COLLATE utf8mb4_unicode_ci NOT NULL,
  `upi_id` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `bank_name` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `account_number` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `ifsc` varchar(50) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `usdt_address` varchar(255) COLLATE utf8mb4_unicode_ci DEFAULT NULL,
  `status` varchar(40) COLLATE utf8mb4_unicode_ci NOT NULL DEFAULT 'pending',
  `balance_deducted` tinyint(1) NOT NULL DEFAULT '0',
  `balance_refunded` tinyint(1) NOT NULL DEFAULT '0',
  `created_at` bigint DEFAULT NULL,
  `updated_at` bigint DEFAULT NULL,
  `refunded_at` bigint DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_withdrawal_user` (`uid`),
  KEY `idx_withdrawal_status` (`status`),
  KEY `idx_withdrawal_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40103 SET TIME_ZONE=@OLD_TIME_ZONE */;

/*!40101 SET SQL_MODE=@OLD_SQL_MODE */;
/*!40014 SET FOREIGN_KEY_CHECKS=@OLD_FOREIGN_KEY_CHECKS */;
/*!40014 SET UNIQUE_CHECKS=@OLD_UNIQUE_CHECKS */;
/*!40101 SET CHARACTER_SET_CLIENT=@OLD_CHARACTER_SET_CLIENT */;
/*!40101 SET CHARACTER_SET_RESULTS=@OLD_CHARACTER_SET_RESULTS */;
/*!40101 SET COLLATION_CONNECTION=@OLD_COLLATION_CONNECTION */;
/*!40111 SET SQL_NOTES=@OLD_SQL_NOTES */;

-- Dump completed on 2026-10-01 20:43:10
