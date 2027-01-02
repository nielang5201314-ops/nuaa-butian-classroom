package edu.nuaa.butian

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class UpdateManagerTest {
    private val validSha = "a".repeat(64)

    @Test
    fun trustedHostsAllowOnlyOfficialHttpsOrigins() {
        assertTrue(UpdateManager.isTrustedUpdateUrl("https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/update.json"))
        assertTrue(UpdateManager.isTrustedUpdateUrl("https://raw.giteeusercontent.com/foo/bar.apk"))
        assertTrue(UpdateManager.isTrustedUpdateUrl("https://github.com/nielang5201314-ops/nuaa-butian-classroom/releases"))
        assertTrue(UpdateManager.isTrustedUpdateUrl("https://objects.githubusercontent.com/release/app.apk"))
        assertFalse(UpdateManager.isTrustedUpdateUrl("http://gitee.com/foo/bar.apk"))
        assertFalse(UpdateManager.isTrustedUpdateUrl("https://gitee.com.evil.com/foo/bar.apk"))
        assertFalse(UpdateManager.isTrustedUpdateUrl("https://evil.example.com/foo/bar.apk"))
    }

    @Test
    fun parseSafeUrlEncodesChineseFilenamesWithoutDoubleEncoding() {
        val raw = "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/releases/v1.3.2/补天云课堂-v1.3.2-android.apk"
        val parsed = UpdateManager.parseSafeUrl(raw)
        assertNotNull(parsed)
        assertTrue(UpdateManager.isTrustedUpdateUrl(parsed!!.toString()))
        assertTrue(parsed.encodedPath.contains("%E8%A1%A5%E5%A4%A9"))

        val preEncoded = "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/releases/v1.3.2/%E8%A1%A5%E5%A4%A9.apk"
        val parsedPre = UpdateManager.parseSafeUrl(preEncoded)
        assertNotNull(parsedPre)
        assertFalse(parsedPre!!.encodedPath.contains("%25E8"))
    }

    @Test
    fun versionComparisonHandlesPrereleaseAndNumericSegments() {
        assertTrue(UpdateManager.isNewerVersion("1.3.2", "1.3.1"))
        assertTrue(UpdateManager.isNewerVersion("1.3.0", "1.3.0-dev"))
        assertTrue(UpdateManager.isNewerVersion("v1.3.0-rc.10", "1.3.0-rc.2"))
        assertFalse(UpdateManager.isNewerVersion("1.3.0-rc.2", "1.3.0-rc.10"))
        assertFalse(UpdateManager.isNewerVersion("1.3.0-dev", "1.3.0"))
        assertFalse(UpdateManager.isNewerVersion("1.3.1", "1.3.1"))
        assertFalse(UpdateManager.isNewerVersion("1.2.9", "1.3.0-dev"))
    }

    @Test
    fun parseManifestJsonHandlesAvailableMissingPlatformInvalidShaAndUpToDate() {
        val fullJson = """
            {
              "version": "1.3.2",
              "releaseNotes": "三端正式更新",
              "platforms": {
                "android-arm64": {
                  "url": "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/releases/v1.3.2/补天云课堂-v1.3.2-android.apk",
                  "fileName": "补天云课堂-v1.3.2-android.apk",
                  "sha256": "$validSha"
                }
              }
            }
        """.trimIndent()
        val avail = UpdateManager.parseManifestJson(fullJson, "1.3.0-dev")
        assertTrue(avail is UpdateCheckResult.Available)
        avail as UpdateCheckResult.Available
        assertEquals("1.3.2", avail.info.version)
        assertEquals("补天云课堂-v1.3.2-android.apk", avail.info.fileName)
        assertEquals(validSha, avail.info.sha256)

        val upToDate = UpdateManager.parseManifestJson(fullJson, "1.3.2")
        assertTrue(upToDate is UpdateCheckResult.UpToDate)

        val missingAndroidJson = """
            {
              "version": "1.3.2",
              "platforms": {
                "windows-x64": {
                  "url": "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/releases/v1.3.2/setup.exe",
                  "sha256": "$validSha"
                }
              }
            }
        """.trimIndent()
        val missing = UpdateManager.parseManifestJson(missingAndroidJson, "1.3.0-dev")
        assertTrue(missing is UpdateCheckResult.Error)
        assertTrue((missing as UpdateCheckResult.Error).message.contains("Android"))

        val badShaJson = """
            {
              "version": "1.3.2",
              "platforms": {
                "android-arm64": {
                  "url": "https://gitee.com/liucheng270/nuaa-butian-classroom-releases/raw/main/releases/v1.3.2/app.apk",
                  "sha256": "not-a-sha"
                }
              }
            }
        """.trimIndent()
        val badSha = UpdateManager.parseManifestJson(badShaJson, "1.3.0-dev")
        assertTrue(badSha is UpdateCheckResult.Error)
        assertTrue((badSha as UpdateCheckResult.Error).message.contains("SHA-256"))

        val untrustedJson = """
            {
              "version": "1.3.2",
              "platforms": {
                "android-arm64": {
                  "url": "https://evil.example.com/app.apk",
                  "sha256": "$validSha"
                }
              }
            }
        """.trimIndent()
        val untrusted = UpdateManager.parseManifestJson(untrustedJson, "1.3.0-dev")
        assertTrue(untrusted is UpdateCheckResult.Error)
        assertTrue((untrusted as UpdateCheckResult.Error).message.contains("不受信任"))
    }
}
