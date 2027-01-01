package com.operator.android.ui

import com.operator.android.data.AppVersion
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The update banner trigger: a banner exists only when the published versionCode is
 * strictly newer than the installed build and an APK url was published with it.
 */
class UpdateBannerTest {
  private val published = AppVersion(versionCode = 3, apkUrl = "/api/app-version/apk")

  @Test fun newerPublishedVersionShowsAvailableBanner() {
    val state = updateStateFor(published, installedVersionCode = 2)
    assertTrue("expected an Available banner", state is UpdateState.Available)
    assertEquals(3, (state as UpdateState.Available).versionCode)
  }

  @Test fun equalVersionShowsNoBanner() {
    assertNull(updateStateFor(AppVersion(2, "/api/app-version/apk"), installedVersionCode = 2))
  }

  @Test fun olderPublishedVersionShowsNoBanner() {
    assertNull(updateStateFor(AppVersion(1, "/api/app-version/apk"), installedVersionCode = 2))
  }

  @Test fun blankApkUrlShowsNoBanner() {
    assertNull(updateStateFor(AppVersion(9, "   "), installedVersionCode = 2))
  }

  @Test fun failedCheckShowsNoBanner() {
    assertNull(updateStateFor(null, installedVersionCode = 2))
  }

  @Test fun bannerTextReflectsDownloadState() {
    assertTrue(updateBannerMessage(UpdateState.Available(3)).contains("Update available"))
    assertNull(updateBannerActionLabel(UpdateState.Downloading))
    assertEquals("Update", updateBannerActionLabel(UpdateState.Available(3)))
  }
}