package edu.nuaa.butian

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class CookieStoreTest {
    @get:Rule
    val tmp = TemporaryFolder()

    @Test
    fun secureCookiesAreNotSentOverHttp() {
        val store = CookieStore(tmp.newFolder("cookies"))
        store.updateFromSetCookieHeaders(
            "https://ft.nuaa.edu.cn/".toHttpUrl(),
            listOf("secure_sid=abc; Path=/; Secure"),
        )

        assertEquals("secure_sid=abc", store.headerFor("https://ft.nuaa.edu.cn/video"))
        assertNull(store.headerFor("http://ft.nuaa.edu.cn/video"))
    }

    @Test
    fun nonSecureCookiesRemainAvailableForHttpsAndHttp() {
        val store = CookieStore(tmp.newFolder("cookies"))
        store.updateFromSetCookieHeaders(
            "https://ft.nuaa.edu.cn/".toHttpUrl(),
            listOf("sid=abc; Path=/"),
        )

        assertEquals("sid=abc", store.headerFor("https://ft.nuaa.edu.cn/video"))
        assertEquals("sid=abc", store.headerFor("http://ft.nuaa.edu.cn/video"))
    }

    @Test
    fun webViewCookieSnapshotPreservesPathAndReplacesStaleValue() {
        val store = CookieStore(tmp.newFolder("cookies"))
        store.updateFromCookieHeader("ft.nuaa.edu.cn", "sid=old", "/")
        store.updateFromCookieHeader("ft.nuaa.edu.cn", "sid=new", "/jy-application-resourcemanage/")

        assertEquals("sid=new", store.headerFor("https://ft.nuaa.edu.cn/jy-application-resourcemanage/v1/currentuser"))
        assertNull(store.headerFor("https://ft.nuaa.edu.cn/other"))
    }

    @Test
    fun cookiePathDoesNotMatchALongerSiblingPath() {
        val store = CookieStore(tmp.newFolder("cookies"))
        store.updateFromSetCookieHeaders(
            "https://ft.nuaa.edu.cn/".toHttpUrl(),
            listOf("scoped=abc; Path=/jy-application-resourcemanage"),
        )

        assertEquals(
            "scoped=abc",
            store.headerFor("https://ft.nuaa.edu.cn/jy-application-resourcemanage/v1/currentuser"),
        )
        assertNull(store.headerFor("https://ft.nuaa.edu.cn/jy-application-resourcemanage-ui/"))
    }

    @Test
    fun filterScopedCookieDeltaKeepsOnlyScopedOrShadowedCookies() {
        assertNull(CookieStore.filterScopedCookieDelta("a=1; b=2", "a=1; b=2"))
        assertEquals(
            "a=override; sid=scoped",
            CookieStore.filterScopedCookieDelta("a=1; b=2", "a=override; b=2; sid=scoped"),
        )
        assertEquals("sid=only", CookieStore.filterScopedCookieDelta(null, "sid=only"))
        assertNull(CookieStore.filterScopedCookieDelta("a=1", ""))
    }

    @Test
    fun sharedReturnsSameInstanceForSameDirectory() {
        val dir = tmp.newFolder("shared_cookies")
        val first = CookieStore.shared(dir)
        val second = CookieStore.shared(dir)
        assertSame(first, second)
    }
}
