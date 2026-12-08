package com.dsh.monitor;

import com.dsh.monitor.data.MemoryCache;
import com.dsh.monitor.plugin.PluginContract;
import com.dsh.monitor.security.PasswordHasher;
import com.dsh.monitor.security.TofuTlsHelper;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

public class ProtocolAndSecurityUnitTest {

    @Test
    public void passwordHasherVerifiesValidAndRejectsInvalid() {
        String hash = PasswordHasher.hash("dsh-secret-2026");
        assertTrue(PasswordHasher.verify("dsh-secret-2026", hash));
        assertFalse(PasswordHasher.verify("wrong-pass", hash));
    }

    @Test
    public void semverComparisonWorksForPluginCompatibility() {
        assertEquals(0, PluginContract.compareSemver("1.0.0", "1.0.0"));
        assertTrue(PluginContract.compareSemver("1.2.0", "1.0.0") > 0);
        assertTrue(PluginContract.compareSemver("0.9.5", "1.0.0") < 0);
        assertTrue(PluginContract.isHostCompatible("1.0.0"));
        assertFalse(PluginContract.isHostCompatible("2.0.0"));
    }

    @Test
    public void memoryLruCacheEvictsOldestEntries() {
        MemoryCache<String> cache = new MemoryCache<>(2, 60_000L);
        cache.put("a", "1");
        cache.put("b", "2");
        assertEquals("1", cache.get("a")); // refreshes "a"
        cache.put("c", "3");               // evicts "b"
        assertNull(cache.get("b"));
        assertEquals("1", cache.get("a"));
        assertEquals("3", cache.get("c"));
    }

    @Test
    public void tofuFingerprintNormalizesFormatting() {
        assertEquals("AA:BB:CC", TofuTlsHelper.normalizeFingerprint(" aa-bb-cc "));
    }
}
