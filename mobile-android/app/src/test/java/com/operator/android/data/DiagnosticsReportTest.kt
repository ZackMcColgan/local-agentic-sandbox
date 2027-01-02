package com.operator.android.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class DiagnosticsReportTest {
  @Test
  fun redactUrl_stripsCredentialsPathsAndQueryParams() {
    assertEquals(
      "https://example.com:8443",
      redactUrl("https://user:secret@example.com:8443/up-topic-123?token=abc#frag")
    )
    assertEquals("http://127.0.0.1:3001", redactUrl("http://127.0.0.1:3001/api/chat?key=xyz"))
    assertEquals("https://ntfy.example.org", redactUrl("https://ntfy.example.org:443/private-topic"))
    assertEquals("http://host.local", redactUrl("http://host.local:80/foo"))
    assertEquals("(unset)", redactUrl("   "))
    assertEquals("(invalid)", redactUrl("not a url"))
  }

  @Test
  fun sanitizeDiagnosticText_redactsTokensHeadersAndQuerySecrets() {
    val raw = "Authorization: Bearer supersecret12345 X-Operator-Token=topsecret " +
      "api_token=tok999 https://x.dev?token=qsec&ok=1"
    val clean = sanitizeDiagnosticText(raw)
    assertFalse("raw bearer leaked: $clean", clean.contains("supersecret12345"))
    assertFalse("operator token leaked: $clean", clean.contains("topsecret"))
    assertFalse("api_token leaked: $clean", clean.contains("tok999"))
    assertFalse("query token leaked: $clean", clean.contains("qsec"))
    assertTrue(clean.contains("[REDACTED]"))
  }

  @Test
  fun logBuffer_isBoundedAndClearsCleanly() {
    val buffer = DiagnosticLogBuffer(maxEntries = 3)
    buffer.info("sync", "event 1")
    buffer.warn("push", "event 2")
    buffer.error("chat", "event 3")
    buffer.info("net", "event 4")

    assertEquals(3, buffer.size())
    assertEquals(listOf("event 2", "event 3", "event 4"), buffer.snapshot().map { it.message })
    assertEquals(DiagnosticLevel.WARN, buffer.snapshot().first().level)

    buffer.clear()
    assertEquals(0, buffer.size())
    assertTrue(buffer.snapshot().isEmpty())
  }

  @Test
  fun buildDiagnosticsReport_formatsMetadataAndRedactsSecrets() {
    val buffer = DiagnosticLogBuffer(maxEntries = 10)
    buffer.record(
      category = "net",
      message = "POST failed with Bearer secret_token_value",
      level = DiagnosticLevel.ERROR,
      nowMs = 1_767_350_000_000L
    )
    val report = buildDiagnosticsReport(
      DiagnosticsSnapshot(
        versionName = "0.11.0",
        versionCode = 11,
        buildType = "debug",
        device = DiagnosticDeviceInfo(
          manufacturer = "samsung",
          model = "SM-S928U",
          androidRelease = "15",
          sdkInt = 35,
          fontScale = 1.5f,
          densityDpi = 450
        ),
        baseUrl = "http://192.168.50.254:3000/api/secret?token=hidden",
        hasApiToken = true,
        probeStatus = "Reachable",
        runnerState = "connected",
        runnerAvailable = true,
        runnerShaDrift = true,
        contractShaDrift = false,
        activeModel = "swift-qwen4-35b-a3b-gsq-iq3_xxs",
        voiceDraftEnabled = true,
        hapticsEnabled = false,
        pushEnabled = true,
        pushConnected = true,
        pushDistributor = "io.heckel.ntfy",
        pushEndpoint = "https://ntfy.local:8443/super-private-topic?auth=leak",
        locationEnabled = false,
        offlineQueueCount = 2,
        entries = buffer.snapshot(),
        generatedAtIso = "2027-01-02T12:00:00Z"
      )
    )

    assertTrue(report.contains("Operator Android Diagnostics"))
    assertTrue(report.contains("0.11.0 (build 11, debug)"))
    assertTrue(report.contains("SM-S928U"))
    assertTrue(report.contains("fontScale=1.50"))
    assertTrue(report.contains("Server: http://192.168.50.254:3000"))
    assertTrue(report.contains("API token configured: yes"))
    assertTrue(report.contains("Runner SHA drift: YES"))
    assertTrue(report.contains("Haptic feedback: off"))
    assertTrue(report.contains("Offline queue items: 2"))
    assertTrue(report.contains("Endpoint origin: https://ntfy.local:8443"))
    assertFalse("base URL query leaked", report.contains("hidden"))
    assertFalse("push topic leaked", report.contains("super-private-topic"))
    assertFalse("push auth leaked", report.contains("leak"))
    assertFalse("log bearer leaked", report.contains("secret_token_value"))
    assertTrue(report.contains("[REDACTED]"))
  }
}
