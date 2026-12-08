package com.dsh.monitor.security;

import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Locale;

import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

import okhttp3.OkHttpClient;

/**
 * Trust-On-First-Use (TOFU) TLS certificate fingerprint verifier for LAN/Relay WSS connections.
 */
public final class TofuTlsHelper {
    public interface FingerprintCallback {
        void onFirstUseFingerprint(String sha256ColonFingerprint);
    }

    private TofuTlsHelper() {}

    public static String normalizeFingerprint(String fp) {
        if (fp == null) return "";
        return fp.trim().replace("-", ":").toUpperCase(Locale.ROOT);
    }

    public static String computeSha256Fingerprint(X509Certificate cert) {
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            byte[] digest = md.digest(cert.getEncoded());
            StringBuilder sb = new StringBuilder();
            for (int i = 0; i < digest.length; i++) {
                if (i > 0) sb.append(':');
                sb.append(String.format("%02X", digest[i]));
            }
            return sb.toString();
        } catch (Exception e) {
            throw new IllegalStateException("Failed to compute SHA-256 fingerprint", e);
        }
    }

    public static OkHttpClient.Builder configureTofu(
            OkHttpClient.Builder builder,
            String expectedFingerprint,
            FingerprintCallback firstUseCallback
    ) {
        final String expected = normalizeFingerprint(expectedFingerprint);

        X509TrustManager tm = new X509TrustManager() {
            @Override
            public void checkClientTrusted(X509Certificate[] chain, String authType) {}

            @Override
            public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                if (chain == null || chain.length == 0) {
                    throw new CertificateException("Empty server certificate chain");
                }
                String actual = computeSha256Fingerprint(chain[0]);
                if (expected.isEmpty()) {
                    if (firstUseCallback != null) {
                        firstUseCallback.onFirstUseFingerprint(actual);
                    }
                    return;
                }
                if (!expected.equals(actual)) {
                    throw new CertificateException("TLS fingerprint mismatch! expected=" + expected + " actual=" + actual);
                }
            }

            @Override
            public X509Certificate[] getAcceptedIssuers() {
                return new X509Certificate[0];
            }
        };

        try {
            SSLContext sslContext = SSLContext.getInstance("TLS");
            sslContext.init(null, new TrustManager[]{tm}, new SecureRandom());
            SSLSocketFactory sf = sslContext.getSocketFactory();
            HostnameVerifier verifier = (hostname, session) -> true;
            return builder.sslSocketFactory(sf, tm).hostnameVerifier(verifier);
        } catch (Exception e) {
            throw new IllegalStateException("Failed to initialize TOFU SSLContext", e);
        }
    }
}
